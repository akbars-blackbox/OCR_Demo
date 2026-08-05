/**
 * TypeScript compiler diagnostics from a terminal run (`tsc --noEmit`,
 * `vue-tsc`, `next build`'s type-check step).
 *
 * Not in the plan's named parser list, added because the product targets TS as
 * a first-class language and §1.4's in-editor diagnostics capture only covers
 * files that are open. A pre-commit or CI `tsc --noEmit` producing 40 errors in
 * files nobody has open is exactly the case §1.3 exists to catch, and routing
 * it to `generic` would throw away the error code and the exact location that
 * tsc already computed.
 *
 * Two output shapes:
 *   src/a.ts(3,10): error TS2304: Cannot find name 'foo'.
 *   src/a.ts:3:10 - error TS2304: Cannot find name 'foo'.
 */

import type { Frame, ParsedError, ParserContext } from '../types.js';
import { isProjectOwnedPath, normalizeFilePath, relativizePath } from '../../paths.js';

const PAREN_FORM =
  /^\s*((?:[A-Za-z]:)?[^\s(].*?)\((\d+),(\d+)\):\s*(error|warning)\s+(TS\d{4,5}):\s*(.+)$/;
const COLON_FORM =
  /^\s*((?:[A-Za-z]:)?[^\s:].*?):(\d+):(\d+)\s*-\s*(error|warning)\s+(TS\d{4,5}):\s*(.+)$/;
/** `error TS18003: No inputs were found in config file …` — file-less. */
const BARE_FORM = /^\s*(error|warning)\s+(TS\d{4,5}):\s*(.+)$/;

interface TscDiagnostic {
  file?: string;
  line?: number;
  column?: number;
  severity: string;
  code: string;
  message: string;
  raw: string;
}

export function parseTsc(raw: string, ctx: ParserContext): ParsedError | null {
  if (!raw || !/\bTS\d{4,5}\b/.test(raw)) return null;

  const diagnostics: TscDiagnostic[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const paren = PAREN_FORM.exec(line);
    if (paren?.[1] && paren[2] && paren[3] && paren[5] && paren[6]) {
      diagnostics.push({
        file: paren[1],
        line: Number(paren[2]),
        column: Number(paren[3]),
        severity: paren[4]!,
        code: paren[5],
        message: paren[6].trim(),
        raw: line.trim(),
      });
      continue;
    }
    const colon = COLON_FORM.exec(line);
    if (colon?.[1] && colon[2] && colon[3] && colon[5] && colon[6]) {
      diagnostics.push({
        file: colon[1],
        line: Number(colon[2]),
        column: Number(colon[3]),
        severity: colon[4]!,
        code: colon[5],
        message: colon[6].trim(),
        raw: line.trim(),
      });
      continue;
    }
    const bare = BARE_FORM.exec(line);
    if (bare?.[2] && bare[3]) {
      diagnostics.push({
        severity: bare[1]!,
        code: bare[2],
        message: bare[3].trim(),
        raw: line.trim(),
      });
    }
  }

  const errors = diagnostics.filter((d) => d.severity === 'error');
  if (errors.length === 0) return null;

  const first = errors[0]!;
  const frames: Frame[] = [];
  const seen = new Set<string>();
  for (const d of errors) {
    if (!d.file || d.line === undefined) continue;
    const file = relativizePath(normalizeFilePath(d.file), ctx.workspaceRoot);
    const key = `${file}:${d.line}:${d.column}`;
    if (seen.has(key)) continue;
    seen.add(key);
    frames.push({
      file,
      line: d.line,
      column: d.column,
      isProjectOwned: isProjectOwnedPath(file, { vendorDirs: ctx.profile?.vendorDirs }),
      raw: d.raw,
    });
    if (frames.length >= 20) break;
  }

  const language = frames.some((f) => /\.[cm]?tsx?$/.test(f.file)) ? 'ts' : 'ts';

  return {
    kind: 'type',
    language,
    message: `${first.code}: ${first.message}`,
    frames,
    confidence: frames.length ? 0.95 : 0.75,
    parser: 'tsc',
    details: {
      code: first.code,
      errorCount: errors.length,
      ...(errors.length > 1
        ? { otherErrors: errors.slice(1, 6).map((d) => `${d.code}: ${d.message}`) }
        : {}),
    },
  };
}
