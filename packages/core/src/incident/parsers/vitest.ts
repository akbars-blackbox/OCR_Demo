/**
 * vitest / jest failure output — the JS-side counterpart to `pytest.ts`,
 * required by PHASE-1-SENSING.md §1.5 ("route the output into the matching
 * parser (pytest.ts / vitest reporter output)").
 *
 * Both runners embed a V8 stack, so `node.ts` would produce *something* for
 * this input. It would be the wrong something: the test name and the
 * expected/received diff are the two highest-value fields here and `node.ts`
 * discards both, and the first stack frame is often inside the runner rather
 * than in the test.
 */

import type { Frame, IncidentKind, ParsedError, ParserContext } from '../types.js';
import { isProjectOwnedPath, normalizeFilePath, relativizePath } from '../../paths.js';

/** ` FAIL  src/math.test.ts > add > adds numbers` */
const VITEST_FAIL = /^\s*(?:❯\s*)?FAIL\s+(\S+?)(?:\s*[>›]\s*(.+))?$/;
/** ` ❯ src/math.test.ts:7:23` */
const VITEST_FRAME = /^\s*[❯>]\s+(?:(.+?)\s+)?((?:[A-Za-z]:)?[^\s:]+):(\d+):(\d+)\s*$/;
/** `  ● add › adds numbers` */
const JEST_FAIL = /^\s*●\s+(?!Console)(.+?)\s*$/;
/** `      at Object.<anonymous> (src/math.test.js:7:23)` */
const AT_FRAME = /^\s*at\s+(?:(.+?)\s+)?\(?((?:[A-Za-z]:)?[^()\s]+?):(\d+):(\d+)\)?\s*$/;
const ASSERT_HEADER =
  /^\s*(AssertionError|Error|TypeError|ReferenceError|JestAssertionError)\b\s*:?\s*(.*)$/;

const MARKERS = [
  'Test Files',
  'FAIL ',
  'Tests  ',
  '● ',
  'AssertionError',
  'expect(received)',
  'Unhandled Error',
];

export function parseVitest(raw: string, ctx: ParserContext): ParsedError | null {
  if (!raw) return null;
  const stripped = raw;

  // "Unhandled Errors" is its own entry point, not a variant of a failing test:
  // an error thrown outside an assertion (in a React effect, a timer, an
  // unawaited promise) leaves every test *passing* and the process exiting 0,
  // while something is very obviously broken. That is the same zero-exit case
  // §1.3 describes for dev servers, and dropping it here would push it to the
  // generic parser, which would find the message and lose the frames.
  const looksLikeRunner =
    /\bFAIL\b/.test(stripped) ||
    /^\s*●/m.test(stripped) ||
    /Test Files\s+\d+ failed/.test(stripped) ||
    /Unhandled Error/i.test(stripped);
  if (!looksLikeRunner) return null;
  if (!MARKERS.some((m) => stripped.includes(m))) return null;

  const lines = stripped.split(/\r?\n/);

  let testFile: string | undefined;
  let testName: string | undefined;

  for (const line of lines) {
    const v = VITEST_FAIL.exec(line);
    if (v?.[1]) {
      testFile = v[1];
      testName = v[2]?.trim();
      break;
    }
    const j = JEST_FAIL.exec(line);
    if (j?.[1]) {
      testName = j[1].replace(/\s*›\s*/g, ' > ').trim();
      break;
    }
  }

  const { message, exception } = extractAssertion(lines);
  const diff = extractDiff(lines);
  const frames = extractFrames(lines, ctx);

  // A green run mentions "Test Files" too. Require an actual failure signal.
  if (!testName && !message && !/\bFAIL\b/.test(stripped)) return null;

  if (testFile && frames.length === 0) {
    const file = relativizePath(normalizeFilePath(testFile), ctx.workspaceRoot);
    frames.push({
      file,
      line: 1,
      isProjectOwned: isProjectOwnedPath(file, { vendorDirs: ctx.profile?.vendorDirs }),
      raw: testFile,
    });
  }

  const details: Record<string, unknown> = {};
  if (testName) details.testId = testFile ? `${testFile} > ${testName}` : testName;
  else if (testFile) details.testId = testFile;
  if (exception) details.exception = exception;
  if (diff) details.assertionDiff = diff;
  const failedCount = /Tests\s+(\d+) failed/.exec(stripped)?.[1];
  if (failedCount) details.failureCount = Number(failedCount);

  const headline = message || (testName ? `Test failed: ${testName}` : 'Test run failed');

  let confidence = frames.some((f) => f.isProjectOwned) ? 0.9 : 0.75;
  if (!message) confidence = 0.65;

  return {
    kind: classifyFailure(exception, diff),
    language: detectLanguage(frames),
    message: headline,
    frames,
    confidence,
    parser: 'vitest',
    details,
  };
}

/**
 * A test run reports two very different things through the same channel. An
 * assertion that did not hold is a `test` incident — the code ran fine and
 * produced the wrong answer. An uncaught `TypeError` is a `runtime` incident
 * that a test happened to be the one to trip over, and calling it `test` would
 * send Phase 3 looking at the assertion instead of at the crash.
 */
function classifyFailure(exception: string | undefined, diff: string | undefined): IncidentKind {
  if (!exception) return 'test';
  if (exception === 'AssertionError' || exception === 'JestAssertionError') return 'test';
  if (diff) return 'test';
  return 'runtime';
}

function extractAssertion(lines: string[]): { message: string; exception?: string } {
  for (const line of lines) {
    const m = ASSERT_HEADER.exec(line);
    if (m?.[1] && (m[2] ?? '').trim()) {
      return { message: `${m[1]}: ${(m[2] ?? '').trim()}`, exception: m[1] };
    }
  }
  // jest style: `expect(received).toBe(expected)` then Expected/Received lines.
  const idx = lines.findIndex((l) => /^\s*expect\(/.test(l));
  if (idx >= 0) {
    const expected = lines.find((l) => /^\s*Expected:/.test(l))?.trim();
    const received = lines.find((l) => /^\s*Received:/.test(l))?.trim();
    const tail = [expected, received].filter(Boolean).join(', ');
    return {
      message: tail ? `${lines[idx]!.trim()} — ${tail}` : lines[idx]!.trim(),
      exception: 'AssertionError',
    };
  }
  return { message: '' };
}

function extractDiff(lines: string[]): string | undefined {
  const start = lines.findIndex((l) => /^\s*[-+]?\s*Expected\b/.test(l) || /^\s*Expected:/.test(l));
  if (start < 0) return undefined;
  const block = lines.slice(start, start + 12).filter((l) => l.trim());
  return block.length ? block.join('\n') : undefined;
}

function extractFrames(lines: string[], ctx: ParserContext): Frame[] {
  const frames: Frame[] = [];
  const seen = new Set<string>();

  const push = (fileRaw: string, line: string, col: string, symbol: string | undefined, raw: string) => {
    const file = relativizePath(normalizeFilePath(fileRaw), ctx.workspaceRoot);
    const key = `${file}:${line}:${col}`;
    if (seen.has(key)) return;
    seen.add(key);
    const frame: Frame = {
      file,
      line: Number(line),
      column: Number(col),
      isProjectOwned: isProjectOwnedPath(file, { vendorDirs: ctx.profile?.vendorDirs }),
      raw: raw.trim(),
    };
    if (symbol?.trim()) frame.symbol = symbol.trim();
    frames.push(frame);
  };

  for (const line of lines) {
    const v = VITEST_FRAME.exec(line);
    if (v?.[2] && v[3] && v[4] && /\.[cm]?[jt]sx?$/.test(v[2])) {
      push(v[2], v[3], v[4], v[1], line);
      continue;
    }
    const a = AT_FRAME.exec(line);
    if (a?.[2] && a[3] && a[4]) {
      push(a[2], a[3], a[4], a[1], line);
    }
  }

  // Project frames first — runner internals are never the thing to open.
  frames.sort((x, y) => Number(y.isProjectOwned) - Number(x.isProjectOwned));
  return frames;
}

function detectLanguage(frames: Frame[]): 'ts' | 'js' {
  return frames.some((f) => /\.[cm]?tsx?$/.test(f.file)) ? 'ts' : 'js';
}
