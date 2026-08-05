/**
 * Commands. PHASE-1-SENSING.md §1.10.
 *
 * `Omni: Capture Last Failure` is the manual trigger "for when auto-capture
 * misses", and it is also the documented degradation path for shells without
 * shell integration (§6, risk table). It looks for input in the order that
 * needs the least explaining: the last completed terminal command, then the
 * active editor/terminal selection, then the clipboard.
 */

import * as vscode from 'vscode';
import type { Incident } from '@omni/core';
import type { OmniController } from './controller.js';
import type { TerminalCapture } from './capture/terminal.js';
import type { IncidentsView } from './ui/incidentsView.js';

export function registerCommands(
  context: vscode.ExtensionContext,
  controller: OmniController,
  terminals: TerminalCapture,
  view: IncidentsView,
  output: vscode.LogOutputChannel,
): void {
  const register = (id: string, handler: (...args: any[]) => any) => {
    context.subscriptions.push(vscode.commands.registerCommand(id, handler));
  };

  register('omni.captureLastFailure', async () => {
    const source = await gatherManualInput(terminals);
    if (!source) {
      void vscode.window.showInformationMessage(
        'Omni found nothing to capture. Select the error text, or copy it, and run this again.',
      );
      return;
    }

    const incident = await controller.capture({
      source: 'manual',
      raw: source.text,
      ...(source.command ? { command: source.command } : {}),
      ...(source.exitCode !== undefined ? { exitCode: source.exitCode } : {}),
      origin: source.origin,
      // Manual capture is an explicit instruction. The heuristics in
      // decideCapture exist to avoid guessing wrong; when the human has said
      // "this one", guessing is not required.
      force: true,
    });

    if (!incident) {
      void vscode.window.showWarningMessage(
        `Omni could not parse that as an error (${source.origin}). It was not recorded.`,
      );
      return;
    }
    view.refresh();
    await showIncidentToast(incident);
  });

  register('omni.showIncidents', () => {
    view.reveal();
  });

  register('omni.refreshIncidents', () => {
    view.refresh();
    controller.notifyStateChanged();
  });

  register('omni.openIncident', async (idOrNode: unknown) => {
    const id = typeof idOrNode === 'string' ? idOrNode : undefined;
    const store = controller.getStore();
    if (!id || !store) return;
    const incident = store.getIncident(id);
    if (!incident) return;
    await openIncidentDocument(incident);
  });

  register('omni.revealPrimaryLocation', async (node: any) => {
    const incident: Incident | undefined =
      node?.incident ?? (typeof node === 'string' ? controller.getStore()?.getIncident(node) : undefined);
    const location = incident?.primaryLocation;
    if (!location) {
      void vscode.window.showInformationMessage('That incident has no located frame.');
      return;
    }
    await revealLocation(location.file, location.line, location.column);
  });

  register('omni.clearIncidents', async () => {
    const choice = await vscode.window.showWarningMessage(
      'Delete all captured incidents for this workspace?',
      { modal: true },
      'Delete',
    );
    if (choice !== 'Delete') return;
    const removed = controller.getStore()?.deleteAllIncidents() ?? 0;
    view.refresh();
    controller.notifyStateChanged();
    void vscode.window.showInformationMessage(`Omni deleted ${removed} incident(s).`);
  });

  register('omni.showProjectProfile', async () => {
    const profile = controller.refreshProfile();
    const doc = await vscode.workspace.openTextDocument({
      language: 'json',
      content: JSON.stringify(profile, null, 2),
    });
    await vscode.window.showTextDocument(doc, { preview: true });
  });

  register('omni.exportIncidents', async () => {
    const store = controller.getStore();
    if (!store) {
      void vscode.window.showWarningMessage('Incident history is unavailable.');
      return;
    }
    const incidents = store.listIncidents({ limit: 1000 });
    const doc = await vscode.workspace.openTextDocument({
      language: 'json',
      content: JSON.stringify(incidents, null, 2),
    });
    await vscode.window.showTextDocument(doc, { preview: false });
    output.info(`exported ${incidents.length} incident(s)`);
  });
}

interface ManualInput {
  text: string;
  origin: string;
  command?: string;
  exitCode?: number;
}

async function gatherManualInput(terminals: TerminalCapture): Promise<ManualInput | undefined> {
  const last = terminals.getLastCompleted();
  if (last?.text?.trim()) {
    return {
      text: last.text,
      origin: 'last terminal command',
      ...(last.command ? { command: last.command } : {}),
      ...(last.exitCode !== undefined ? { exitCode: last.exitCode } : {}),
    };
  }

  const editor = vscode.window.activeTextEditor;
  if (editor && !editor.selection.isEmpty) {
    return { text: editor.document.getText(editor.selection), origin: 'editor selection' };
  }

  // Terminal selections are not readable directly; copying is, and the command
  // is a no-op when there is no selection.
  if (vscode.window.activeTerminal) {
    await vscode.commands.executeCommand('workbench.action.terminal.copySelection');
    const clip = await vscode.env.clipboard.readText();
    if (clip.trim()) return { text: clip, origin: 'terminal selection' };
  }

  const clipboard = await vscode.env.clipboard.readText();
  if (clipboard.trim()) return { text: clipboard, origin: 'clipboard' };

  return undefined;
}

async function showIncidentToast(incident: Incident): Promise<void> {
  const mode = vscode.workspace.getConfiguration('omni').get<string>('notifications', 'statusBarOnly');
  if (mode === 'none') return;

  const location = incident.primaryLocation;
  const label = location ? `${location.file}:${location.line}` : 'no location';
  const actions = location ? ['Go to code', 'Details'] : ['Details'];

  const choice = await vscode.window.showInformationMessage(
    `Omni captured a ${incident.kind} incident — ${firstLine(incident.message)} (${label})`,
    ...actions,
  );
  if (choice === 'Go to code' && location) {
    await revealLocation(location.file, location.line, location.column);
  } else if (choice === 'Details') {
    await openIncidentDocument(incident);
  }
}

async function revealLocation(file: string, line: number, column?: number): Promise<void> {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri;
  const uri =
    /^(?:[A-Za-z]:)?\//.test(file) || file.startsWith('\\')
      ? vscode.Uri.file(file)
      : root
        ? vscode.Uri.joinPath(root, ...file.split('/'))
        : vscode.Uri.file(file);

  try {
    const doc = await vscode.workspace.openTextDocument(uri);
    const editor = await vscode.window.showTextDocument(doc);
    const position = new vscode.Position(Math.max(0, line - 1), Math.max(0, (column ?? 1) - 1));
    editor.selection = new vscode.Selection(position, position);
    editor.revealRange(
      new vscode.Range(position, position),
      vscode.TextEditorRevealType.InCenterIfOutsideViewport,
    );
  } catch {
    void vscode.window.showWarningMessage(`Omni could not open ${file}:${line}.`);
  }
}

async function openIncidentDocument(incident: Incident): Promise<void> {
  const doc = await vscode.workspace.openTextDocument({
    language: 'markdown',
    content: renderIncident(incident),
  });
  await vscode.window.showTextDocument(doc, { preview: true });
}

/**
 * Phase 1 has no diagnosis panel — this is the evidence view, and it is
 * deliberately just the incident rendered honestly, including the fields that
 * say how much to trust it.
 */
function renderIncident(incident: Incident): string {
  const lines: string[] = [];
  lines.push(`# ${firstLine(incident.message)}`);
  lines.push('');
  lines.push(`- **kind** \`${incident.kind}\` · **language** \`${incident.language}\``);
  lines.push(`- **source** \`${incident.source}\` · **parser** \`${incident.parser}\``);
  lines.push(`- **confidence** ${incident.confidence}`);
  lines.push(`- **fingerprint** \`${incident.fingerprint}\``);
  lines.push(`- **captured** ${incident.capturedAt}`);
  if (incident.primaryLocation) {
    const l = incident.primaryLocation;
    lines.push(`- **location** \`${l.file}:${l.line}${l.column ? `:${l.column}` : ''}\``);
  }
  lines.push('');

  if (incident.context.command) {
    lines.push(`**Command** \`${incident.context.command}\``);
    if (incident.context.exitCode !== undefined) {
      lines.push(`**Exit code** ${incident.context.exitCode}`);
    }
    lines.push('');
  }

  const git = [
    incident.context.branch ? `branch \`${incident.context.branch}\`` : '',
    incident.context.gitSha ? `sha \`${incident.context.gitSha.slice(0, 8)}\`` : '',
    incident.context.gitDirty ? 'working tree **dirty**' : 'working tree clean',
  ].filter(Boolean);
  if (git.length) lines.push(`**Git** ${git.join(' · ')}`, '');

  if (incident.context.recentlyEditedFiles.length) {
    lines.push('## Recently edited');
    for (const f of incident.context.recentlyEditedFiles) lines.push(`- \`${f}\``);
    lines.push('');
  }

  if (incident.frames.length) {
    lines.push('## Frames');
    lines.push('');
    lines.push('```');
    for (const f of incident.frames) {
      const own = f.isProjectOwned ? '›' : ' ';
      const mapped = f.sourceMapAvailable === false ? '  (no source map)' : '';
      lines.push(
        `${own} ${f.file}:${f.line}${f.column ? `:${f.column}` : ''}` +
          `${f.symbol ? ` in ${f.symbol}` : ''}${mapped}`,
      );
    }
    lines.push('```');
    lines.push('');
  }

  if (incident.attachments.length) {
    lines.push('## Attachments');
    for (const a of incident.attachments) {
      lines.push(`- \`${a.kind}\` ${a.path ?? '(inline)'} — ${a.bytes} bytes`);
    }
    lines.push('');
  }

  lines.push('## Raw excerpt');
  lines.push('');
  lines.push('```');
  lines.push(incident.rawExcerpt);
  lines.push('```');

  return lines.join('\n');
}

function firstLine(s: string): string {
  const line = (s.split('\n')[0] ?? '').trim();
  return line.length > 140 ? `${line.slice(0, 139)}…` : line || '(no message)';
}
