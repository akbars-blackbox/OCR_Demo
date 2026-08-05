/**
 * V8 / Node.js stack traces. PHASE-1-SENSING.md §1.7.
 *
 * Covers the shapes Node actually emits in the wild, which is a wider set than
 * "Error: msg\n at fn (file:line:col)":
 *   - ESM `file:///` frames and `node:internal/...` frames
 *   - `at async`, `at new`, `at Foo.bar [as baz]`, symbol-less frames
 *   - the pre-stack code frame ts-node/tsx/node print above the header
 *   - `Cannot find module` / ERR_* module-resolution failures, which are
 *     build-time problems wearing a runtime error's clothes
 *   - `[cause]` / `Caused by` chains — the outermost error wins the message,
 *     but the innermost frames are kept, because that is where the bug is
 */

import type { Frame, IncidentKind, Language, ParsedError, ParserContext } from '../types.js';
import { isProjectOwnedPath, looksBundled, normalizeFilePath, relativizePath } from '../../paths.js';

const ERROR_HEADER =
  /^\s*(?:Uncaught(?: \(in promise\))?:?\s*)?((?:[A-Z][A-Za-z0-9_$]*)?(?:Error|Exception|Warning)(?:\s*\[[A-Z0-9_]+\])?)\s*:\s*([\s\S]*?)$/;

/**
 * An unhandled rejection of a non-Error, or of an Error carrying extra
 * properties, is printed by `util.inspect` rather than as a stack:
 *
 *   [TypeError: fetch failed] {
 *     [cause]: Error: bad port
 *         at makeNetworkError (node:internal/deps/undici/undici:11566:35)
 *
 * Without this, the header scan finds nothing on the outer error, falls back to
 * the first line of the code-frame preamble ("node:internal/modules/run_main:107")
 * and reports that as the message — which is both wrong and unfingerprintable.
 * The outer error is the one to report; the inner `[cause]` supplies the frames.
 */
const INSPECT_HEADER = /^\s*\[([A-Z][A-Za-z0-9_$]*(?:Error|Exception))\s*:\s*([^\]]*)\]\s*\{?\s*$/;

/**
 * `at <symbol> (<file>:<line>:<col>)` or `at <file>:<line>:<col>`.
 * The symbol half tolerates `async`, `new`, `Object.<anonymous>`, `[as x]`.
 */
const FRAME_RE =
  /^\s*at\s+(?:(async|new)\s+)?(?:(.+?)\s+)?\(?([^()\s]+?):(\d+):(\d+)\)?\s*$/;

const MODULE_ERROR_CODES = [
  'ERR_MODULE_NOT_FOUND',
  'MODULE_NOT_FOUND',
  'ERR_PACKAGE_PATH_NOT_EXPORTED',
  'ERR_UNSUPPORTED_DIR_IMPORT',
  'ERR_REQUIRE_ESM',
  'ERR_UNKNOWN_FILE_EXTENSION',
];

const NETWORK_MARKERS = [
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'fetch failed',
  'socket hang up',
  'certificate has expired',
];

export function parseNode(raw: string, ctx: ParserContext): ParsedError | null {
  if (!raw) return null;
  const lines = raw.split(/\r?\n/);

  // Find the error header. Prefer the *first* one: with `[cause]` chains and
  // rethrows, the outermost error is what the developer saw.
  let headerIndex = -1;
  let errorName = '';
  let message = '';
  let inspectForm = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const inspect = INSPECT_HEADER.exec(line);
    if (inspect) {
      headerIndex = i;
      errorName = (inspect[1] ?? '').trim();
      message = (inspect[2] ?? '').trim();
      inspectForm = true;
      break;
    }
    const m = ERROR_HEADER.exec(line);
    if (m) {
      headerIndex = i;
      errorName = (m[1] ?? '').trim();
      message = (m[2] ?? '').trim();
      break;
    }
  }

  const frames = collectFrames(lines, ctx);

  // A bare `at ...` block with no header is almost certainly a fragment of
  // something another parser owns; refuse rather than half-claim it.
  if (headerIndex === -1) {
    if (frames.length < 2) return null;
    errorName = 'Error';
    message = (lines[0] ?? '').trim();
  }

  // No frames and no recognizable V8 error name means this is not a V8 stack.
  if (frames.length === 0 && !/Error|Exception/.test(errorName)) return null;

  // Multi-line messages (assertion diffs, JSON bodies) continue until the first
  // frame line or a blank line followed by one. Skipped for the inspect form,
  // where the lines after the header are the object's *properties*, not a
  // continuation of the message.
  if (headerIndex >= 0 && !inspectForm) {
    const tail: string[] = [];
    for (let i = headerIndex + 1; i < lines.length; i++) {
      const line = lines[i] ?? '';
      if (FRAME_RE.test(line)) break;
      if (/^\s*$/.test(line) && tail.length) break;
      tail.push(line);
      if (tail.length > 8) break;
    }
    const extra = tail.join('\n').trimEnd();
    if (extra.trim()) message = `${message}\n${extra}`.trim();
  }

  const full = `${errorName}: ${message}`;
  const kind = classify(errorName, message, raw);
  const language = detectLanguage(frames, raw);

  let confidence = frames.length > 0 ? 0.9 : 0.7;
  if (frames.some((f) => f.isProjectOwned)) confidence = 0.95;
  if (headerIndex === -1) confidence = 0.6;

  const details: Record<string, unknown> = { errorName };
  const code = /\[?\b(ERR_[A-Z0-9_]+)\b\]?/.exec(raw)?.[1];
  if (code) details.code = code;
  const syntaxLoc = parseSyntaxErrorLocation(lines, ctx);
  if (syntaxLoc && !frames.some((f) => f.isProjectOwned)) {
    frames.unshift(syntaxLoc);
    confidence = 0.9;
  }

  return {
    kind,
    language,
    message: normalizeMessage(full),
    frames,
    confidence,
    parser: 'node',
    details,
  };
}

function collectFrames(lines: string[], ctx: ParserContext): Frame[] {
  const frames: Frame[] = [];
  for (const line of lines) {
    const m = FRAME_RE.exec(line);
    if (!m) continue;
    const [, modifier, symbolRaw, fileRaw, lineNo, colNo] = m;
    if (!fileRaw || !lineNo) continue;

    const normalized = normalizeFilePath(fileRaw);
    // `at Module._compile (node:internal/...)` — real frame, never interesting.
    const file = relativizePath(normalized, ctx.workspaceRoot);
    const isProjectOwned = isProjectOwnedPath(file, {
      vendorDirs: ctx.profile?.vendorDirs,
      root: ctx.workspaceRoot,
    });

    let symbol = symbolRaw?.trim();
    if (symbol) {
      symbol = symbol.replace(/\s*\[as\s+[^\]]+\]\s*$/, '').trim();
      if (modifier === 'new') symbol = `new ${symbol}`;
    }

    const frame: Frame = {
      file,
      line: Number(lineNo),
      column: colNo ? Number(colNo) : undefined,
      isProjectOwned,
      raw: line.trim(),
    };
    if (symbol) frame.symbol = symbol;
    if (looksBundled(file)) frame.sourceMapAvailable = false;
    frames.push(frame);
  }
  return frames;
}

/**
 * ts-node / tsx / node print a code frame *above* the error header for syntax
 * errors, and there are no `at` frames at all:
 *
 *   /app/src/a.ts:3
 *     const x = ;
 *               ^
 *   SyntaxError: Unexpected token ';'
 */
function parseSyntaxErrorLocation(lines: string[], ctx: ParserContext): Frame | null {
  for (let i = 0; i < Math.min(lines.length, 5); i++) {
    const m = /^([^\s:]+(?::[\\/][^\s:]+)?[^\s:]*):(\d+)(?::(\d+))?\s*$/.exec(lines[i] ?? '');
    if (!m || !m[1] || !m[2]) continue;
    if (!/\.(?:[cm]?[jt]sx?)$/.test(m[1])) continue;
    const file = relativizePath(normalizeFilePath(m[1]), ctx.workspaceRoot);
    return {
      file,
      line: Number(m[2]),
      column: m[3] ? Number(m[3]) : undefined,
      isProjectOwned: isProjectOwnedPath(file, { vendorDirs: ctx.profile?.vendorDirs }),
      raw: (lines[i] ?? '').trim(),
    };
  }
  return null;
}

function classify(errorName: string, message: string, raw: string): IncidentKind {
  const hay = `${errorName} ${message}`;

  if (MODULE_ERROR_CODES.some((c) => raw.includes(c))) return 'build';
  if (/Cannot find module|Cannot find package|Failed to resolve import/i.test(hay)) return 'build';
  if (/^SyntaxError/.test(errorName)) return 'build';
  if (NETWORK_MARKERS.some((m) => hay.includes(m))) return 'network';
  if (/\bTS\d{4}\b/.test(hay)) return 'type';
  if (/AssertionError|ExpectError|expect\(/i.test(hay)) return 'test';

  return 'runtime';
}

function detectLanguage(frames: Frame[], raw: string): Language {
  const owned = frames.filter((f) => f.isProjectOwned);
  const candidates = owned.length ? owned : frames;
  for (const f of candidates) {
    if (/\.[cm]?tsx?$/.test(f.file)) return 'ts';
  }
  for (const f of candidates) {
    if (/\.[cm]?jsx?$/.test(f.file)) return 'js';
  }
  return /\.tsx?\b/.test(raw) ? 'ts' : 'js';
}

/** Collapse the whitespace V8 sometimes wraps into long messages. */
function normalizeMessage(m: string): string {
  return m.replace(/[ \t]+/g, ' ').trim();
}
