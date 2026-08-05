/**
 * Diagnostics capture. PHASE-1-SENSING.md §1.4.
 *
 * A thin adapter: all of the actual debounce logic lives in
 * `@omni/core`'s `DiagnosticsDebouncer` so exit gate §5.6 can be tested with a
 * fake clock instead of a real editor. This file's only jobs are to translate
 * VS Code's diagnostic objects into the debouncer's vocabulary, filter out the
 * ones that are never interesting, and turn survivors into incidents.
 *
 * Diagnostics arrive already structured — severity, range, `source` ("ts",
 * "eslint"), and a code — so they bypass the text parsers entirely and hand
 * `normalizeToIncident` a `ParsedError` directly. Re-deriving a TS error code
 * from a rendered message would be strictly worse than reading it.
 */

import * as vscode from 'vscode';
import {
  DiagnosticsDebouncer,
  diagnosticKey,
  type DebouncedDiagnostic,
  type IncidentKind,
  type Language,
  type ParsedError,
} from '@omni/core';
import type { OmniController } from '../controller.js';

const TICK_MS = 250;

/** Diagnostic sources that report style, not breakage. */
const IGNORED_SOURCES = new Set(['cSpell', 'Grammarly', 'markdownlint']);

export class DiagnosticsCapture implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly debouncer: DiagnosticsDebouncer;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly controller: OmniController,
    private readonly output: vscode.LogOutputChannel,
  ) {
    const debounceMs = vscode.workspace
      .getConfiguration('omni')
      .get<number>('diagnostics.debounceMs', 800);
    this.debouncer = new DiagnosticsDebouncer({ debounceMs });

    this.disposables.push(
      vscode.languages.onDidChangeDiagnostics((e) => this.onChanged(e)),
      vscode.workspace.onDidSaveTextDocument((doc) =>
        this.debouncer.markSaved(this.rel(doc.uri), Date.now()),
      ),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.document.isDirty) this.debouncer.markDirty(this.rel(e.document.uri));
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => this.debouncer.forget(this.rel(doc.uri))),
    );

    // Files already saved on disk when the extension activates have not fired a
    // save event, and would otherwise never become eligible.
    for (const doc of vscode.workspace.textDocuments) {
      if (doc.uri.scheme === 'file' && !doc.isDirty) {
        this.debouncer.markSaved(this.rel(doc.uri), Date.now() - 10_000);
      }
    }

    this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  private enabled(): boolean {
    return vscode.workspace.getConfiguration('omni').get<boolean>('capture.diagnostics', true);
  }

  private rel(uri: vscode.Uri): string {
    return this.controller.tracker.relative(uri);
  }

  private onChanged(e: vscode.DiagnosticChangeEvent): void {
    if (!this.enabled()) return;
    const now = Date.now();

    for (const uri of e.uris) {
      if (uri.scheme !== 'file') continue;
      const rel = this.rel(uri);
      if (this.isVendor(rel)) continue;

      const errors = vscode.languages
        .getDiagnostics(uri)
        .filter((d) => d.severity === vscode.DiagnosticSeverity.Error)
        .filter((d) => !IGNORED_SOURCES.has(d.source ?? ''))
        .map<DebouncedDiagnostic>((d) => {
          const code = normalizeCode(d.code);
          const entry: DebouncedDiagnostic = {
            file: rel,
            key: diagnosticKey({
              line: d.range.start.line + 1,
              message: d.message,
              ...(d.source ? { source: d.source } : {}),
              ...(code ? { code } : {}),
            }),
            line: d.range.start.line + 1,
            column: d.range.start.character + 1,
            message: d.message,
            ...(d.source ? { source: d.source } : {}),
            ...(code ? { code } : {}),
          };
          return entry;
        });

      this.debouncer.update(rel, errors, now);
    }
  }

  /** §1.4: ignore diagnostics in node_modules, .venv, dist, build. */
  private isVendor(relPath: string): boolean {
    const segments = relPath.split('/');
    return this.controller.profile.vendorDirs.some((dir) => segments.includes(dir));
  }

  private async tick(): Promise<void> {
    if (!this.enabled()) return;
    const ready = this.debouncer.tick(Date.now());
    if (ready.length === 0) return;

    // One incident per file per tick. Fixing an import usually clears six type
    // errors at once, and six notifications for one mistake is the behaviour
    // §5.7's false-positive budget exists to prevent.
    const byFile = new Map<string, DebouncedDiagnostic[]>();
    for (const d of ready) {
      const list = byFile.get(d.file) ?? [];
      list.push(d);
      byFile.set(d.file, list);
    }

    for (const [file, diagnostics] of byFile) {
      const primary = diagnostics[0]!;
      const parsed = toParsedError(file, primary, diagnostics, this.controller);
      await this.controller.capture({
        source: 'diagnostics',
        raw: diagnostics.map((d) => `${d.file}:${d.line}:${d.column ?? 1} - ${d.message}`).join('\n'),
        origin: primary.source ?? 'diagnostics',
        parsed,
        force: true, // decideCapture is for terminal text; this is already structured
      });
    }

    this.output.debug(`diagnostics: emitted ${byFile.size} incident(s)`);
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
    this.debouncer.reset();
  }
}

function normalizeCode(code: vscode.Diagnostic['code']): string | undefined {
  if (code === undefined || code === null) return undefined;
  if (typeof code === 'string' || typeof code === 'number') return String(code);
  if (typeof code === 'object' && 'value' in code) return String(code.value);
  return undefined;
}

function toParsedError(
  file: string,
  primary: DebouncedDiagnostic,
  all: DebouncedDiagnostic[],
  controller: OmniController,
): ParsedError {
  const source = primary.source ?? '';
  const kind: IncidentKind =
    source === 'ts' || source === 'typescript' || /^TS?\d+$/.test(primary.code ?? '')
      ? 'type'
      : source === 'eslint' || source === 'ruff' || source === 'flake8'
        ? 'lint'
        : /\.py$/.test(file)
          ? 'type'
          : 'type';

  const language: Language = /\.py$/.test(file)
    ? 'python'
    : /\.[cm]?tsx?$/.test(file)
      ? 'ts'
      : /\.[cm]?jsx?$/.test(file)
        ? 'js'
        : (controller.profile.languages[0] ?? 'unknown');

  const codePrefix = primary.code ? `${primary.code}: ` : '';

  return {
    kind,
    language,
    message: `${codePrefix}${primary.message}`,
    frames: [
      {
        file,
        line: primary.line,
        ...(primary.column !== undefined ? { column: primary.column } : {}),
        isProjectOwned: true,
        raw: `${file}:${primary.line}:${primary.column ?? 1}`,
      },
    ],
    confidence: 0.95,
    parser: `diagnostics:${source || 'unknown'}`,
    details: {
      ...(primary.code ? { code: primary.code } : {}),
      ...(source ? { source } : {}),
      errorCount: all.length,
      ...(all.length > 1 ? { otherErrors: all.slice(1, 6).map((d) => d.message) } : {}),
    },
  };
}
