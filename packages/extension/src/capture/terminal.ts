/**
 * Terminal capture via the shell integration API. PHASE-1-SENSING.md §1.3.
 *
 * "Do not screen-scrape the terminal buffer" — the buffer is a rendered grid,
 * so a stack trace wider than the panel arrives pre-wrapped with no way to tell
 * a wrap from a real newline, and there is no exit code in it at all.
 *
 * The one non-obvious mechanic: `execution.read()` must be called while the
 * command is still running. By the time `onDidEndTerminalShellExecution` fires
 * the stream is gone, so the reader is started from the *start* event and the
 * text is accumulated into a bounded buffer that the end event then consumes.
 */

import * as vscode from 'vscode';
import type { OmniController } from '../controller.js';

/** Per-execution cap. A dev server can print megabytes; the excerpt is 8 KB. */
const MAX_BUFFER_BYTES = 256 * 1024;

interface Execution {
  buffer: string[];
  bytes: number;
  truncated: boolean;
  commandLine: string;
  startedAt: number;
}

export interface CompletedExecution {
  text: string;
  terminalName: string;
  finishedAt: number;
  command?: string;
  exitCode?: number;
}

export class TerminalCapture implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly active = new Map<vscode.TerminalShellExecution, Execution>();
  /** Last completed output per terminal, for `Omni: Capture Last Failure`. */
  private lastCompleted: { text: string; command?: string; exitCode?: number } | undefined;
  /**
   * Recent completions, newest last. Task capture correlates against this:
   * `onDidEndTaskProcess` reports an exit code but no output, and the task's
   * own terminal is where the output actually went.
   */
  private readonly recent: CompletedExecution[] = [];
  private warnedNoIntegration = false;

  constructor(
    private readonly controller: OmniController,
    private readonly output: vscode.LogOutputChannel,
  ) {
    // The API is stable from VS Code 1.93, but a user on an older build should
    // get a degraded extension, not a broken one.
    if (typeof vscode.window.onDidStartTerminalShellExecution !== 'function') {
      this.output.warn(
        'shell integration API unavailable in this VS Code build — ' +
          'terminal capture is disabled; use "Omni: Capture Last Failure".',
      );
      return;
    }

    this.disposables.push(
      vscode.window.onDidStartTerminalShellExecution((e) => this.onStart(e)),
      vscode.window.onDidEndTerminalShellExecution((e) => void this.onEnd(e)),
      vscode.window.onDidOpenTerminal((t) => this.checkIntegration(t)),
    );
  }

  private onStart(e: vscode.TerminalShellExecutionStartEvent): void {
    if (!this.enabled()) return;

    const record: Execution = {
      buffer: [],
      bytes: 0,
      truncated: false,
      commandLine: e.execution.commandLine.value ?? '',
      startedAt: Date.now(),
    };
    this.active.set(e.execution, record);

    void this.drain(e.execution, record);
  }

  private async drain(
    execution: vscode.TerminalShellExecution,
    record: Execution,
  ): Promise<void> {
    try {
      for await (const chunk of execution.read()) {
        const bytes = Buffer.byteLength(chunk, 'utf8');
        if (record.bytes + bytes > MAX_BUFFER_BYTES) {
          // Keep the tail: errors are at the end of a long run, banners at the
          // start. Dropping from the front is the right direction to lose data.
          record.truncated = true;
          record.buffer.push(chunk);
          record.bytes += bytes;
          while (record.bytes > MAX_BUFFER_BYTES && record.buffer.length > 1) {
            const dropped = record.buffer.shift()!;
            record.bytes -= Buffer.byteLength(dropped, 'utf8');
          }
        } else {
          record.buffer.push(chunk);
          record.bytes += bytes;
        }
      }
    } catch (err) {
      this.output.debug(`terminal stream ended early: ${String(err)}`);
    }
  }

  private async onEnd(e: vscode.TerminalShellExecutionEndEvent): Promise<void> {
    const record = this.active.get(e.execution);
    this.active.delete(e.execution);
    if (!record || !this.enabled()) return;

    // The stream reader may still be a microtask behind the end event.
    await new Promise((resolve) => setTimeout(resolve, 50));

    const text = (record.truncated ? '…\n' : '') + record.buffer.join('');
    const command = e.execution.commandLine.value || record.commandLine;

    this.lastCompleted = {
      text,
      ...(command ? { command } : {}),
      ...(e.exitCode !== undefined ? { exitCode: e.exitCode } : {}),
    };
    this.recent.push({
      text,
      terminalName: e.terminal.name,
      finishedAt: Date.now(),
      ...(command ? { command } : {}),
      ...(e.exitCode !== undefined ? { exitCode: e.exitCode } : {}),
    });
    if (this.recent.length > 12) this.recent.shift();

    await this.controller.capture({
      source: 'terminal',
      raw: text,
      ...(command ? { command } : {}),
      ...(e.exitCode !== undefined ? { exitCode: e.exitCode } : {}),
      origin: e.terminal.name,
    });
  }

  /**
   * Shells without integration (some Windows shells, custom prompts, remote
   * containers) produce no execution events at all. Warn once, then get out of
   * the way — an extension that nags about a shell you chose deliberately is
   * worse than one that quietly does less.
   */
  private checkIntegration(terminal: vscode.Terminal): void {
    if (this.warnedNoIntegration || !this.enabled()) return;
    setTimeout(() => {
      if (this.warnedNoIntegration) return;
      if (terminal.exitStatus !== undefined) return;
      if (terminal.shellIntegration) return;
      this.warnedNoIntegration = true;
      this.output.warn(
        `terminal "${terminal.name}" has no shell integration — automatic capture ` +
          'is unavailable there. "Omni: Capture Last Failure" still works on a selection.',
      );
    }, 4000);
  }

  /** Used by the manual capture command when nothing else is available. */
  getLastCompleted(): { text: string; command?: string; exitCode?: number } | undefined {
    return this.lastCompleted;
  }

  /**
   * Newest completion matching `predicate` within `withinMs`. Used by task
   * capture to find the output that belongs to a task that just failed.
   */
  findRecent(
    predicate: (e: CompletedExecution) => boolean,
    withinMs = 30_000,
  ): CompletedExecution | undefined {
    const cutoff = Date.now() - withinMs;
    for (let i = this.recent.length - 1; i >= 0; i--) {
      const entry = this.recent[i]!;
      if (entry.finishedAt < cutoff) break;
      if (predicate(entry)) return entry;
    }
    return undefined;
  }

  private enabled(): boolean {
    return vscode.workspace.getConfiguration('omni').get<boolean>('capture.terminal', true);
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
    this.active.clear();
  }
}
