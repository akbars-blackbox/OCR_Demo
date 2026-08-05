import type { ParsedError, Parser, ParserContext } from '../types.js';
import { stripAnsi } from '../../ansi.js';
import { parseNode } from './node.js';
import { parsePython } from './python.js';
import { parseVite } from './vite.js';
import { parsePytest } from './pytest.js';
import { parseVitest } from './vitest.js';
import { parseTsc } from './tsc.js';
import { parseGeneric } from './generic.js';

export { parseNode, parsePython, parseVite, parsePytest, parseVitest, parseTsc, parseGeneric };

/**
 * Try in order, first non-null wins, `generic` last (PHASE-1-SENSING.md §1.7).
 *
 * The ordering is not alphabetical and not arbitrary — each parser earlier in
 * the list can produce input that a later one would also match, but worse:
 *
 *   pytest before python   pytest output *contains* tracebacks; the raw
 *                          traceback parser would lose the test id and diff
 *   vitest before node     vitest output contains V8 stacks, same reasoning
 *   vite   before node     vite prints `at` frames under its own error
 *   tsc    before generic  generic would find the location but drop the code
 */
export const PARSER_CHAIN: Array<{ name: string; parse: Parser }> = [
  { name: 'pytest', parse: parsePytest },
  { name: 'vitest', parse: parseVitest },
  { name: 'vite', parse: parseVite },
  { name: 'tsc', parse: parseTsc },
  { name: 'python', parse: parsePython },
  { name: 'node', parse: parseNode },
  { name: 'generic', parse: parseGeneric },
];

export { stripAnsi } from '../../ansi.js';

/**
 * Run the chain. Returns the first parser that claims the text, or null when
 * every parser declines — which is a valid and common answer, and the reason
 * the false-positive budget in §5.7 is achievable at all.
 */
export function parseError(raw: string, ctx: ParserContext): ParsedError | null {
  const text = stripAnsi(raw ?? '');
  if (!text.trim()) return null;

  for (const entry of PARSER_CHAIN) {
    let result: ParsedError | null = null;
    try {
      result = entry.parse(text, ctx);
    } catch {
      // A parser throwing on weird input must never take capture down with it;
      // the next parser gets its turn. Silence is correct — a parser crash is
      // not something the user can act on.
      result = null;
    }
    if (result) return result;
  }
  return null;
}
