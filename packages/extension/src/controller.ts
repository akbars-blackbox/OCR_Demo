/**
 * The one place a captured signal becomes a stored incident.
 *
 * Every capture source funnels through `capture()`. That is what makes the
 * "exactly one Incident per seeded bug" half of exit gate §5.2 achievable: the
 * same failure genuinely does arrive twice — a failing `npm test` fires both
 * `onDidEndTerminalShellExecution` and `onDidEndTaskProcess`, and a Vite error
 * shows up in the terminal *and* over the browser bridge — so de-duplication
 * has to happen somewhere central, keyed on the thing that identifies a bug
 * rather than on the thing that reported it.
 */

import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  IncidentStore,
  detectProject,
  normalizeToIncident,
  decideCapture,
  isBenignFailure,
  type Attachment,
  type Incident,
  type IncidentSource,
  type ParsedError,
  type ProjectProfile,
} from '@omni/core';
import { WorkspaceContextTracker } from './workspaceContext.js';

export interface CaptureRequest {
  source: IncidentSource;
  raw: string;
  command?: string;
  exitCode?: number;
  origin?: string;
  attachments?: Attachment[];
  /** Sources that already have structure (diagnostics) supply it directly. */
  parsed?: ParsedError;
  /** Skip the decideCapture gate — used by the manual capture command. */
  force?: boolean;
  /** Long-running process: exiting is abnormal, output is the only signal. */
  longRunning?: boolean;
}

/**
 * Two reports of the same fingerprint inside this window are one incident.
 * Long enough to cover a task and its terminal both reporting the same failed
 * run; short enough that genuinely re-running a broken command still records a
 * second occurrence, which is what makes "this keeps happening" visible.
 */
const DEDUPE_WINDOW_MS = 10_000;

export class OmniController implements vscode.Disposable {
  readonly workspaceRoot: string | undefined;
  readonly tracker: WorkspaceContextTracker;

  private store: IncidentStore | undefined;
  private storeError: string | undefined;
  private profileCache: ProjectProfile | undefined;
  private readonly recentFingerprints = new Map<string, number>();

  private readonly onDidCaptureEmitter = new vscode.EventEmitter<Incident>();
  readonly onDidCapture = this.onDidCaptureEmitter.event;

  private readonly onDidChangeStateEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeState = this.onDidChangeStateEmitter.event;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly output: vscode.LogOutputChannel,
  ) {
    this.workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    this.tracker = new WorkspaceContextTracker(this.workspaceRoot);
  }

  // -- project profile -----------------------------------------------------

  get profile(): ProjectProfile {
    if (!this.profileCache) {
      const root = this.workspaceRoot ?? process.cwd();
      try {
        this.profileCache = detectProject(root);
        this.output.info(
          `project: languages=${this.profileCache.languages.join(',')} ` +
            `frameworks=${this.profileCache.frameworks.join(',')} ` +
            `test=${this.profileCache.testCommand ?? 'none'}`,
        );
      } catch (err) {
        this.output.warn(`project detection failed: ${String(err)}`);
        this.profileCache = {
          root,
          languages: ['unknown'],
          packageManagers: ['unknown'],
          frameworks: ['unknown'],
          inferred: { testCommand: false, devCommand: false, buildCommand: false },
          isWebProject: false,
          vendorDirs: [],
          detectedFiles: [],
        };
      }
    }
    return this.profileCache;
  }

  refreshProfile(): ProjectProfile {
    this.profileCache = undefined;
    return this.profile;
  }

  // -- store ---------------------------------------------------------------

  /**
   * Opened lazily and never allowed to break activation. A store that fails to
   * open degrades the extension to "capture works, history does not", which is
   * a much better failure than an extension that will not activate.
   */
  getStore(): IncidentStore | undefined {
    if (this.store || this.storeError) return this.store;
    try {
      const dir = this.workspaceRoot
        ? path.join(this.workspaceRoot, '.omni')
        : this.context.globalStorageUri.fsPath;
      const file = path.join(dir, 'incidents.sqlite');
      const retention = vscode.workspace
        .getConfiguration('omni')
        .get<number>('retention.rawSignalDays', 30);

      this.store = IncidentStore.open(file, { rawSignalRetentionDays: retention });
      this.output.info(
        `store: ${file} (backend=${this.store.backend}, journal=${this.store.journalMode})`,
      );
      const pruned = this.store.pruneSignals();
      if (pruned) this.output.info(`store: pruned ${pruned} expired raw signals`);
      this.ensureGitignore(dir);
    } catch (err) {
      this.storeError = String(err);
      this.output.error(`store unavailable, capture will not persist: ${this.storeError}`);
    }
    return this.store;
  }

  /**
   * PLAN-00 §7: `.omni/` is git-ignored by default. Writing this on first open
   * rather than asking, because the failure mode of *not* doing it is a
   * developer committing captured stack traces from their own machine.
   */
  private ensureGitignore(dir: string): void {
    try {
      const file = path.join(dir, '.gitignore');
      if (fs.existsSync(file)) return;
      fs.writeFileSync(
        file,
        '# Omni keeps captured incidents local by default (PLAN-00 §7).\n' +
          '# Use "Omni: Share Team Memory" to opt in to committing this directory.\n' +
          '*\n',
        'utf8',
      );
    } catch {
      /* not being able to write this is not worth interrupting anyone over */
    }
  }

  // -- capture -------------------------------------------------------------

  async capture(request: CaptureRequest): Promise<Incident | null> {
    try {
      return await this.captureInner(request);
    } catch (err) {
      // Capture failing must never surface as an error notification: the user
      // is already dealing with a broken build.
      this.output.error(`capture failed (${request.source}): ${String(err)}`);
      return null;
    }
  }

  private async captureInner(request: CaptureRequest): Promise<Incident | null> {
    if (!request.force) {
      if (isBenignFailure(request.command, request.exitCode)) {
        this.output.debug(`skip: benign command "${request.command ?? ''}"`);
        return null;
      }
      const decision = decideCapture({
        text: request.raw,
        ...(request.exitCode !== undefined ? { exitCode: request.exitCode } : {}),
        ...(request.longRunning !== undefined ? { longRunning: request.longRunning } : {}),
      });
      if (!decision.capture) {
        this.output.debug(`skip: ${decision.reason} (${request.source})`);
        return null;
      }
    }

    const context = await this.tracker.buildContext({
      ...(request.command ? { command: request.command } : {}),
      ...(request.exitCode !== undefined ? { exitCode: request.exitCode } : {}),
      ...(request.origin ? { origin: request.origin } : {}),
    });

    const result = normalizeToIncident({
      source: request.source,
      raw: request.raw,
      profile: this.profile,
      workspaceRoot: this.workspaceRoot ?? this.profile.root,
      context,
      ...(request.attachments ? { attachments: request.attachments } : {}),
      ...(request.parsed ? { parsed: request.parsed } : {}),
      readFile: (p) => {
        try {
          return fs.readFileSync(p, 'utf8');
        } catch {
          return null;
        }
      },
    });

    if (!result) {
      this.output.debug(`skip: no parser claimed the output (${request.source})`);
      return null;
    }

    const { incident, signal } = result;

    const now = Date.now();
    this.pruneDedupe(now);
    const last = this.recentFingerprints.get(incident.fingerprint);
    if (last !== undefined && now - last < DEDUPE_WINDOW_MS) {
      this.output.debug(`skip: duplicate of a capture ${now - last}ms ago (${incident.fingerprint})`);
      return null;
    }
    this.recentFingerprints.set(incident.fingerprint, now);

    const store = this.getStore();
    if (store) store.insertIncident(incident, signal);

    this.output.info(
      `captured ${incident.kind}/${incident.language} via ${incident.parser} ` +
        `at ${incident.primaryLocation?.file ?? 'unknown'}:${incident.primaryLocation?.line ?? '?'} ` +
        `[${incident.fingerprint}] ${incident.message.split('\n')[0]}`,
    );

    this.onDidCaptureEmitter.fire(incident);
    this.onDidChangeStateEmitter.fire();
    return incident;
  }

  private pruneDedupe(now: number): void {
    for (const [fp, at] of this.recentFingerprints) {
      if (now - at > DEDUPE_WINDOW_MS * 6) this.recentFingerprints.delete(fp);
    }
  }

  notifyStateChanged(): void {
    this.onDidChangeStateEmitter.fire();
  }

  dispose(): void {
    this.tracker.dispose();
    this.onDidCaptureEmitter.dispose();
    this.onDidChangeStateEmitter.dispose();
    try {
      this.store?.close();
    } catch {
      /* closing a broken handle is not worth reporting */
    }
  }
}
