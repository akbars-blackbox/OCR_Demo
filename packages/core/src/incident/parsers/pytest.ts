/**
 * pytest failure output. PHASE-1-SENSING.md §1.7.
 *
 * pytest's report is structurally rich and worth parsing properly: it carries
 * the failing test id, an assertion diff, a call chain, and an exact failure
 * location. Three shapes matter:
 *
 *   FAILURES  — an assertion or exception inside a test
 *   ERRORS    — collection failures (bad import, fixture error), which are
 *               build problems, not test problems, and are classified as such
 *   short test summary info — the one-line-per-failure tail
 *
 * When a run contains several failures we emit a single incident for the first
 * one and record the rest in `details`. One capture, one incident (§5.2); a
 * run with 40 failures is one event to a human, not 40.
 */

import type { Frame, IncidentKind, ParsedError, ParserContext } from '../types.js';
import { isProjectOwnedPath, normalizeFilePath, relativizePath } from '../../paths.js';

const SECTION_RE = /^=+\s*(FAILURES|ERRORS|short test summary info)\s*=+$/;
const BLOCK_HEADER = /^_{3,}\s*(.+?)\s*_{3,}$/;
/** `app/main.py:22: in get_users`  (the call-chain style) */
const CHAIN_FRAME = /^((?:[A-Za-z]:)?[^\s:][^:]*?):(\d+):\s*in\s+(\S+)\s*$/;
/** `tests/test_math.py:7: AssertionError` (the trailing failure location) */
const FAIL_LOC = /^((?:[A-Za-z]:)?[^\s:][^:]*?):(\d+):\s*([A-Za-z_][A-Za-z0-9_.]*)\s*$/;
const SUMMARY_LINE = /^(FAILED|ERROR)\s+(\S+?)(?:\s+-\s+(.*))?$/;
const E_LINE = /^E\s{0,3}(.*)$/;

const PYTEST_MARKERS = [
  '= FAILURES =',
  '=== FAILURES',
  '= ERRORS =',
  '=== ERRORS',
  'short test summary info',
  ' failed,',
  ' failed in ',
  'collected ',
  '=== test session starts',
];

export function parsePytest(raw: string, ctx: ParserContext): ParsedError | null {
  if (!raw) return null;
  if (!PYTEST_MARKERS.some((m) => raw.includes(m))) return null;

  const lines = raw.split(/\r?\n/);
  const sections = splitSections(lines);
  const summary = parseSummary(sections.summary);

  const blocks = [...sections.failures, ...sections.errors];
  const first = blocks[0];

  // Markers matched but no parseable failure block: this is a passing run or a
  // fragment. Refuse, rather than manufacture an incident out of a green run.
  if (!first) {
    if (summary.length === 0) return null;
    const s = summary[0]!;
    return {
      kind: s.status === 'ERROR' ? 'build' : 'test',
      language: 'python',
      message: s.message ? `${s.testId}: ${s.message}` : `Test failed: ${s.testId}`,
      frames: framesFromTestId(s.testId, ctx),
      confidence: 0.6,
      parser: 'pytest',
      details: { testId: s.testId, failureCount: summary.length },
    };
  }

  const parsed = parseBlock(first.lines, ctx);
  const isCollectionError = first.section === 'errors' || /ERROR collecting/i.test(first.title);

  const testId =
    summary.find((s) => first.title.includes(stripParams(s.testId.split('::').pop() ?? '')))?.testId ??
    summary[0]?.testId ??
    first.title;

  const frames = parsed.frames.length ? parsed.frames : framesFromTestId(testId, ctx);

  const details: Record<string, unknown> = {
    testId,
    failureCount: blocks.length || summary.length,
  };
  if (summary.length > 1) details.otherFailures = summary.slice(1).map((s) => s.testId);
  if (parsed.exception) details.exception = parsed.exception;
  if (parsed.assertionDiff) details.assertionDiff = parsed.assertionDiff;
  if (isCollectionError) details.collectionError = true;

  // Same distinction the vitest parser draws: an assertion that did not hold is
  // a `test` incident, an uncaught exception a test happened to trip over is a
  // `runtime` one, and a module that would not import is a `build` one.
  const kind: IncidentKind = isCollectionError
    ? 'build'
    : !parsed.exception || parsed.exception === 'AssertionError' || parsed.exception === 'Failed'
      ? 'test'
      : /^(?:ImportError|ModuleNotFoundError|SyntaxError|IndentationError)$/.test(parsed.exception)
        ? 'build'
        : 'runtime';

  const message =
    parsed.message ||
    summary[0]?.message ||
    `Test failed: ${testId}`;

  let confidence = frames.some((f) => f.isProjectOwned) ? 0.93 : 0.8;
  if (!parsed.message) confidence = 0.65;

  return {
    kind,
    language: 'python',
    message,
    frames,
    confidence,
    parser: 'pytest',
    details,
  };
}

interface Block {
  title: string;
  lines: string[];
  section: 'failures' | 'errors';
}

function splitSections(lines: string[]): {
  failures: Block[];
  errors: Block[];
  summary: string[];
} {
  const failures: Block[] = [];
  const errors: Block[] = [];
  const summary: string[] = [];

  let section: 'failures' | 'errors' | 'summary' | null = null;
  let current: Block | null = null;

  for (const line of lines) {
    const sec = SECTION_RE.exec(line.trim());
    if (sec) {
      const name = sec[1];
      section = name === 'FAILURES' ? 'failures' : name === 'ERRORS' ? 'errors' : 'summary';
      current = null;
      continue;
    }
    // Any other `==== … ====` banner ends the current section.
    if (/^=+.*=+$/.test(line.trim()) && line.trim().length > 8 && section !== null) {
      if (!/short test summary/.test(line)) {
        section = null;
        current = null;
        continue;
      }
    }

    if (section === 'summary') {
      if (line.trim()) summary.push(line.trim());
      continue;
    }
    if (section !== 'failures' && section !== 'errors') continue;

    const header = BLOCK_HEADER.exec(line.trim());
    if (header?.[1]) {
      current = { title: header[1], lines: [], section };
      (section === 'failures' ? failures : errors).push(current);
      continue;
    }
    if (current) current.lines.push(line);
  }

  return { failures, errors, summary };
}

interface ParsedBlock {
  message: string;
  frames: Frame[];
  exception?: string;
  assertionDiff?: string;
}

function parseBlock(lines: string[], ctx: ParserContext): ParsedBlock {
  const eLines: string[] = [];
  const chain: Frame[] = [];
  let failLoc: { file: string; line: number; exception: string; raw: string } | null = null;

  for (const line of lines) {
    const e = E_LINE.exec(line);
    if (e) {
      eLines.push((e[1] ?? '').trimEnd());
      continue;
    }
    const cf = CHAIN_FRAME.exec(line.trim());
    if (cf?.[1] && cf[2]) {
      const file = relativizePath(normalizeFilePath(cf[1]), ctx.workspaceRoot);
      chain.push({
        file,
        line: Number(cf[2]),
        symbol: cf[3],
        isProjectOwned: isProjectOwnedPath(file, { vendorDirs: ctx.profile?.vendorDirs }),
        raw: line.trim(),
      });
      continue;
    }
    const fl = FAIL_LOC.exec(line.trim());
    if (fl?.[1] && fl[2] && fl[3]) {
      failLoc = {
        file: relativizePath(normalizeFilePath(fl[1]), ctx.workspaceRoot),
        line: Number(fl[2]),
        exception: fl[3],
        raw: line.trim(),
      };
    }
  }

  // pytest prints the call chain oldest-first. Reverse to most-recent-first so
  // `primaryLocation` means the same thing as it does for a V8 stack.
  const frames: Frame[] = [];
  if (failLoc) {
    frames.push({
      file: failLoc.file,
      line: failLoc.line,
      isProjectOwned: isProjectOwnedPath(failLoc.file, { vendorDirs: ctx.profile?.vendorDirs }),
      raw: failLoc.raw,
    });
  }
  for (const f of chain.slice().reverse()) {
    if (frames.some((x) => x.file === f.file && x.line === f.line)) continue;
    frames.push(f);
  }

  const exception =
    failLoc?.exception ??
    /^([A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception|Failure))\b/.exec(eLines[0] ?? '')?.[1];

  const headline = eLines.find((l) => l.trim()) ?? '';
  let message = headline.trim();
  if (exception && !message.startsWith(exception)) {
    message = message ? `${exception}: ${message}` : exception;
  }

  const diff = eLines.filter((l) => l.trim()).slice(0, 12).join('\n');

  return {
    message,
    frames,
    ...(exception ? { exception } : {}),
    ...(diff ? { assertionDiff: diff } : {}),
  };
}

function parseSummary(lines: string[]): Array<{ status: string; testId: string; message?: string }> {
  const out: Array<{ status: string; testId: string; message?: string }> = [];
  for (const line of lines) {
    const m = SUMMARY_LINE.exec(line);
    if (m?.[1] && m[2]) {
      out.push({
        status: m[1],
        testId: m[2],
        ...(m[3] ? { message: m[3].trim() } : {}),
      });
    }
  }
  return out;
}

/** `tests/test_api.py::test_get` -> a line-1 frame, better than no frame. */
function framesFromTestId(testId: string, ctx: ParserContext): Frame[] {
  const filePart = testId.split('::')[0];
  if (!filePart || !/\.py$/.test(filePart)) return [];
  const file = relativizePath(normalizeFilePath(filePart), ctx.workspaceRoot);
  return [
    {
      file,
      line: 1,
      isProjectOwned: isProjectOwnedPath(file, { vendorDirs: ctx.profile?.vendorDirs }),
      raw: testId,
    },
  ];
}

function stripParams(name: string): string {
  return name.replace(/\[.*\]$/, '');
}
