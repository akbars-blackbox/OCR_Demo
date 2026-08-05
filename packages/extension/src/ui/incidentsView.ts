/**
 * The incident tree. PHASE-1-SENSING.md §1.10 — "a tree view listing recent
 * incidents with fingerprint grouping. This becomes the entry point for Phase
 * 3's 'Diagnose' action."
 *
 * Grouping by fingerprint at the top level, rather than a flat reverse-
 * chronological list, is the whole point: "this has now happened four times"
 * is the single most useful thing the sensing layer can tell a developer
 * without an API key configured, and it is exactly the grouping Phase 2 will
 * join memory against. A group with one member collapses to a single row, so
 * the common case does not pay for the structure.
 */

import * as vscode from 'vscode';
import type { Incident } from '@omni/core';
import type { OmniController } from '../controller.js';

type Node = GroupNode | IncidentNode | EmptyNode;

interface GroupNode {
  type: 'group';
  fingerprint: string;
  count: number;
  latestAt: string;
  message: string;
  kind: string;
  primaryFile?: string;
}

interface IncidentNode {
  type: 'incident';
  incident: Incident;
}

interface EmptyNode {
  type: 'empty';
  message: string;
}

export class IncidentsView implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly view: vscode.TreeView<Node>;

  constructor(private readonly controller: OmniController) {
    this.view = vscode.window.createTreeView('omni.incidents', {
      treeDataProvider: this,
      showCollapseAll: true,
    });
  }

  refresh(): void {
    this.emitter.fire(undefined);
  }

  reveal(): void {
    // `reveal` needs an element; focusing the container is what the user means
    // by "show me the incidents".
    void vscode.commands.executeCommand('omni.incidents.focus');
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.type === 'empty') {
      const item = new vscode.TreeItem(node.message, vscode.TreeItemCollapsibleState.None);
      item.contextValue = 'omniEmpty';
      return item;
    }

    if (node.type === 'group') {
      const label = firstLine(node.message);
      const item = new vscode.TreeItem(
        label,
        node.count > 1
          ? vscode.TreeItemCollapsibleState.Collapsed
          : vscode.TreeItemCollapsibleState.None,
      );
      item.description = [
        node.count > 1 ? `×${node.count}` : '',
        node.primaryFile ?? '',
        relativeTime(node.latestAt),
      ]
        .filter(Boolean)
        .join('  ');
      item.iconPath = iconForKind(node.kind);
      item.tooltip = new vscode.MarkdownString(
        `**${node.kind}** — ${escapeMd(node.message)}\n\n` +
          `\`${node.fingerprint}\`\n\n` +
          `Seen ${node.count} time${node.count === 1 ? '' : 's'}, latest ${node.latestAt}`,
      );
      item.contextValue = 'omniGroup';

      // A single-occurrence group is really just the incident; make clicking it
      // do what clicking the incident would.
      if (node.count === 1) {
        const only = this.incidentsFor(node.fingerprint)[0];
        if (only) {
          item.contextValue = 'omniIncident';
          item.command = {
            command: 'omni.openIncident',
            title: 'Open Incident',
            arguments: [only.id],
          };
        }
      }
      return item;
    }

    const incident = node.incident;
    const item = new vscode.TreeItem(
      new Date(incident.capturedAt).toLocaleTimeString(),
      vscode.TreeItemCollapsibleState.None,
    );
    item.description = [
      incident.source,
      incident.primaryLocation
        ? `${incident.primaryLocation.file}:${incident.primaryLocation.line}`
        : 'no location',
    ].join('  ');
    item.iconPath = new vscode.ThemeIcon('circle-small-filled');
    item.contextValue = 'omniIncident';
    item.tooltip = new vscode.MarkdownString(
      `${escapeMd(incident.message)}\n\n` +
        `parser: \`${incident.parser}\` · confidence: ${incident.confidence}`,
    );
    item.command = {
      command: 'omni.openIncident',
      title: 'Open Incident',
      arguments: [incident.id],
    };
    return item;
  }

  getChildren(node?: Node): Node[] {
    const store = this.controller.getStore();
    if (!store) {
      return node
        ? []
        : [{ type: 'empty', message: 'Incident history unavailable — see the Omni output channel.' }];
    }

    if (!node) {
      let groups: GroupNode[] = [];
      try {
        groups = store.listFingerprintGroups({ limit: 100 }).map((g) => ({
          type: 'group' as const,
          fingerprint: g.fingerprint,
          count: g.count,
          latestAt: g.latestAt,
          message: g.message,
          kind: g.kind,
          ...(g.primaryFile ? { primaryFile: g.primaryFile } : {}),
        }));
      } catch {
        return [{ type: 'empty', message: 'Could not read incidents.' }];
      }
      if (groups.length === 0) {
        return [{ type: 'empty', message: 'No incidents captured yet.' }];
      }
      return groups;
    }

    if (node.type === 'group' && node.count > 1) {
      return this.incidentsFor(node.fingerprint).map((incident) => ({
        type: 'incident' as const,
        incident,
      }));
    }
    return [];
  }

  private incidentsFor(fingerprint: string): Incident[] {
    const store = this.controller.getStore();
    if (!store) return [];
    try {
      return store.listIncidents({ fingerprint, limit: 50 });
    } catch {
      return [];
    }
  }

  dispose(): void {
    this.view.dispose();
    this.emitter.dispose();
  }
}

function iconForKind(kind: string): vscode.ThemeIcon {
  switch (kind) {
    case 'build':
      return new vscode.ThemeIcon('tools');
    case 'test':
      return new vscode.ThemeIcon('beaker');
    case 'type':
      return new vscode.ThemeIcon('symbol-type-parameter');
    case 'lint':
      return new vscode.ThemeIcon('checklist');
    case 'network':
      return new vscode.ThemeIcon('cloud');
    case 'runtime':
      return new vscode.ThemeIcon('flame');
    default:
      return new vscode.ThemeIcon('question');
  }
}

function firstLine(s: string): string {
  const line = (s.split('\n')[0] ?? '').trim();
  return line.length > 120 ? `${line.slice(0, 119)}…` : line || '(no message)';
}

function relativeTime(iso: string): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return '';
  const seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function escapeMd(s: string): string {
  return s.replace(/[\\`*_{}[\]()#+\-.!]/g, (m) => `\\${m}`);
}
