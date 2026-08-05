/**
 * A minimal fake of the VS Code extension host API.
 *
 * This exists so `activate()` can be executed in a plain Node process. It is
 * not a substitute for running the real extension — it cannot tell you whether
 * shell integration works — but it catches the entire class of failure that
 * matters most at this stage: the extension not activating at all. A typo in a
 * command id, a disposable registered against an API that does not exist, an
 * import that resolves in the bundler but not at runtime. Every one of those
 * shows up here in milliseconds instead of after a package-install-reload
 * cycle.
 */

import * as path from 'node:path';

type Listener = (...args: any[]) => any;

export class FakeEventEmitter<T = unknown> {
  private readonly listeners = new Set<(value: T) => void>();

  readonly event = (listener: (value: T) => void) => {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  };

  fire(value: T): void {
    for (const listener of [...this.listeners]) listener(value);
  }

  dispose(): void {
    this.listeners.clear();
  }
}

export interface StubState {
  /** Every command registered by the extension, by id. */
  commands: Map<string, Listener>;
  /** Every event the extension subscribed to, by event name. */
  subscriptions: Map<string, Listener[]>;
  outputs: Array<{ level: string; message: string }>;
  statusBarItems: any[];
  treeViews: Map<string, any>;
  shownMessages: string[];
  config: Record<string, unknown>;
  workspaceRoot: string;
  /** Fires an event the extension subscribed to. */
  emit(event: string, payload?: unknown): void;
}

export function createVscodeStub(workspaceRoot: string): { vscode: any; state: StubState } {
  const subscriptions = new Map<string, Listener[]>();
  const commands = new Map<string, Listener>();
  const outputs: Array<{ level: string; message: string }> = [];
  const statusBarItems: any[] = [];
  const treeViews = new Map<string, any>();
  const shownMessages: string[] = [];
  const config: Record<string, unknown> = {};

  const on = (name: string) => (listener: Listener) => {
    const list = subscriptions.get(name) ?? [];
    list.push(listener);
    subscriptions.set(name, list);
    return {
      dispose: () => {
        const current = subscriptions.get(name) ?? [];
        subscriptions.set(
          name,
          current.filter((l) => l !== listener),
        );
      },
    };
  };

  const record = (level: string) => (message: string) => outputs.push({ level, message });

  class Uri {
    private constructor(
      readonly scheme: string,
      readonly fsPath: string,
    ) {}
    static file(p: string): Uri {
      return new Uri('file', p);
    }
    static joinPath(base: Uri, ...parts: string[]): Uri {
      return new Uri(base.scheme, path.join(base.fsPath, ...parts));
    }
    toString(): string {
      return `${this.scheme}://${this.fsPath}`;
    }
  }

  class TreeItem {
    label: unknown;
    collapsibleState: unknown;
    description?: string;
    iconPath?: unknown;
    tooltip?: unknown;
    contextValue?: string;
    command?: unknown;
    constructor(label: unknown, collapsibleState?: unknown) {
      this.label = label;
      this.collapsibleState = collapsibleState;
    }
  }

  class Position {
    constructor(
      readonly line: number,
      readonly character: number,
    ) {}
  }
  class Range {
    constructor(
      readonly start: Position,
      readonly end: Position,
    ) {}
  }
  class Selection extends Range {}
  class MarkdownString {
    constructor(readonly value: string = '') {}
  }
  class ThemeIcon {
    constructor(readonly id: string) {}
  }
  class ThemeColor {
    constructor(readonly id: string) {}
  }
  class ShellExecution {
    constructor(
      readonly command?: any,
      readonly args?: any,
      readonly options?: any,
    ) {}
    commandLine?: string;
  }
  class ProcessExecution {
    constructor(
      readonly process: string,
      readonly args: string[] = [],
    ) {}
  }
  class TabInputText {
    constructor(readonly uri: Uri) {}
  }

  const vscode = {
    Uri,
    TreeItem,
    Position,
    Range,
    Selection,
    MarkdownString,
    ThemeIcon,
    ThemeColor,
    ShellExecution,
    ProcessExecution,
    TabInputText,
    EventEmitter: FakeEventEmitter,
    Disposable: { from: (...items: any[]) => ({ dispose: () => items.forEach((i) => i.dispose?.()) }) },

    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    TextEditorRevealType: { InCenterIfOutsideViewport: 2 },
    ViewColumn: { One: 1 },

    window: {
      createOutputChannel: (_name: string, _opts?: unknown) => ({
        info: record('info'),
        warn: record('warn'),
        error: record('error'),
        debug: record('debug'),
        trace: record('trace'),
        appendLine: record('append'),
        show: () => {},
        dispose: () => {},
      }),
      createStatusBarItem: (alignment: number, priority: number) => {
        const item = {
          alignment,
          priority,
          text: '',
          tooltip: undefined as unknown,
          command: undefined as unknown,
          backgroundColor: undefined as unknown,
          shown: false,
          show() {
            this.shown = true;
          },
          hide() {
            this.shown = false;
          },
          dispose: () => {},
        };
        statusBarItems.push(item);
        return item;
      },
      createTreeView: (id: string, options: any) => {
        const view = { id, options, visible: true, dispose: () => {} };
        treeViews.set(id, view);
        return view;
      },
      showInformationMessage: (message: string, ...rest: unknown[]) => {
        shownMessages.push(message);
        void rest;
        return Promise.resolve(undefined);
      },
      showWarningMessage: (message: string, ...rest: unknown[]) => {
        shownMessages.push(message);
        void rest;
        return Promise.resolve(undefined);
      },
      showErrorMessage: (message: string) => {
        shownMessages.push(message);
        return Promise.resolve(undefined);
      },
      showTextDocument: () => Promise.resolve({ selection: undefined, revealRange: () => {} }),
      activeTextEditor: undefined as unknown,
      activeTerminal: undefined as unknown,
      tabGroups: { all: [] as any[] },
      onDidStartTerminalShellExecution: on('onDidStartTerminalShellExecution'),
      onDidEndTerminalShellExecution: on('onDidEndTerminalShellExecution'),
      onDidOpenTerminal: on('onDidOpenTerminal'),
    },

    workspace: {
      workspaceFolders: [{ uri: Uri.file(workspaceRoot), name: 'fixture', index: 0 }],
      textDocuments: [] as any[],
      getConfiguration: (section: string) => ({
        get: (key: string, fallback?: unknown) => {
          const full = `${section}.${key}`;
          return full in config ? config[full] : fallback;
        },
      }),
      getWorkspaceFolder: () => ({ uri: Uri.file(workspaceRoot), name: 'fixture', index: 0 }),
      asRelativePath: (uri: any, _includeFolder?: boolean) =>
        path.relative(workspaceRoot, uri.fsPath ?? String(uri)).replace(/\\/g, '/'),
      openTextDocument: (options?: unknown) => Promise.resolve({ options }),
      onDidSaveTextDocument: on('onDidSaveTextDocument'),
      onDidChangeTextDocument: on('onDidChangeTextDocument'),
      onDidCloseTextDocument: on('onDidCloseTextDocument'),
      onDidChangeConfiguration: on('onDidChangeConfiguration'),
    },

    languages: {
      onDidChangeDiagnostics: on('onDidChangeDiagnostics'),
      getDiagnostics: () => [],
    },

    tasks: {
      onDidEndTaskProcess: on('onDidEndTaskProcess'),
    },

    commands: {
      registerCommand: (id: string, handler: Listener) => {
        if (commands.has(id)) throw new Error(`command registered twice: ${id}`);
        commands.set(id, handler);
        return { dispose: () => commands.delete(id) };
      },
      executeCommand: (id: string, ...args: unknown[]) => {
        const handler = commands.get(id);
        return Promise.resolve(handler ? handler(...args) : undefined);
      },
    },

    env: {
      clipboard: {
        readText: () => Promise.resolve(''),
        writeText: () => Promise.resolve(),
      },
    },
  };

  const state: StubState = {
    commands,
    subscriptions,
    outputs,
    statusBarItems,
    treeViews,
    shownMessages,
    config,
    workspaceRoot,
    emit(event: string, payload?: unknown) {
      for (const listener of subscriptions.get(event) ?? []) listener(payload);
    },
  };

  return { vscode, state };
}
