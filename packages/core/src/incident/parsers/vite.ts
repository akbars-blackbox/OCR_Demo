/**
 * Vite / esbuild / Rollup structured build errors. PHASE-1-SENSING.md §1.7.
 *
 * These are worth their own parser rather than falling through to `generic`
 * because they already carry an exact `file:line:column` — throwing that away
 * and re-deriving a location heuristically would be strictly worse. The
 * formats differ enough between the three tools to need separate shapes:
 *
 *   [vite] Internal server error: …    +  "File: /abs/path.tsx:3:18"
 *   ✘ [ERROR] Could not resolve "x"    +  "src/main.ts:2:18:"
 *   [vite]: Rollup failed to resolve import "x" from "/abs/a.ts"
 *   [vite:css] [postcss] /abs/x.css:3:1: Unexpected }
 */

import type { Frame, IncidentKind, Language, ParsedError, ParserContext } from '../types.js';
import { isProjectOwnedPath, normalizeFilePath, relativizePath } from '../../paths.js';

const VITE_MARKERS = [
  '[vite]',
  '[vite:',
  'error during build',
  'Internal server error',
  '[plugin:vite',
  '[ERROR]',
  '[esbuild]',
  'Pre-transform error',
];

/** `File: /app/src/App.tsx:3:18` — Vite's own location line. */
const VITE_FILE_LINE = /^\s*File:\s*(.+?):(\d+):(\d+)\s*$/m;
/** esbuild indents its location: `    src/main.ts:2:18:` */
const ESBUILD_LOC = /^\s{2,}(\S.*?):(\d+):(\d+):\s*$/m;
/** `[vite:css] [postcss] /app/src/x.css:3:1: Unexpected }` */
const INLINE_LOC = /(?:^|\s)((?:[A-Za-z]:)?[^\s:()]+\.(?:[cm]?[jt]sx?|vue|svelte|css|scss|less|sass|json))[:(](\d+)[:,](\d+)\)?/;
const PLUGIN_RE = /^\s*Plugin:\s*(\S+)\s*$/m;
const FROM_FILE = /\bfrom\s+["']([^"']+\.(?:[cm]?[jt]sx?|vue|svelte))["']/;

export function parseVite(raw: string, ctx: ParserContext): ParsedError | null {
  if (!raw) return null;
  if (!VITE_MARKERS.some((m) => raw.includes(m))) return null;

  const message = extractMessage(raw);
  if (!message) return null;

  const frames = extractFrames(raw, ctx);
  const plugin = PLUGIN_RE.exec(raw)?.[1] ?? inferPlugin(raw);

  const details: Record<string, unknown> = {};
  if (plugin) details.plugin = plugin;
  const codeFrame = extractCodeFrame(raw);
  if (codeFrame) details.codeFrame = codeFrame;

  let confidence = frames.length ? 0.92 : 0.7;
  if (frames.some((f) => f.isProjectOwned)) confidence = 0.95;

  return {
    kind: classify(raw, message),
    language: detectLanguage(frames),
    message,
    frames,
    confidence,
    parser: 'vite',
    details,
  };
}

function extractMessage(raw: string): string | null {
  const lines = raw.split(/\r?\n/);

  for (const line of lines) {
    // 9:12:34 AM [vite] Internal server error: Failed to resolve import "./X"
    const vite = /\[vite(?::[a-z-]+)?\]\s*(?:Internal server error:\s*)?(.+)$/.exec(line);
    if (vite?.[1]?.trim()) return clean(vite[1]);

    // ✘ [ERROR] Could not resolve "./missing"
    const esbuild = /(?:✘|✖|X)?\s*\[(?:ERROR|WARNING)\]\s*(.+)$/.exec(line);
    if (esbuild?.[1]?.trim()) return clean(esbuild[1]);

    // Pre-transform error: Failed to load url /src/x.ts
    const pre = /^\s*(Pre-transform error:\s*.+)$/.exec(line);
    if (pre?.[1]) return clean(pre[1]);
  }

  // `error during build:` puts the real message on a following line.
  const buildIdx = lines.findIndex((l) => /error during build:?/i.test(l));
  if (buildIdx >= 0) {
    for (let i = buildIdx + 1; i < Math.min(lines.length, buildIdx + 4); i++) {
      const t = (lines[i] ?? '').trim();
      if (t) return clean(t);
    }
    return 'Vite build failed';
  }

  return null;
}

function extractFrames(raw: string, ctx: ParserContext): Frame[] {
  const found: Array<{ file: string; line: number; column: number; raw: string }> = [];

  const viteFile = VITE_FILE_LINE.exec(raw);
  if (viteFile?.[1] && viteFile[2] && viteFile[3]) {
    found.push({
      file: viteFile[1],
      line: Number(viteFile[2]),
      column: Number(viteFile[3]),
      raw: viteFile[0].trim(),
    });
  }

  const esbuildLoc = ESBUILD_LOC.exec(raw);
  if (esbuildLoc?.[1] && esbuildLoc[2] && esbuildLoc[3]) {
    found.push({
      file: esbuildLoc[1],
      line: Number(esbuildLoc[2]),
      column: Number(esbuildLoc[3]),
      raw: esbuildLoc[0].trim(),
    });
  }

  if (found.length === 0) {
    const inline = INLINE_LOC.exec(raw);
    if (inline?.[1] && inline[2] && inline[3]) {
      found.push({
        file: inline[1],
        line: Number(inline[2]),
        column: Number(inline[3]),
        raw: inline[0].trim(),
      });
    }
  }

  // "Failed to resolve import "./X" from "src/App.tsx"" — the importing file is
  // the one to open, even when no line number was printed.
  if (found.length === 0) {
    const from = FROM_FILE.exec(raw);
    if (from?.[1]) {
      found.push({ file: from[1], line: 1, column: 1, raw: from[0] });
    }
  }

  const seen = new Set<string>();
  const frames: Frame[] = [];
  for (const f of found) {
    const file = relativizePath(normalizeFilePath(f.file), ctx.workspaceRoot);
    const key = `${file}:${f.line}:${f.column}`;
    if (seen.has(key)) continue;
    seen.add(key);
    frames.push({
      file,
      line: f.line,
      column: f.column,
      isProjectOwned: isProjectOwnedPath(file, { vendorDirs: ctx.profile?.vendorDirs }),
      raw: f.raw,
    });
  }
  return frames;
}

/** The `1 | import …` / `  |        ^` block, kept verbatim as evidence. */
function extractCodeFrame(raw: string): string | undefined {
  const lines = raw.split(/\r?\n/);
  const block: string[] = [];
  for (const line of lines) {
    if (/^\s*\d+\s*[|│]/.test(line) || /^\s*[|│╵]\s*[\^~]/.test(line) || /^\s*[|│]\s*$/.test(line)) {
      block.push(line);
    } else if (block.length) {
      break;
    }
  }
  return block.length ? block.join('\n') : undefined;
}

function inferPlugin(raw: string): string | undefined {
  return /\[(vite:[a-z-]+)\]/.exec(raw)?.[1];
}

function classify(raw: string, message: string): IncidentKind {
  if (/\[postcss\]|\bcss\b/i.test(message) && /\.(?:css|scss|less)\b/.test(raw)) return 'build';
  return 'build';
}

function detectLanguage(frames: Frame[]): Language {
  for (const f of frames) {
    if (/\.[cm]?tsx?$/.test(f.file)) return 'ts';
  }
  for (const f of frames) {
    if (/\.[cm]?jsx?$/.test(f.file)) return 'js';
  }
  return 'ts';
}

function clean(s: string): string {
  // ANSI is already gone by the time a parser runs (parseError strips it),
  // so this only has to normalize the whitespace vite wraps into messages.
  return s.replace(/[^\S\r\n]+/g, ' ').trim();
}
