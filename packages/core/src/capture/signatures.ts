/**
 * "Did something actually break?" — the gate in front of every capture source.
 *
 * PHASE-1-SENSING.md §1.3: capture on a non-zero exit code, *or* on output
 * matching known error signatures on a zero exit, because dev servers do not
 * exit when they fail. §1.3 is also where the false-positive budget in §5.7
 * gets spent, so the zero-exit path is deliberately strict: a dev server prints
 * warnings constantly, and an agent that captures those gets uninstalled.
 *
 * The suppression list here is the static half of the risk table's "signature
 * allowlist for 'this is actually fine'". The learned half arrives in Phase 2.
 */

import { stripAnsi } from '../ansi.js';

/**
 * Task runners (turbo, nx, concurrently) tag every line with the package that
 * produced it — `api: npm error code ELIFECYCLE`. An anchored match misses
 * exactly the monorepo builds where a failure is hardest to spot by eye.
 * npm also renamed its prefix from `ERR!` to `error` in v11, and both are in
 * the wild.
 */
const LABEL = String.raw`(?:[\w@/.-]{1,30}\s*[:|]\s+)?`;
const NPM_ERROR_LINE = new RegExp(String.raw`^\s*${LABEL}(?:npm|pnpm|yarn) (?:ERR!|error)\b`, 'm');

/**
 * Signatures strong enough to survive a benign marker elsewhere in the output.
 * A monorepo build where one package compiles and another fails prints both
 * "compiled successfully" and the failure; suppressing on the former loses the
 * latter.
 */
const UNSUPPRESSABLE: RegExp[] = [
  NPM_ERROR_LINE,
  /^\s*fatal(?: error)?:/im,
  /^\s*panic:/m,
  /\bCommand failed with exit code \d+/,
  /^\s*Traceback \(most recent call last\):/m,
];

/** Output shapes that mean a real failure even when the process is still alive. */
const FAILURE_SIGNATURES: RegExp[] = [
  NPM_ERROR_LINE,
  /^\s*(?:Uncaught\s+)?(?:[A-Z][A-Za-z]*)?(?:Error|Exception)\b.*:/m,
  /^\s*Traceback \(most recent call last\):/m,
  /^\s*at\s+\S+\s+\(.*:\d+:\d+\)/m,
  /\[vite\][^\n]*(?:Internal server error|Failed to resolve|Pre-transform error)/,
  /\[plugin:[^\]]+\]/,
  /^\s*(?:✘|✖)\s*\[ERROR\]/m,
  /\bTS\d{4,5}\s*:/,
  /^=+\s*FAILURES\s*=+$/m,
  /^\s*●\s+\S/m,
  /\bTests?\s+\d+ failed\b/,
  /\bECONNREFUSED\b|\bEADDRINUSE\b/,
  /\bUnhandledPromiseRejection\b|\bunhandledRejection\b/,
  /\bsegmentation fault\b/i,
  /\bFATAL ERROR:.*heap out of memory/i,
];

/**
 * Shapes that look alarming and are not. Checked first — several of these
 * contain the literal word "error", and one of them ("0 errors") is emitted by
 * a *successful* build.
 */
const SUPPRESSED: RegExp[] = [
  /\bFound 0 errors?\b/i,
  /\b0 errors?, \d+ warnings?\b/i,
  /^\s*npm warn\b/im,
  /\b(?:Deprecation|Experimental)Warning\b/,
  /\bpunycode\b.*\bdeprecated\b/i,
  /\[vite\] hmr update\b/i,
  /\[vite\] (?:page reload|connected|connecting)/i,
  /\bwatching for file changes\b/i,
  /\bready in \d+\s*ms\b/i,
  /\bcompiled successfully\b/i,
  /\bwebpack compiled with \d+ warnings?\b/i,
  /\bNo tests? found\b/i,
  /\bAll checks passed\b/i,
  /\bwarning:? .*is deprecated\b/i,
  // A test runner reporting only skipped/passed results.
  /\bTests\s+\d+ passed\b(?!.*failed)/,
];

export interface CaptureDecision {
  capture: boolean;
  reason:
    | 'nonzero-exit'
    | 'error-signature'
    | 'suppressed'
    | 'no-signal'
    | 'empty'
    | 'exit-without-output';
  /** Which signature fired, for debugging a false positive. */
  signature?: string;
}

export interface CaptureDecisionInput {
  text: string;
  exitCode?: number;
  /**
   * True for long-running processes (dev servers, watch mode) where exiting is
   * the abnormal case and output is the only signal available.
   */
  longRunning?: boolean;
}

export function decideCapture(input: CaptureDecisionInput): CaptureDecision {
  const text = stripAnsi(input.text ?? '');
  const trimmed = text.trim();

  const failed = input.exitCode !== undefined && input.exitCode !== 0;

  if (!trimmed) {
    // A command that failed silently is still a failure worth recording, but
    // there is nothing to parse, so the caller has to synthesize the message.
    return failed
      ? { capture: true, reason: 'exit-without-output' }
      : { capture: false, reason: 'empty' };
  }

  const signature = FAILURE_SIGNATURES.find((re) => re.test(text));

  if (failed) {
    return {
      capture: true,
      reason: 'nonzero-exit',
      ...(signature ? { signature: signature.source } : {}),
    };
  }

  // Zero exit (or still running): only an explicit signature counts, and only
  // if nothing benign explains it — unless the signature is one that no amount
  // of adjacent success output should be able to talk us out of.
  if (!signature) return { capture: false, reason: 'no-signal' };
  const unsuppressable = UNSUPPRESSABLE.some((re) => re.test(text));
  if (!unsuppressable && SUPPRESSED.some((re) => re.test(text))) {
    return { capture: false, reason: 'suppressed' };
  }

  return { capture: true, reason: 'error-signature', signature: signature.source };
}

/**
 * Interactive commands whose non-zero exit is routine — a cancelled prompt, a
 * `grep` that found nothing, a user pressing Ctrl-C. Capturing these is the
 * most common source of "it cried wolf" in a day of real use.
 */
const BENIGN_COMMANDS = [
  /^\s*(?:git\s+)?(?:diff|log|status|show)\b/,
  /^\s*grep\b/,
  /^\s*rg\b/,
  /^\s*find\b/,
  /^\s*which\b/,
  /^\s*test\b/,
  /^\s*\[\s/,
  /^\s*cd\b/,
  /^\s*ls\b/,
  /^\s*clear\b/,
  /^\s*exit\b/,
  /^\s*man\b/,
  /^\s*less\b/,
  /^\s*head\b/,
  /^\s*tail\b/,
  /^\s*cat\b/,
  /^\s*echo\b/,
];

/** Exit codes that mean "the user stopped it", not "it broke". */
const USER_INTERRUPT_CODES = new Set([130, 131, 143, 3221225786]);

export function isBenignFailure(command: string | undefined, exitCode: number | undefined): boolean {
  if (exitCode !== undefined && USER_INTERRUPT_CODES.has(exitCode)) return true;
  if (!command) return false;
  return BENIGN_COMMANDS.some((re) => re.test(command));
}
