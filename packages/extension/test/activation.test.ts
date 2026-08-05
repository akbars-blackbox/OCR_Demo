/**
 * Activation smoke test — exit gate §5.1's automatable half.
 *
 * This loads `dist/extension.js`, the *shipped bundle*, not the TypeScript
 * source. That distinction is the whole point: the bundle is what goes in the
 * .vsix, and the failures this catches (an external that did not resolve, a
 * command contributed in package.json but never registered, a disposable
 * registered against an API shape that changed) are exactly the ones that only
 * appear after bundling.
 *
 * Run `npm run build` first; the test says so rather than silently skipping,
 * because a smoke test that quietly does nothing is worse than none.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Module from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createVscodeStub, type StubState } from './vscodeStub.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUNDLE = path.resolve(HERE, '..', 'dist', 'extension.js');
const MANIFEST = path.resolve(HERE, '..', 'package.json');
const FIXTURE = path.resolve(HERE, '..', '..', '..', 'fixtures', 'vite-react-broken');

let workspaceRoot: string;
let stub: ReturnType<typeof createVscodeStub>;
let state: StubState;
let extension: { activate: (ctx: any) => void; deactivate: () => void };
let context: any;

/**
 * The bundle does `require('vscode')`, which does not exist outside the
 * extension host. Intercepting at the loader is the only way to satisfy it
 * without rewriting the bundle.
 */
const originalLoad = (Module as any)._load;

beforeAll(() => {
  expect(
    fs.existsSync(BUNDLE),
    `${BUNDLE} not found — run "npm run build" before the extension tests`,
  ).toBe(true);
});

beforeEach(() => {
  workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-activate-'));
  // Give it a real manifest so project detection has something to find.
  fs.writeFileSync(
    path.join(workspaceRoot, 'package.json'),
    JSON.stringify({ name: 'ws', scripts: { test: 'vitest run' } }),
  );

  stub = createVscodeStub(workspaceRoot);
  state = stub.state;

  (Module as any)._load = function patched(request: string, parent: unknown, isMain: boolean) {
    if (request === 'vscode') return stub.vscode;
    return originalLoad.call(this, request, parent, isMain);
  };

  const require = createRequire(import.meta.url);
  delete require.cache[require.resolve(BUNDLE)];
  extension = require(BUNDLE);

  context = {
    subscriptions: [] as any[],
    globalStorageUri: { fsPath: path.join(workspaceRoot, '.global') },
    extensionPath: path.resolve(HERE, '..'),
    workspaceState: new Map(),
  };
});

afterEach(() => {
  try {
    extension.deactivate();
  } catch {
    /* deactivate is a no-op; subscriptions carry the teardown */
  }
  for (const d of context.subscriptions) {
    try {
      d.dispose?.();
    } catch {
      /* one leaky disposable must not hide the others */
    }
  }
  (Module as any)._load = originalLoad;
  fs.rmSync(workspaceRoot, { recursive: true, force: true });
});

describe('activate()', () => {
  it('activates without throwing', () => {
    expect(() => extension.activate(context)).not.toThrow();
  });

  it('registers every command the manifest contributes', () => {
    extension.activate(context);

    const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
    const contributed: string[] = manifest.contributes.commands.map((c: any) => c.command);

    const missing = contributed.filter((id) => !state.commands.has(id));
    expect(
      missing,
      'commands contributed in package.json but never registered — these appear in the ' +
        'palette and fail when invoked',
    ).toEqual([]);
  });

  it('contributes every command it registers', () => {
    extension.activate(context);
    const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
    const contributed = new Set<string>(
      manifest.contributes.commands.map((c: any) => c.command),
    );
    const unlisted = [...state.commands.keys()].filter((id) => !contributed.has(id));
    // The inverse: a registered command with no manifest entry is invisible.
    expect(unlisted, 'registered but not contributed').toEqual([]);
  });

  it('installs the status bar item and the tree view', () => {
    extension.activate(context);
    expect(state.statusBarItems).toHaveLength(1);
    expect(state.statusBarItems[0].shown).toBe(true);
    expect(state.treeViews.has('omni.incidents')).toBe(true);
  });

  it('subscribes to every capture source', () => {
    extension.activate(context);
    for (const event of [
      'onDidStartTerminalShellExecution',
      'onDidEndTerminalShellExecution',
      'onDidChangeDiagnostics',
      'onDidEndTaskProcess',
      'onDidSaveTextDocument',
    ]) {
      expect(
        (state.subscriptions.get(event) ?? []).length,
        `nothing subscribed to ${event}`,
      ).toBeGreaterThan(0);
    }
  });

  it('opens a store in the workspace and git-ignores it', () => {
    extension.activate(context);
    const omni = path.join(workspaceRoot, '.omni');
    expect(fs.existsSync(path.join(omni, 'incidents.sqlite'))).toBe(true);
    // PLAN-00 §7: committed-by-default would leak captured traces on day one.
    expect(fs.readFileSync(path.join(omni, '.gitignore'), 'utf8')).toContain('*');
  });

  it('logs that it is sensing-only', () => {
    extension.activate(context);
    const log = state.outputs.map((o) => o.message).join('\n');
    expect(log).toMatch(/no API calls/i);
    expect(log).toMatch(/Omni ready/);
  });

  it('registers everything on context.subscriptions so nothing leaks', () => {
    extension.activate(context);
    expect(context.subscriptions.length).toBeGreaterThan(8);
    for (const d of context.subscriptions) {
      expect(typeof d.dispose).toBe('function');
    }
  });
});

describe('end-to-end capture through the activated extension', () => {
  it('turns a failed terminal command into a stored incident', async () => {
    extension.activate(context);

    const raw = fs.readFileSync(
      path.join(FIXTURE, 'recorded', 'react-01-null-deref-async-data.txt'),
      'utf8',
    );

    // Drive the real listener the way VS Code would: a shell execution starts,
    // streams output, and ends non-zero.
    const execution = {
      commandLine: { value: 'npx vitest run' },
      read: async function* () {
        yield raw;
      },
    };
    state.emit('onDidStartTerminalShellExecution', { execution });
    await new Promise((resolve) => setTimeout(resolve, 20));
    state.emit('onDidEndTerminalShellExecution', {
      execution,
      exitCode: 1,
      terminal: { name: 'bash' },
    });
    await new Promise((resolve) => setTimeout(resolve, 300));

    const log = state.outputs.map((o) => o.message).join('\n');
    expect(log, `capture did not log an incident. Log:\n${log}`).toMatch(/captured runtime\/ts/);
    expect(log).toMatch(/UserCard\.tsx/);
  });

  it('ignores a successful command', async () => {
    extension.activate(context);
    const before = state.outputs.length;

    const execution = {
      commandLine: { value: 'npm run build' },
      read: async function* () {
        yield 'vite v6.0.5 building for production...\n✓ built in 412ms\n';
      },
    };
    state.emit('onDidStartTerminalShellExecution', { execution });
    await new Promise((resolve) => setTimeout(resolve, 20));
    state.emit('onDidEndTerminalShellExecution', {
      execution,
      exitCode: 0,
      terminal: { name: 'bash' },
    });
    await new Promise((resolve) => setTimeout(resolve, 200));

    const added = state.outputs.slice(before).map((o) => o.message).join('\n');
    expect(added).not.toMatch(/^captured/m);
  });

  it('ignores a cancelled dev server', async () => {
    extension.activate(context);
    const before = state.outputs.length;

    const execution = {
      commandLine: { value: 'npm run dev' },
      read: async function* () {
        yield 'ready in 300 ms\n';
      },
    };
    state.emit('onDidStartTerminalShellExecution', { execution });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // 130 is Ctrl-C, the most common non-zero exit a developer produces.
    state.emit('onDidEndTerminalShellExecution', {
      execution,
      exitCode: 130,
      terminal: { name: 'bash' },
    });
    await new Promise((resolve) => setTimeout(resolve, 200));

    const added = state.outputs.slice(before).map((o) => o.message).join('\n');
    expect(added).not.toMatch(/^captured/m);
  });

  it('does not record the same failure twice when two sources report it', async () => {
    extension.activate(context);

    const raw = fs.readFileSync(
      path.join(FIXTURE, 'recorded', 'react-04-off-by-one-slice.txt'),
      'utf8',
    );

    for (let i = 0; i < 2; i++) {
      const execution = {
        commandLine: { value: 'npx vitest run' },
        read: async function* () {
          yield raw;
        },
      };
      state.emit('onDidStartTerminalShellExecution', { execution });
      await new Promise((resolve) => setTimeout(resolve, 20));
      state.emit('onDidEndTerminalShellExecution', {
        execution,
        exitCode: 1,
        terminal: { name: 'bash' },
      });
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    const captures = state.outputs.filter((o) => o.message.startsWith('captured'));
    expect(captures, 'the de-duplication window did not hold').toHaveLength(1);
  });
});
