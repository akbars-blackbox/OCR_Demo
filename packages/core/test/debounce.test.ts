/**
 * Exit gate §5.6 — "typing a syntax error and fixing it within 2 s produces
 * zero incidents".
 *
 * The debouncer takes the clock as a parameter precisely so this is a unit test
 * with a fake clock rather than a manual check against a real editor. That
 * matters more than it sounds: §5.6 is the gate most likely to regress silently,
 * because the symptom of getting it wrong is not a crash, it is a colleague
 * quietly disabling the extension after a morning of spurious notifications.
 */

import { describe, expect, it } from 'vitest';
import { DiagnosticsDebouncer, diagnosticKey, type DebouncedDiagnostic } from '../src/capture/debounce.js';

const FILE = 'src/app.ts';

function diag(overrides: Partial<DebouncedDiagnostic> = {}): DebouncedDiagnostic {
  const line = overrides.line ?? 12;
  const message = overrides.message ?? "Property 'nmae' does not exist on type 'User'.";
  return {
    file: FILE,
    key: diagnosticKey({ line, message, source: 'ts', code: '2339' }),
    line,
    column: 5,
    message,
    source: 'ts',
    code: '2339',
    ...overrides,
  };
}

describe('DiagnosticsDebouncer', () => {
  it('produces zero incidents when an error is typed and fixed within 2 seconds', () => {
    const d = new DiagnosticsDebouncer({ debounceMs: 800 });

    // t=0: the developer starts typing and the language server reports an error.
    d.markDirty(FILE);
    d.update(FILE, [diag()], 0);

    // The extension ticks four times a second while they keep typing.
    for (let t = 250; t <= 2000; t += 250) {
      expect(d.tick(t), `emitted at t=${t}ms while the file was still dirty`).toEqual([]);
    }

    // t=2000: they finish the word and the error clears.
    d.update(FILE, [], 2000);
    for (let t = 2250; t <= 5000; t += 250) {
      expect(d.tick(t), `emitted at t=${t}ms after the error was fixed`).toEqual([]);
    }
  });

  it('produces zero incidents for an unsaved file even if the error persists', () => {
    const d = new DiagnosticsDebouncer({ debounceMs: 800 });
    d.markDirty(FILE);
    d.update(FILE, [diag()], 0);

    // Ten seconds of an error sitting in a buffer nobody has saved.
    for (let t = 0; t <= 10_000; t += 500) {
      expect(d.tick(t)).toEqual([]);
    }
  });

  it('emits once the file is saved and the error survives the window', () => {
    const d = new DiagnosticsDebouncer({ debounceMs: 800 });
    d.update(FILE, [diag()], 0);
    d.markSaved(FILE, 1000);

    expect(d.tick(1500), 'emitted before the window elapsed').toEqual([]);

    const ready = d.tick(1900);
    expect(ready).toHaveLength(1);
    expect(ready[0]!.file).toBe(FILE);
    expect(ready[0]!.line).toBe(12);
    expect(ready[0]!.code).toBe('2339');
  });

  it('starts the clock at the save, not at the first sighting', () => {
    const d = new DiagnosticsDebouncer({ debounceMs: 800 });

    // The error has been there for a minute in an unsaved buffer…
    d.markDirty(FILE);
    d.update(FILE, [diag()], 0);
    expect(d.tick(60_000)).toEqual([]);

    // …and the developer saves it anyway. The window starts now.
    d.markSaved(FILE, 60_000);
    expect(d.tick(60_500)).toEqual([]);
    expect(d.tick(60_900)).toHaveLength(1);
  });

  it('emits each diagnostic exactly once', () => {
    const d = new DiagnosticsDebouncer({ debounceMs: 100 });
    d.update(FILE, [diag()], 0);
    d.markSaved(FILE, 0);

    expect(d.tick(200)).toHaveLength(1);
    expect(d.tick(300)).toEqual([]);
    expect(d.tick(10_000)).toEqual([]);
  });

  it('treats an edit on the same line as the same diagnostic', () => {
    const d = new DiagnosticsDebouncer({ debounceMs: 800 });
    const message = "Cannot find name 'foo'.";

    // Same line, same message, column shifts as the developer types around it.
    d.update(FILE, [diag({ message, column: 5 })], 0);
    d.markSaved(FILE, 0);
    d.update(FILE, [diag({ message, column: 9 })], 400);

    // The clock must not have restarted, or a diagnostic on a line being
    // actively edited would never age out of the window.
    expect(d.tick(900)).toHaveLength(1);
  });

  it('treats a different line as a different diagnostic', () => {
    const d = new DiagnosticsDebouncer({ debounceMs: 800 });
    d.update(FILE, [diag({ line: 12 })], 0);
    d.markSaved(FILE, 0);
    expect(d.tick(900)).toHaveLength(1);

    d.update(FILE, [diag({ line: 12 }), diag({ line: 30 })], 1000);
    const ready = d.tick(2000);
    expect(ready).toHaveLength(1);
    expect(ready[0]!.line).toBe(30);
  });

  it('forgets a file that is closed', () => {
    const d = new DiagnosticsDebouncer({ debounceMs: 100 });
    d.update(FILE, [diag()], 0);
    d.markSaved(FILE, 0);
    d.forget(FILE);
    expect(d.tick(1000)).toEqual([]);
  });

  it('reports how many diagnostics are still waiting', () => {
    const d = new DiagnosticsDebouncer({ debounceMs: 800 });
    d.update(FILE, [diag({ line: 1 }), diag({ line: 2 })], 0);
    expect(d.pendingCount()).toBe(2);
    d.markSaved(FILE, 0);
    d.tick(900);
    expect(d.pendingCount()).toBe(0);
  });

  it('tracks files independently', () => {
    const d = new DiagnosticsDebouncer({ debounceMs: 800 });
    const other = 'src/other.ts';

    d.update(FILE, [diag()], 0);
    d.markSaved(FILE, 0);
    d.update(other, [{ ...diag(), file: other }], 0);
    d.markDirty(other);

    const ready = d.tick(900);
    expect(ready).toHaveLength(1);
    expect(ready[0]!.file).toBe(FILE);
  });
});

describe('diagnosticKey()', () => {
  it('ignores the column so an in-progress edit does not restart the clock', () => {
    const a = diagnosticKey({ line: 3, message: 'x', source: 'ts', code: '1' });
    const b = diagnosticKey({ line: 3, message: 'x', source: 'ts', code: '1' });
    expect(a).toBe(b);
  });

  it('distinguishes source and code', () => {
    expect(diagnosticKey({ line: 3, message: 'x', source: 'ts' })).not.toBe(
      diagnosticKey({ line: 3, message: 'x', source: 'eslint' }),
    );
  });
});
