/**
 * Source-map resolution for bundled frames. PHASE-1-SENSING.md §1.7 and the
 * risk table's "source maps missing → frames point at bundled output".
 *
 * Deliberately dependency-free: this is ~80 lines of VLQ decoding, and pulling
 * in a source-map library would add a native/wasm dependency to `core` for
 * something we use in one place.
 *
 * Resolution is best-effort by design. A frame that cannot be mapped is not an
 * error — it is recorded as `sourceMapAvailable: false` so Phase 3 can lower
 * its confidence instead of trusting a location inside `dist/`.
 */

import type { Frame } from './types.js';
import { normalizeFilePath, relativizePath, isProjectOwnedPath, looksBundled } from '../paths.js';

/** Reads a file, or returns null if it does not exist / cannot be read. */
export type FileReader = (path: string) => string | null;

interface RawSourceMap {
  version?: number;
  sources?: string[];
  sourcesContent?: (string | null)[];
  names?: string[];
  mappings?: string;
  sourceRoot?: string;
  file?: string;
}

interface Segment {
  generatedColumn: number;
  sourceIndex: number;
  originalLine: number;
  originalColumn: number;
  nameIndex: number;
}

const BASE64 =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const CHAR_TO_INT = new Map<string, number>();
for (let i = 0; i < BASE64.length; i++) CHAR_TO_INT.set(BASE64[i]!, i);

function decodeVlq(input: string, start: number): { value: number; next: number } {
  let result = 0;
  let shift = 0;
  let i = start;
  let continuation = true;

  while (continuation && i < input.length) {
    const digit = CHAR_TO_INT.get(input[i]!);
    if (digit === undefined) break;
    i++;
    continuation = (digit & 32) !== 0;
    result += (digit & 31) << shift;
    shift += 5;
  }

  const negate = (result & 1) === 1;
  result >>>= 1;
  return { value: negate ? (result === 0 ? -0x80000000 : -result) : result, next: i };
}

/** mappings string -> per-generated-line list of segments, columns ascending. */
function decodeMappings(mappings: string): Segment[][] {
  const lines: Segment[][] = [];
  let current: Segment[] = [];

  let generatedColumn = 0;
  let sourceIndex = 0;
  let originalLine = 0;
  let originalColumn = 0;
  let nameIndex = 0;

  let i = 0;
  while (i < mappings.length) {
    const ch = mappings[i];
    if (ch === ';') {
      lines.push(current);
      current = [];
      generatedColumn = 0;
      i++;
      continue;
    }
    if (ch === ',') {
      i++;
      continue;
    }

    const fields: number[] = [];
    while (i < mappings.length && mappings[i] !== ',' && mappings[i] !== ';') {
      const { value, next } = decodeVlq(mappings, i);
      if (next === i) {
        i++;
        break;
      }
      fields.push(value);
      i = next;
    }
    if (fields.length === 0) continue;

    generatedColumn += fields[0]!;
    if (fields.length >= 4) {
      sourceIndex += fields[1]!;
      originalLine += fields[2]!;
      originalColumn += fields[3]!;
      if (fields.length >= 5) nameIndex += fields[4]!;
      current.push({
        generatedColumn,
        sourceIndex,
        originalLine,
        originalColumn,
        nameIndex: fields.length >= 5 ? nameIndex : -1,
      });
    }
  }
  lines.push(current);
  return lines;
}

export interface ResolvedPosition {
  source: string;
  line: number;
  column: number;
  name?: string;
}

export class SourceMapConsumer {
  private readonly map: RawSourceMap;
  private readonly lines: Segment[][];

  constructor(map: RawSourceMap) {
    this.map = map;
    this.lines = decodeMappings(map.mappings ?? '');
  }

  /** 1-based line, 1-based column in, 1-based out. */
  originalPositionFor(line: number, column: number): ResolvedPosition | null {
    const segments = this.lines[line - 1];
    if (!segments || segments.length === 0) return null;

    // Last segment whose generated column is <= the one we are looking for.
    let best: Segment | undefined;
    for (const seg of segments) {
      if (seg.generatedColumn <= column - 1) best = seg;
      else break;
    }
    best ??= segments[0];
    if (!best) return null;

    const sources = this.map.sources ?? [];
    let source = sources[best.sourceIndex];
    if (!source) return null;
    if (this.map.sourceRoot) {
      source = `${this.map.sourceRoot.replace(/\/$/, '')}/${source.replace(/^\//, '')}`;
    }

    const name =
      best.nameIndex >= 0 ? (this.map.names ?? [])[best.nameIndex] ?? undefined : undefined;

    return {
      source: normalizeFilePath(source),
      line: best.originalLine + 1,
      column: best.originalColumn + 1,
      ...(name ? { name } : {}),
    };
  }
}

const SOURCE_MAPPING_URL_RE = /[#@]\s*sourceMappingURL=(\S+)\s*$/;
const DATA_URL_RE = /^data:application\/json[^,]*;base64,(.*)$/;

/**
 * Locate and parse the map for a generated file: an adjacent `.map`, or an
 * inline/relative `sourceMappingURL` comment in the file's tail.
 */
export function loadSourceMap(
  generatedFileAbs: string,
  readFile: FileReader,
): SourceMapConsumer | null {
  const tryParse = (text: string | null): SourceMapConsumer | null => {
    if (!text) return null;
    try {
      const parsed = JSON.parse(text) as RawSourceMap;
      if (!parsed.mappings) return null;
      return new SourceMapConsumer(parsed);
    } catch {
      return null;
    }
  };

  const adjacent = tryParse(readFile(`${generatedFileAbs}.map`));
  if (adjacent) return adjacent;

  const contents = readFile(generatedFileAbs);
  if (!contents) return null;

  const tail = contents.slice(-2000).split(/\r?\n/).reverse();
  for (const line of tail) {
    const m = SOURCE_MAPPING_URL_RE.exec(line.trim());
    if (!m?.[1]) continue;
    const url = m[1];

    const data = DATA_URL_RE.exec(url);
    if (data?.[1]) {
      try {
        return tryParse(Buffer.from(data[1], 'base64').toString('utf8'));
      } catch {
        return null;
      }
    }
    const dir = generatedFileAbs.replace(/[\\/][^\\/]*$/, '');
    return tryParse(readFile(`${dir}/${url}`));
  }
  return null;
}

export interface ResolveOptions {
  workspaceRoot: string;
  readFile: FileReader;
  vendorDirs?: string[];
}

/**
 * Map any bundled frames back to authored source. Frames that are already
 * source, or that have no usable map, are returned unchanged except for the
 * `sourceMapAvailable` flag — which is the point: an unmapped `dist/` frame
 * must be visibly untrustworthy rather than quietly wrong.
 */
export function resolveFrames(frames: Frame[], opts: ResolveOptions): Frame[] {
  const cache = new Map<string, SourceMapConsumer | null>();

  return frames.map((frame) => {
    if (!looksBundled(frame.file)) return frame;

    const abs = frame.file.match(/^(?:[A-Za-z]:)?\//)
      ? frame.file
      : `${opts.workspaceRoot.replace(/[\\/]+$/, '')}/${frame.file}`;

    let consumer = cache.get(abs);
    if (consumer === undefined) {
      consumer = loadSourceMap(abs, opts.readFile);
      cache.set(abs, consumer);
    }
    if (!consumer) return { ...frame, sourceMapAvailable: false };

    const pos = consumer.originalPositionFor(frame.line, frame.column ?? 1);
    if (!pos) return { ...frame, sourceMapAvailable: false };

    // Sources are usually relative to the generated file's directory.
    const dir = abs.replace(/[\\/][^\\/]*$/, '');
    const resolvedAbs = pos.source.startsWith('.')
      ? `${dir}/${pos.source}`
      : pos.source;
    const file = relativizePath(collapseDots(resolvedAbs), opts.workspaceRoot);

    return {
      ...frame,
      file,
      line: pos.line,
      column: pos.column,
      symbol: pos.name ?? frame.symbol,
      isProjectOwned: isProjectOwnedPath(file, { vendorDirs: opts.vendorDirs }),
      sourceMapAvailable: true,
    };
  });
}

/** `a/b/../c` -> `a/c`, without touching the filesystem. */
function collapseDots(p: string): string {
  const parts = normalizeFilePath(p).split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (part === '.') continue;
    if (part === '..') {
      if (out.length && out[out.length - 1] !== '..') out.pop();
      else out.push(part);
      continue;
    }
    out.push(part);
  }
  return out.join('/');
}
