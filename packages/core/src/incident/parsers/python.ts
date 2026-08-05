/**
 * CPython tracebacks. PHASE-1-SENSING.md §1.7.
 *
 * Handles:
 *   - plain tracebacks
 *   - chained ones ("During handling of the above exception…" and
 *     "The above exception was the direct cause of…")
 *   - `SyntaxError` / `IndentationError` caret blocks, which have no
 *     "Traceback" header at all
 *   - 3.11+ fine-grained `~~~~^^^^` column markers, which are converted into a
 *     real column on the frame
 *
 * One deliberate deviation from Python's own presentation: frames are emitted
 * **most-recent-first**, matching V8. Python prints oldest-first ("most recent
 * call last"), so taking "the first project-owned frame" off an unreversed
 * traceback would hand Phase 3 the entry point instead of the crash site.
 * Normalizing the order here means `primaryLocation` means the same thing in
 * both languages.
 */

import type { Frame, IncidentKind, ParsedError, ParserContext } from '../types.js';
import { isProjectOwnedPath, normalizeFilePath, relativizePath } from '../../paths.js';

const TRACEBACK_HEADER = /^\s*Traceback \(most recent call last\):\s*$/;
const FRAME_RE = /^\s*File "(.+?)", line (\d+)(?:, in (.+?))?\s*$/;
const EXCEPTION_RE = /^([A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception|Exit|Interrupt|Warning|Failure))\b\s*(?::\s*([\s\S]*))?$/;
const CHAIN_MARKERS = [
  'During handling of the above exception, another exception occurred:',
  'The above exception was the direct cause of the following exception:',
];

const NETWORK_EXCEPTIONS = [
  'ConnectionError',
  'ConnectionRefusedError',
  'ConnectionResetError',
  'TimeoutError',
  'socket.timeout',
  'URLError',
  'HTTPError',
  'SSLError',
  'ReadTimeout',
  'ConnectTimeout',
  'ClientConnectorError',
];

const BUILD_EXCEPTIONS = [
  'SyntaxError',
  'IndentationError',
  'TabError',
  'ImportError',
  'ModuleNotFoundError',
  'NameError',
];

interface Segment {
  frames: Frame[];
  exception?: { name: string; message: string };
}

export function parsePython(raw: string, ctx: ParserContext): ParsedError | null {
  if (!raw) return null;
  const lines = raw.split(/\r?\n/);

  const hasTraceback = lines.some((l) => TRACEBACK_HEADER.test(l));
  const segments = hasTraceback ? splitSegments(lines, ctx) : [];

  // A bare SyntaxError block has no "Traceback" line.
  if (!hasTraceback) {
    const bare = parseBareSyntaxError(lines, ctx);
    if (bare) return bare;
    return null;
  }

  const withException = segments.filter((s) => s.exception);
  if (withException.length === 0) return null;

  // The exception that actually propagated is the last one printed.
  const final = withException[withException.length - 1]!;
  const root = withException[0]!;

  // Final segment's frames first (that is the live stack), then the chained
  // ones, so `primaryLocation` lands on the propagating error's crash site.
  const frames: Frame[] = [];
  const seen = new Set<string>();
  const ordered = [final, ...withException.filter((s) => s !== final)];
  for (const seg of ordered) {
    // Python prints "most recent call last"; reverse so the crash site leads
    // and `primaryLocation` means the same thing it does for a V8 stack.
    for (const f of seg.frames.slice().reverse()) {
      const key = `${f.file}:${f.line}:${f.symbol ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      frames.push(f);
    }
  }

  const name = final.exception!.name;
  const message = final.exception!.message;
  const kind = classify(name, message);

  const details: Record<string, unknown> = { exception: name };
  if (withException.length > 1) {
    details.chained = true;
    details.rootException = `${root.exception!.name}: ${root.exception!.message}`.trim();
  }

  let confidence = 0.95;
  if (frames.length === 0) confidence = 0.7;
  else if (!frames.some((f) => f.isProjectOwned)) confidence = 0.85;

  return {
    kind,
    language: 'python',
    message: joinException(name, message),
    frames,
    confidence,
    parser: 'python',
    details,
  };
}

function splitSegments(lines: string[], ctx: ParserContext): Segment[] {
  const segments: Segment[] = [];
  let current: Segment | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';

    if (TRACEBACK_HEADER.test(line)) {
      current = { frames: [] };
      segments.push(current);
      continue;
    }
    if (!current) continue;
    if (CHAIN_MARKERS.some((m) => line.includes(m))) {
      current = null;
      continue;
    }

    const fm = FRAME_RE.exec(line);
    if (fm) {
      current.frames.push(makeFrame(fm, lines, i, ctx));
      continue;
    }

    // Source line / caret line inside a frame — consumed by makeFrame.
    if (/^\s{2,}\S/.test(line) && !/^\s*\w+(?:Error|Exception)\b/.test(line)) continue;

    const em = EXCEPTION_RE.exec(line.trim());
    if (em && em[1]) {
      current.exception = { name: em[1], message: (em[2] ?? '').trim() };
      // Continuation lines of a multi-line exception message.
      const tail: string[] = [];
      for (let j = i + 1; j < lines.length; j++) {
        const nxt = lines[j] ?? '';
        if (!nxt.trim()) break;
        if (TRACEBACK_HEADER.test(nxt)) break;
        if (CHAIN_MARKERS.some((m) => nxt.includes(m))) break;
        tail.push(nxt.trim());
        if (tail.length > 6) break;
      }
      if (tail.length) {
        current.exception.message = `${current.exception.message}\n${tail.join('\n')}`.trim();
      }
      current = null;
    }
  }

  return segments;
}

function makeFrame(
  match: RegExpExecArray,
  lines: string[],
  index: number,
  ctx: ParserContext,
): Frame {
  const fileRaw = match[1]!;
  const lineNo = Number(match[2]);
  const symbol = match[3]?.trim();

  const file = relativizePath(normalizeFilePath(fileRaw), ctx.workspaceRoot);
  const column = extractCaretColumn(lines, index);

  const frame: Frame = {
    file,
    line: lineNo,
    isProjectOwned:
      isProjectOwnedPath(file, { vendorDirs: ctx.profile?.vendorDirs }) &&
      !/^<.*>$/.test(fileRaw),
    raw: (lines[index] ?? '').trim(),
  };
  if (column !== undefined) frame.column = column;
  if (symbol && symbol !== '<module>') frame.symbol = symbol;
  else if (symbol) frame.symbol = symbol;
  return frame;
}

/**
 * Python 3.11+ underlines the failing sub-expression:
 *
 *     return data['missing']
 *            ~~~~^^^^^^^^^^^
 *
 * Both lines carry the same leading indentation, so the column is the offset of
 * the first marker relative to the start of the source text, 1-based.
 */
function extractCaretColumn(lines: string[], frameIndex: number): number | undefined {
  const source = lines[frameIndex + 1];
  const caret = lines[frameIndex + 2];
  if (!source || !caret) return undefined;
  if (!/^\s*[~^]+[~^\s]*$/.test(caret)) return undefined;

  const sourceIndent = source.length - source.trimStart().length;
  const markerIndex = caret.search(/[~^]/);
  if (markerIndex < 0) return undefined;
  const col = markerIndex - sourceIndent + 1;
  return col > 0 ? col : undefined;
}

/**
 *   File "/app/a.py", line 3
 *     def f(:
 *           ^
 *   SyntaxError: invalid syntax
 */
function parseBareSyntaxError(lines: string[], ctx: ParserContext): ParsedError | null {
  let frame: Frame | null = null;
  for (let i = 0; i < lines.length; i++) {
    const fm = FRAME_RE.exec(lines[i] ?? '');
    if (fm) {
      frame = makeFrame(fm, lines, i, ctx);
      // A caret directly under the source line: `^` with no `~`.
      const caret = lines[i + 2];
      if (caret && /^\s*\^+\s*$/.test(caret) && lines[i + 1]) {
        const src = lines[i + 1]!;
        const indent = src.length - src.trimStart().length;
        const col = caret.indexOf('^') - indent + 1;
        if (col > 0) frame.column = col;
      }
      continue;
    }
    const em = EXCEPTION_RE.exec((lines[i] ?? '').trim());
    if (em && em[1] && /^(?:SyntaxError|IndentationError|TabError)$/.test(em[1])) {
      // Without a `File "...", line N` header there is nothing Python-specific
      // here at all: V8 prints `SyntaxError: Unexpected token '{'` in exactly
      // this shape, and claiming it would hand a JS build error to a parser
      // that will report `language: 'python'`.
      if (!frame) return null;
      return {
        kind: 'build',
        language: 'python',
        message: joinException(em[1], (em[2] ?? '').trim()),
        frames: [frame],
        confidence: 0.9,
        parser: 'python',
        details: { exception: em[1] },
      };
    }
  }
  return null;
}

function classify(name: string, message: string): IncidentKind {
  const short = name.split('.').pop() ?? name;
  if (BUILD_EXCEPTIONS.includes(short) && short !== 'NameError') return 'build';
  if (NETWORK_EXCEPTIONS.includes(short)) return 'network';
  if (short === 'AssertionError') return 'test';
  if (/Failed to establish a new connection|Max retries exceeded/i.test(message)) return 'network';
  if (/ValidationError/i.test(short)) return 'runtime';
  return 'runtime';
}

function joinException(name: string, message: string): string {
  return message ? `${name}: ${message}` : name;
}
