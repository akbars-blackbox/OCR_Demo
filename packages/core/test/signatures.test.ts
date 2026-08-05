/**
 * The capture decision. PHASE-1-SENSING.md §1.3, and the budget in exit gate
 * §5.7: "False positive rate < 1 per hour — an agent that cries wolf gets
 * uninstalled."
 *
 * Everything in this file is about *not* capturing. The cost of a miss is that
 * the developer runs one command manually; the cost of a false positive is that
 * they turn the extension off, and then every later phase is worth nothing to
 * them. So the asymmetry is deliberate and these tests encode it.
 */

import { describe, expect, it } from 'vitest';
import { decideCapture, isBenignFailure } from '../src/capture/signatures.js';

describe('decideCapture()', () => {
  describe('captures', () => {
    it('a non-zero exit with output', () => {
      const d = decideCapture({ text: 'Error: boom\n    at fn (src/a.ts:1:1)', exitCode: 1 });
      expect(d.capture).toBe(true);
      expect(d.reason).toBe('nonzero-exit');
    });

    it('a non-zero exit with no output at all', () => {
      // A command that failed silently is still a failure worth recording, even
      // though there will be nothing to parse.
      const d = decideCapture({ text: '', exitCode: 137 });
      expect(d.capture).toBe(true);
      expect(d.reason).toBe('exit-without-output');
    });

    it('a stack trace on a still-running dev server', () => {
      // §1.3: "dev servers often don't exit".
      const d = decideCapture({
        text: 'TypeError: Cannot read properties of undefined\n    at render (src/App.tsx:12:4)',
        longRunning: true,
      });
      expect(d.capture).toBe(true);
      expect(d.reason).toBe('error-signature');
    });

    it('a vite overlay error on exit code 0', () => {
      const d = decideCapture({
        text: '10:04:11 AM [vite] Internal server error: Failed to resolve import "./X"',
        exitCode: 0,
      });
      expect(d.capture).toBe(true);
    });

    it('a python traceback on exit code 0', () => {
      const d = decideCapture({
        text: 'Traceback (most recent call last):\n  File "app.py", line 1, in <module>\nKeyError: 1',
        exitCode: 0,
      });
      expect(d.capture).toBe(true);
    });
  });

  describe('refuses', () => {
    it('ordinary successful output', () => {
      const d = decideCapture({ text: 'vite v6.0.5  ready in 412 ms', exitCode: 0 });
      expect(d.capture).toBe(false);
      expect(d.reason).toBe('no-signal');
    });

    it('a successful typecheck that mentions errors', () => {
      // "Found 0 errors" contains the word "error" and is the output of a
      // *passing* build.
      const d = decideCapture({ text: 'Found 0 errors. Watching for file changes.', exitCode: 0 });
      expect(d.capture).toBe(false);
    });

    it('npm deprecation warnings', () => {
      const d = decideCapture({
        text: 'npm warn deprecated inflight@1.0.6: This module is not supported',
        exitCode: 0,
      });
      expect(d.capture).toBe(false);
    });

    it('node deprecation warnings', () => {
      const d = decideCapture({
        text: '(node:1234) [DEP0040] DeprecationWarning: The punycode module is deprecated.',
        exitCode: 0,
      });
      expect(d.capture).toBe(false);
    });

    it('HMR chatter from a dev server', () => {
      const d = decideCapture({
        text: '2:11:04 PM [vite] hmr update /src/App.tsx\n2:11:05 PM [vite] page reload src/main.tsx',
        exitCode: 0,
      });
      expect(d.capture).toBe(false);
    });

    it('a passing test run', () => {
      const d = decideCapture({
        text: ' Test Files  3 passed (3)\n      Tests  41 passed (41)',
        exitCode: 0,
      });
      expect(d.capture).toBe(false);
    });

    it('an empty buffer', () => {
      expect(decideCapture({ text: '   \n  ', exitCode: 0 }).capture).toBe(false);
    });
  });

  it('captures a real failure even when benign markers are also present', () => {
    // A build that prints "compiled successfully" for one target and fails on
    // another must not be suppressed by the success line.
    const d = decideCapture({
      text: 'web: compiled successfully\napi: npm error code ELIFECYCLE\napi: npm error Exit status 1',
      exitCode: 0,
    });
    expect(d.capture).toBe(true);
  });

  it('reports which signature fired, for debugging a false positive', () => {
    const d = decideCapture({ text: 'Traceback (most recent call last):', exitCode: 0 });
    expect(d.signature).toBeTruthy();
  });
});

describe('isBenignFailure()', () => {
  it('ignores a user interrupt', () => {
    // Ctrl-C on a dev server is the single most common non-zero exit there is.
    expect(isBenignFailure('npm run dev', 130)).toBe(true);
    expect(isBenignFailure('pytest', 143)).toBe(true);
  });

  it('ignores commands whose non-zero exit is routine', () => {
    expect(isBenignFailure('grep -r needle src/', 1)).toBe(true);
    expect(isBenignFailure('git diff --exit-code', 1)).toBe(true);
    expect(isBenignFailure('ls missing-dir', 2)).toBe(true);
  });

  it('does not ignore a real build or test command', () => {
    expect(isBenignFailure('npm test', 1)).toBe(false);
    expect(isBenignFailure('pytest tests/', 1)).toBe(false);
    expect(isBenignFailure('tsc --noEmit', 2)).toBe(false);
  });

  it('handles a missing command', () => {
    expect(isBenignFailure(undefined, 1)).toBe(false);
  });
});
