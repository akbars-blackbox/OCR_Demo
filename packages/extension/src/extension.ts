/**
 * Activation. PHASE-1-SENSING.md §1.1.
 *
 * Nothing here is allowed to throw. Every capture source is constructed inside
 * its own try/catch and a source that fails to start is logged and skipped —
 * an extension whose activation fails takes every other source down with it,
 * and Phase 1's entire value proposition is "it noticed". Losing browser
 * signals is a degradation; losing activation is an outage.
 */

import * as vscode from 'vscode';
import { OmniController } from './controller.js';
import { TerminalCapture } from './capture/terminal.js';
import { DiagnosticsCapture } from './capture/diagnostics.js';
import { TaskCapture } from './capture/tasks.js';
import { BrowserCapture } from './capture/browser.js';
import { StatusBar } from './ui/statusBar.js';
import { IncidentsView } from './ui/incidentsView.js';
import { registerCommands } from './commands.js';

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('Omni', { log: true });
  context.subscriptions.push(output);
  output.info('Omni activating (Phase 1 — sensing only, no API calls)');

  const controller = new OmniController(context, output);
  context.subscriptions.push(controller);

  const view = new IncidentsView(controller);
  context.subscriptions.push(view);

  const statusBar = new StatusBar(controller);
  context.subscriptions.push(statusBar);

  const terminals = start('terminal', output, () => new TerminalCapture(controller, output));
  if (terminals) context.subscriptions.push(terminals);

  const diagnostics = start('diagnostics', output, () => new DiagnosticsCapture(controller, output));
  if (diagnostics) context.subscriptions.push(diagnostics);

  if (terminals) {
    const tasks = start('tasks', output, () => new TaskCapture(controller, terminals, output));
    if (tasks) context.subscriptions.push(tasks);
  } else {
    output.warn('task capture disabled: it correlates against terminal output, which is off');
  }

  const browser = start(
    'browser',
    output,
    () => new BrowserCapture(controller, output, storageDir(context, controller)),
  );
  if (browser) {
    context.subscriptions.push(browser);
    browser.start();
  }

  // Terminal capture is what the manual command falls back to; it must exist
  // even when the automatic listener could not be installed.
  const terminalsForCommands =
    terminals ?? new TerminalCapture(controller, output);
  registerCommands(context, controller, terminalsForCommands, view, output);

  context.subscriptions.push(
    controller.onDidCapture(() => {
      statusBar.flashCaptured();
      view.refresh();
    }),
    controller.onDidChangeState(() => statusBar.render()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('omni')) {
        controller.refreshProfile();
        statusBar.render();
      }
    }),
  );

  // Opening the store here rather than on first capture means a broken store is
  // reported while the developer is looking at the extension, not later while
  // they are looking at a crash.
  controller.getStore();
  statusBar.render();
  output.info('Omni ready');
}

export function deactivate(): void {
  // Everything is registered in context.subscriptions.
}

function start<T>(name: string, output: vscode.LogOutputChannel, factory: () => T): T | undefined {
  try {
    const instance = factory();
    output.debug(`capture source "${name}" started`);
    return instance;
  } catch (err) {
    output.error(`capture source "${name}" failed to start: ${String(err)}`);
    return undefined;
  }
}

function storageDir(context: vscode.ExtensionContext, controller: OmniController): string {
  return controller.workspaceRoot
    ? `${controller.workspaceRoot}/.omni`
    : context.globalStorageUri.fsPath;
}
