/**
 * Task and test-run capture. PHASE-1-SENSING.md §1.5.
 *
 * `onDidEndTaskProcess` gives a task and an exit code and *no output* — VS Code
 * does not expose a task's stdout to extensions. The output went to the task's
 * terminal, which `TerminalCapture` is already reading, so this source
 * correlates the two rather than duplicating the plumbing: match the task's
 * terminal by name within a short window, and route the text it collected into
 * the parser chain (§1.5's "route the output into the matching parser" — the
 * chain does the routing, since `pytest` and `vitest` both self-identify).
 *
 * That correlation is also why `OmniController` de-duplicates on fingerprint: a
 * failing `npm test` legitimately produces both a terminal event and a task
 * event for the same failure, and only one of them should reach the user.
 */

import * as vscode from 'vscode';
import type { IncidentKind, Language, ParsedError } from '@omni/core';
import type { OmniController } from '../controller.js';
import type { TerminalCapture } from './terminal.js';

export class TaskCapture implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly controller: OmniController,
    private readonly terminals: TerminalCapture,
    private readonly output: vscode.LogOutputChannel,
  ) {
    this.disposables.push(
      vscode.tasks.onDidEndTaskProcess((e) => void this.onEnd(e)),
    );
  }

  private enabled(): boolean {
    return vscode.workspace.getConfiguration('omni').get<boolean>('capture.tasks', true);
  }

  private async onEnd(e: vscode.TaskProcessEndEvent): Promise<void> {
    if (!this.enabled()) return;
    if (e.exitCode === undefined || e.exitCode === 0) return;

    const task = e.execution.task;
    const name = task.name;
    const command = describeTask(task);

    // Give the terminal reader a moment to finish draining the last chunk.
    await new Promise((resolve) => setTimeout(resolve, 250));

    const match = this.terminals.findRecent(
      (entry) =>
        entry.terminalName.includes(name) ||
        name.includes(entry.terminalName) ||
        (entry.command !== undefined && command !== undefined && entry.command === command),
    );

    if (match?.text?.trim()) {
      await this.controller.capture({
        source: 'task',
        raw: match.text,
        command: command ?? match.command ?? name,
        exitCode: e.exitCode,
        origin: `task:${name}`,
      });
      return;
    }

    // No output to parse. This is still a real failure, but there is nothing to
    // locate, so the incident is synthesized explicitly rather than by feeding
    // an invented error string to the generic parser and hoping it bites.
    this.output.debug(`task "${name}" failed with no correlated output`);
    await this.controller.capture({
      source: 'task',
      raw: `Task "${name}" (${command ?? 'unknown command'}) failed with exit code ${e.exitCode}.`,
      command: command ?? name,
      exitCode: e.exitCode,
      origin: `task:${name}`,
      parsed: synthesize(name, command, e.exitCode, this.controller),
      force: true,
    });
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
  }
}

function describeTask(task: vscode.Task): string | undefined {
  const exec = task.execution;
  if (exec instanceof vscode.ShellExecution) {
    if (exec.commandLine) return exec.commandLine;
    const cmd = typeof exec.command === 'string' ? exec.command : exec.command?.value;
    const args = (exec.args ?? []).map((a) => (typeof a === 'string' ? a : a.value));
    return [cmd, ...args].filter(Boolean).join(' ') || undefined;
  }
  if (exec instanceof vscode.ProcessExecution) {
    return [exec.process, ...(exec.args ?? [])].filter(Boolean).join(' ');
  }
  return undefined;
}

function synthesize(
  name: string,
  command: string | undefined,
  exitCode: number,
  controller: OmniController,
): ParsedError {
  const hay = `${name} ${command ?? ''}`.toLowerCase();
  const kind: IncidentKind = /test|spec|pytest|vitest|jest/.test(hay)
    ? 'test'
    : /lint|eslint|ruff|flake8/.test(hay)
      ? 'lint'
      : /build|compile|bundle|tsc/.test(hay)
        ? 'build'
        : 'unknown';

  const language: Language =
    /pytest|python|poetry|uv\b/.test(hay)
      ? 'python'
      : (controller.profile.languages.find((l) => l !== 'unknown') ?? 'unknown');

  return {
    kind,
    language,
    message: `Task "${name}" failed with exit code ${exitCode}`,
    frames: [],
    // Low: there is no location and no parsed error, only the fact of failure.
    confidence: 0.3,
    parser: 'task:synthetic',
    details: { taskName: name, ...(command ? { command } : {}), exitCode },
  };
}
