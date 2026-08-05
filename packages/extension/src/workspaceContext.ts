/**
 * The cheap, high-signal context attached to every incident.
 *
 * PHASE-1-SENSING.md §2 calls `context.recentlyEditedFiles` "the single highest-
 * signal cheap feature — most bugs are in code touched in the last 10 minutes".
 * It is tracked from `onDidSaveTextDocument`, most-recent-first, deduped, and
 * capped by a setting.
 *
 * Git state is read through `git` itself rather than the built-in Git
 * extension's API: this runs on every capture, must never block or throw, and
 * `git rev-parse` with a 1.5 s ceiling is more predictable than waiting for
 * another extension to activate and expose a repository object.
 */

import * as vscode from 'vscode';
import { execFile } from 'node:child_process';
import type { IncidentContext } from '@omni/core';

interface GitInfo {
  sha?: string;
  branch?: string;
  dirty: boolean;
}

const GIT_CACHE_MS = 5_000;

export class WorkspaceContextTracker implements vscode.Disposable {
  private readonly recentFiles: string[] = [];
  private readonly disposables: vscode.Disposable[] = [];
  private gitCache: { at: number; info: GitInfo } | undefined;

  constructor(private readonly root: string | undefined) {
    this.disposables.push(
      vscode.workspace.onDidSaveTextDocument((doc) => this.recordSave(doc)),
    );
  }

  private recordSave(doc: vscode.TextDocument): void {
    if (doc.uri.scheme !== 'file') return;
    const rel = this.relative(doc.uri);
    // Most-recent-first with no duplicates: re-saving a file promotes it rather
    // than filling the list with one filename.
    const existing = this.recentFiles.indexOf(rel);
    if (existing >= 0) this.recentFiles.splice(existing, 1);
    this.recentFiles.unshift(rel);
    const max = this.maxRecent();
    if (this.recentFiles.length > max) this.recentFiles.length = max;
    // Any save invalidates the cached dirty flag.
    this.gitCache = undefined;
  }

  private maxRecent(): number {
    return vscode.workspace.getConfiguration('omni').get<number>('recentlyEditedFiles.max', 10);
  }

  relative(uri: vscode.Uri): string {
    if (!this.root) return uri.fsPath.replace(/\\/g, '/');
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (folder) return vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/');
    return uri.fsPath.replace(/\\/g, '/');
  }

  getRecentlyEditedFiles(): string[] {
    return [...this.recentFiles];
  }

  getOpenEditors(): string[] {
    return vscode.window.tabGroups.all
      .flatMap((group) => group.tabs)
      .map((tab) => tab.input)
      .filter((input): input is vscode.TabInputText => input instanceof vscode.TabInputText)
      .filter((input) => input.uri.scheme === 'file')
      .map((input) => this.relative(input.uri))
      .filter((v, i, arr) => arr.indexOf(v) === i)
      .slice(0, 20);
  }

  /** Never throws, never blocks longer than the timeout, always returns. */
  async getGitInfo(): Promise<GitInfo> {
    if (!this.root) return { dirty: false };
    const now = Date.now();
    if (this.gitCache && now - this.gitCache.at < GIT_CACHE_MS) return this.gitCache.info;

    const [sha, branch, status] = await Promise.all([
      this.git(['rev-parse', 'HEAD']),
      this.git(['rev-parse', '--abbrev-ref', 'HEAD']),
      this.git(['status', '--porcelain', '--untracked-files=no']),
    ]);

    const info: GitInfo = {
      ...(sha ? { sha: sha.trim() } : {}),
      ...(branch && branch.trim() !== 'HEAD' ? { branch: branch.trim() } : {}),
      dirty: Boolean(status && status.trim().length > 0),
    };
    this.gitCache = { at: now, info };
    return info;
  }

  private git(args: string[]): Promise<string | null> {
    return new Promise((resolve) => {
      try {
        execFile(
          'git',
          args,
          { cwd: this.root, timeout: 1500, windowsHide: true, maxBuffer: 1024 * 1024 },
          (err, stdout) => resolve(err ? null : stdout),
        );
      } catch {
        resolve(null);
      }
    });
  }

  async buildContext(extra: Partial<IncidentContext> = {}): Promise<Partial<IncidentContext>> {
    const git = await this.getGitInfo();
    return {
      ...extra,
      ...(git.sha ? { gitSha: git.sha } : {}),
      ...(git.branch ? { branch: git.branch } : {}),
      gitDirty: git.dirty,
      recentlyEditedFiles: this.getRecentlyEditedFiles(),
      openEditors: this.getOpenEditors(),
    };
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
  }
}
