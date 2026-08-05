/**
 * Diagnostics debouncing. PHASE-1-SENSING.md §1.4 and exit gate §5.6.
 *
 * "An unsaved half-typed file generates dozens of transient errors. Require the
 * error to survive the debounce window *and* the file to be saved."
 *
 * This lives in `core` rather than next to the VS Code listener specifically so
 * gate §5.6 ("typing a syntax error and fixing it within 2 s produces zero
 * incidents") is a unit test with a fake clock rather than a manual check
 * against a real editor. The extension side is a thin adapter that forwards
 * `onDidChangeDiagnostics` and `onDidSaveTextDocument` into these two methods.
 *
 * The eligibility clock starts at `max(firstSeen, lastSaved)`, not at
 * `firstSeen`. Saving a file that already had an error is a fresh assertion by
 * the developer that they meant it; an error that appeared while the file was
 * dirty has not been claimed by anyone yet.
 */

export interface DebouncedDiagnostic {
  /** Workspace-relative file path. */
  file: string;
  /** Stable identity of one diagnostic within a file. */
  key: string;
  line: number;
  column?: number;
  message: string;
  /** `ts`, `eslint`, `pylance`, … */
  source?: string;
  code?: string;
}

interface Tracked extends DebouncedDiagnostic {
  firstSeenAt: number;
  lastSeenAt: number;
  emitted: boolean;
}

export interface DebouncerOptions {
  debounceMs?: number;
  /** Emit even for unsaved files. Off by default, and off is the point. */
  requireSaved?: boolean;
}

export class DiagnosticsDebouncer {
  private readonly debounceMs: number;
  private readonly requireSaved: boolean;
  /** file -> key -> tracked */
  private readonly tracked = new Map<string, Map<string, Tracked>>();
  private readonly savedAt = new Map<string, number>();
  private readonly dirty = new Set<string>();

  constructor(opts: DebouncerOptions = {}) {
    this.debounceMs = opts.debounceMs ?? 800;
    this.requireSaved = opts.requireSaved ?? true;
  }

  /**
   * Replace the full set of error diagnostics currently reported for `file`.
   * Diagnostics that disappear are forgotten, which is what makes "fixed within
   * 2 seconds" produce nothing at all rather than an incident plus a
   * resolution.
   */
  update(file: string, diagnostics: DebouncedDiagnostic[], now: number): void {
    if (diagnostics.length === 0) {
      this.tracked.delete(file);
      return;
    }

    const previous = this.tracked.get(file) ?? new Map<string, Tracked>();
    const next = new Map<string, Tracked>();

    for (const d of diagnostics) {
      const existing = previous.get(d.key);
      next.set(d.key, {
        ...d,
        firstSeenAt: existing?.firstSeenAt ?? now,
        lastSeenAt: now,
        emitted: existing?.emitted ?? false,
      });
    }
    this.tracked.set(file, next);
  }

  markSaved(file: string, now: number): void {
    this.savedAt.set(file, now);
    this.dirty.delete(file);
  }

  markDirty(file: string): void {
    this.dirty.add(file);
  }

  /** Forget a file entirely — closed editor, deleted file, workspace change. */
  forget(file: string): void {
    this.tracked.delete(file);
    this.savedAt.delete(file);
    this.dirty.delete(file);
  }

  reset(): void {
    this.tracked.clear();
    this.savedAt.clear();
    this.dirty.clear();
  }

  /**
   * Diagnostics that have survived the window and are ready to become
   * incidents. Each is returned exactly once; call this from a timer.
   */
  tick(now: number): DebouncedDiagnostic[] {
    const ready: DebouncedDiagnostic[] = [];

    for (const [file, byKey] of this.tracked) {
      if (this.requireSaved) {
        if (this.dirty.has(file)) continue;
        if (!this.savedAt.has(file)) continue;
      }
      const savedAt = this.savedAt.get(file) ?? 0;

      for (const entry of byKey.values()) {
        if (entry.emitted) continue;
        const eligibleAt = Math.max(entry.firstSeenAt, savedAt) + this.debounceMs;
        if (now < eligibleAt) continue;

        entry.emitted = true;
        ready.push({
          file: entry.file,
          key: entry.key,
          line: entry.line,
          ...(entry.column !== undefined ? { column: entry.column } : {}),
          message: entry.message,
          ...(entry.source ? { source: entry.source } : {}),
          ...(entry.code ? { code: entry.code } : {}),
        });
      }
    }

    return ready;
  }

  /** Diagnostics currently being tracked but not yet emitted. For the UI. */
  pendingCount(): number {
    let n = 0;
    for (const byKey of this.tracked.values()) {
      for (const entry of byKey.values()) if (!entry.emitted) n++;
    }
    return n;
  }
}

/**
 * A stable identity for one diagnostic. Deliberately excludes the column: a
 * type error's column shifts as you type on the same line, and treating that as
 * a new diagnostic would restart the debounce clock forever.
 */
export function diagnosticKey(d: {
  line: number;
  message: string;
  source?: string;
  code?: string;
}): string {
  return [d.source ?? '', d.code ?? '', d.line, d.message.slice(0, 200)].join('|');
}
