/**
 * Last-resort heuristics. PHASE-1-SENSING.md §1.7 — tried only after every
 * structured parser has declined.
 *
 * The important behaviour here is **refusing**. This parser sees every piece of
 * terminal output that a non-zero exit code produced, including output that is
 * merely noisy rather than broken. Exit gate §5.7 caps false positives at one
 * per hour, and a fallback parser that says "sure, that's an incident" to
 * anything containing the word "error" is the single easiest way to blow it.
 * So: an explicit error signal is required, and an explicit set of benign
 * shapes is excluded first.
 */

import type { Frame, IncidentKind, Language, ParsedError, ParserContext } from '../types.js';
import { isProjectOwnedPath, normalizeFilePath, relativizePath } from '../../paths.js';

/**
 * npm changed its prefix from `npm ERR!` to `npm error` in v11, and both are
 * in the wild — anyone on Node 20 LTS is still on npm 10. Matching only the
 * older shape silently stopped recognising the single most common failure a
 * JS developer sees.
 *
 * The optional label prefix matters too: turbo, nx and concurrently all tag
 * every line with the package that produced it (`api: npm error …`), so an
 * anchored match misses exactly the monorepo builds where a failure is hardest
 * to spot by eye.
 */
const LABEL = String.raw`(?:[\w@/.-]{1,30}\s*[:|]\s+)?`;
const NPM_ERROR_PREFIX = new RegExp(String.raw`^\s*${LABEL}(?:npm|pnpm|yarn) (?:ERR!|error)\s?`);
const NPM_ERROR_LINE = new RegExp(String.raw`^\s*${LABEL}(?:npm|pnpm|yarn) (?:ERR!|error)\b`, 'm');

/** Strong enough on its own to call something an error. */
const ERROR_SIGNALS = [
  NPM_ERROR_LINE,
  /^\s*ERROR:/m,
  /^\s*error:/m,
  /^\s*fatal(?: error)?:/im,
  /^\s*panic:/m,
  /\bCommand failed with exit code \d+/,
  /\b(?:Build|Compilation|Test suite|Migration) failed\b/i,
  /^\s*✖\s+\d+ problems?/m,
  /^\s*Traceback\b/m,
  /\bERROR\b.*\bfailed\b/i,
  /^\s*\d+\s+(?:error|failing)\b/im,
  /\bsegmentation fault\b/i,
  /\bkilled\b.*\bout of memory\b/i,
];

/**
 * Shapes that contain error-ish words but are not a break. Checked before the
 * signals, because "0 errors" matches /error/ and a deprecation warning
 * mentioning "error handling" matches almost anything.
 */
const BENIGN = [
  /\b0 errors?\b/i,
  /\bno errors? found\b/i,
  /^\s*npm warn\b/im,
  /\bDeprecationWarning\b/,
  /\bExperimentalWarning\b/,
  /\ball (?:tests|checks) passed\b/i,
  /\bcompiled successfully\b/i,
  /\bbuild (?:succeeded|complete)\b/i,
];

/** eslint stylish: `  3:10  error  'foo' is not defined  no-undef` */
const ESLINT_ROW = /^\s{2,}(\d+):(\d+)\s{2,}(error|warning)\s{2,}(.+?)\s{2,}(\S+)\s*$/;
const ESLINT_SUMMARY = /✖\s+(\d+)\s+problems?\s+\((\d+)\s+errors?/;

const LOCATION_PATTERNS = [
  // path:line:col
  /(?:^|[\s"'(])((?:[A-Za-z]:)?[\w./\\@-]+\.(?:[cm]?[jt]sx?|py|vue|svelte|json|css|scss|html))[:(](\d+)[:,](\d+)\)?/,
  // path:line
  /(?:^|[\s"'(])((?:[A-Za-z]:)?[\w./\\@-]+\.(?:[cm]?[jt]sx?|py|vue|svelte|json|css|scss|html)):(\d+)\b/,
];

export function parseGeneric(raw: string, ctx: ParserContext): ParsedError | null {
  if (!raw || !raw.trim()) return null;

  const eslint = parseEslint(raw, ctx);
  if (eslint) return eslint;

  const hasSignal = ERROR_SIGNALS.some((re) => re.test(raw));
  if (!hasSignal) return null;

  // A benign marker only vetoes when nothing stronger is present.
  const strong =
    NPM_ERROR_LINE.test(raw) ||
    /^\s*fatal(?: error)?:/im.test(raw) ||
    /^\s*panic:/m.test(raw) ||
    /\bCommand failed with exit code \d+/.test(raw);
  if (!strong && BENIGN.some((re) => re.test(raw))) return null;

  const message = extractHeadline(raw);
  if (!message) return null;

  const frames = extractFrames(raw, ctx);
  const kind = classify(raw, message);
  const language = detectLanguage(raw, frames);

  return {
    kind,
    language,
    message,
    frames,
    // Deliberately low. Phase 3 should treat a generic hit as "something broke,
    // go look" rather than as a located diagnosis.
    confidence: frames.some((f) => f.isProjectOwned) ? 0.5 : 0.35,
    parser: 'generic',
    details: { heuristic: true },
  };
}

function parseEslint(raw: string, ctx: ParserContext): ParsedError | null {
  const summary = ESLINT_SUMMARY.exec(raw);
  const lines = raw.split(/\r?\n/);

  let currentFile: string | undefined;
  const frames: Frame[] = [];
  let first: { message: string; rule: string } | undefined;

  for (const line of lines) {
    if (/^\s*(?:[A-Za-z]:)?[\\/.\w-]+\.(?:[cm]?[jt]sx?|vue|svelte)\s*$/.test(line)) {
      currentFile = line.trim();
      continue;
    }
    const row = ESLINT_ROW.exec(line);
    if (!row || !currentFile) continue;
    if (row[3] !== 'error') continue;

    const file = relativizePath(normalizeFilePath(currentFile), ctx.workspaceRoot);
    frames.push({
      file,
      line: Number(row[1]),
      column: Number(row[2]),
      isProjectOwned: isProjectOwnedPath(file, { vendorDirs: ctx.profile?.vendorDirs }),
      raw: line.trim(),
    });
    if (!first) first = { message: row[4]!.trim(), rule: row[5]! };
  }

  if (!first || frames.length === 0) return null;
  const errorCount = summary?.[2] ? Number(summary[2]) : frames.length;

  return {
    kind: 'lint',
    language: frames.some((f) => /\.[cm]?tsx?$/.test(f.file)) ? 'ts' : 'js',
    message: `${first.rule}: ${first.message}`,
    frames,
    confidence: 0.9,
    parser: 'generic:eslint',
    details: { rule: first.rule, errorCount },
  };
}

function extractHeadline(raw: string): string | null {
  const lines = raw.split(/\r?\n/);

  // npm/pnpm/yarn print the useful line right after the `ERR!` banner.
  const npm = lines.filter((l) => NPM_ERROR_PREFIX.test(l));
  if (npm.length) {
    const meaningful = npm
      .map((l) => l.replace(NPM_ERROR_PREFIX, '').trim())
      .filter((l) => l && !/^A complete log/.test(l) && !/^code\s/.test(l));
    if (meaningful.length) return truncate(meaningful.slice(0, 3).join(' ').trim());
  }

  for (const line of lines) {
    const m = /^\s*(?:ERROR|error|fatal error|fatal|panic|FAIL)\s*:\s*(.+)$/.exec(line);
    if (m?.[1]?.trim()) return truncate(m[1].trim());
  }
  for (const re of ERROR_SIGNALS) {
    const hit = lines.find((l) => re.test(l));
    if (hit?.trim()) return truncate(hit.trim());
  }
  return null;
}

function extractFrames(raw: string, ctx: ParserContext): Frame[] {
  const frames: Frame[] = [];
  const seen = new Set<string>();

  for (const line of raw.split(/\r?\n/)) {
    for (const re of LOCATION_PATTERNS) {
      const m = re.exec(line);
      if (!m?.[1] || !m[2]) continue;
      const file = relativizePath(normalizeFilePath(m[1]), ctx.workspaceRoot);
      const key = `${file}:${m[2]}`;
      if (seen.has(key)) break;
      seen.add(key);
      const frame: Frame = {
        file,
        line: Number(m[2]),
        isProjectOwned: isProjectOwnedPath(file, { vendorDirs: ctx.profile?.vendorDirs }),
        raw: line.trim(),
      };
      if (m[3]) frame.column = Number(m[3]);
      frames.push(frame);
      break;
    }
    if (frames.length >= 10) break;
  }

  frames.sort((a, b) => Number(b.isProjectOwned) - Number(a.isProjectOwned));
  return frames;
}

function classify(raw: string, message: string): IncidentKind {
  const hay = `${message}\n${raw}`;
  if (/\bECONNREFUSED|ETIMEDOUT|ENOTFOUND|fetch failed|5\d\d [A-Z]|Bad Gateway\b/.test(hay)) {
    return 'network';
  }
  if (/\b(?:test|spec)s? failed|assertion|\d+ failing\b/i.test(hay)) return 'test';
  if (/\blint\b|eslint|ruff|flake8/i.test(hay)) return 'lint';
  if (/\bbuild failed|compil|bundl|webpack|rollup|esbuild|tsc\b/i.test(hay)) return 'build';
  if (/\bTS\d{4}\b|type error/i.test(hay)) return 'type';
  return 'unknown';
}

function detectLanguage(raw: string, frames: Frame[]): Language {
  const owned = frames.filter((f) => f.isProjectOwned);
  const candidates = owned.length ? owned : frames;
  if (candidates.some((f) => /\.py$/.test(f.file))) return 'python';
  if (candidates.some((f) => /\.[cm]?tsx?$/.test(f.file))) return 'ts';
  if (candidates.some((f) => /\.[cm]?jsx?$/.test(f.file))) return 'js';
  if (/\bpython|pip|pytest|poetry\b/i.test(raw)) return 'python';
  if (/\bnpm|node|pnpm|yarn|vite\b/i.test(raw)) return 'js';
  return 'unknown';
}

function truncate(s: string, max = 300): string {
  const clean = s.replace(/[ \t]+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}
