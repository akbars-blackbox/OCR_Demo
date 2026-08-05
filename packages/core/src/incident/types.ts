/**
 * The spine of the whole system. Every later phase consumes `Incident`;
 * nothing downstream may reach past it to a raw signal.
 *
 * PHASE-1-SENSING.md §2.
 */

export type IncidentSource =
  | 'terminal'
  | 'diagnostics'
  | 'task'
  | 'browser'
  | 'manual'
  // Phase 6 — declared now so the store schema does not need a migration later.
  | 'slack'
  | 'meet'
  | 'github_pr';

export type IncidentKind =
  | 'runtime'
  | 'build'
  | 'test'
  | 'type'
  | 'lint'
  | 'network'
  | 'unknown';

export type Language = 'ts' | 'js' | 'python' | 'unknown';

export interface Frame {
  /** Workspace-relative when the file is inside the project, else absolute-ish. */
  file: string;
  line: number;
  column?: number;
  /** Function / method name as the runtime reported it, when it gave one. */
  symbol?: string;
  /**
   * False for node_modules, .venv, site-packages, stdlib, bundled vendor chunks.
   * The first project-owned frame becomes `primaryLocation`.
   */
  isProjectOwned: boolean;
  /**
   * False when the frame points at bundled output and no source map resolved it
   * back to source. Phase 3 lowers its confidence accordingly.
   */
  sourceMapAvailable?: boolean;
  raw: string;
}

export interface CodeLocation {
  file: string;
  line: number;
  column?: number;
}

export type AttachmentKind =
  | 'screenshot'
  | 'console_dump'
  | 'har_slice'
  | 'stdout'
  | 'stderr'
  | 'diff';

export interface Attachment {
  id: string;
  kind: AttachmentKind;
  /** MIME type, e.g. image/png, text/plain, application/json. */
  contentType: string;
  /** Path on disk relative to `.omni/`, for blobs kept outside the DB. */
  path?: string;
  /** Small payloads live inline. Already redacted. */
  inline?: string;
  bytes: number;
  meta?: Record<string, unknown>;
}

export interface IncidentContext {
  /** What was running. Redacted. */
  command?: string;
  exitCode?: number;
  gitSha?: string;
  gitDirty: boolean;
  branch?: string;
  /** Last N files saved, most-recent first. Workspace-relative. */
  recentlyEditedFiles: string[];
  openEditors: string[];
  /** Free-form host detail: terminal name, task name, page URL. */
  origin?: string;
}

export interface IncidentProvenance {
  /** Slack channel id, PR url, or meeting id. */
  channel: string;
  /** Slack ts / PR comment id / transcript segment id — the dedupe key. */
  externalId: string;
  reporter: string;
}

export interface Incident {
  id: string;
  /** Stable hash. Identical bugs collide on purpose — this is the memory join key. */
  fingerprint: string;
  capturedAt: string;
  source: IncidentSource;

  kind: IncidentKind;
  language: Language;

  /** Normalized, secrets already redacted. */
  message: string;
  /** Bounded (<= RAW_EXCERPT_MAX_BYTES) verbatim slice, redacted, for evidence. */
  rawExcerpt: string;

  frames: Frame[];
  primaryLocation?: CodeLocation;

  context: IncidentContext;
  attachments: Attachment[];

  /** Set only for slack / meet / github_pr sources — Phase 6. */
  provenance?: IncidentProvenance;

  /**
   * How much to trust `primaryLocation` and `kind`. Not part of the plan's
   * schema sketch, but Phase 3 needs it and computing it here is free:
   * a generic-parser hit with no frames is not the same evidence as a
   * source-mapped V8 stack.
   */
  confidence: number;
  /** Which parser produced `frames` / `kind`. Diagnostic, and useful in evals. */
  parser: string;
}

/** A raw observation, before parsing. Kept 30 days; incidents are kept forever. */
export interface Signal {
  id: string;
  capturedAt: string;
  source: IncidentSource;
  /** Verbatim text as observed. Redacted before it reaches the store. */
  text: string;
  command?: string;
  exitCode?: number;
  origin?: string;
  /** Set once the signal has been normalized into an incident. */
  incidentId?: string;
}

export const RAW_EXCERPT_MAX_BYTES = 8 * 1024;

// ---------------------------------------------------------------------------
// Parser contract
// ---------------------------------------------------------------------------

export interface ParsedError {
  kind: IncidentKind;
  language: Language;
  /** The single-line summary. Not yet normalized for fingerprinting. */
  message: string;
  frames: Frame[];
  /**
   * 0..1. How sure the parser is that it actually understood this text, as
   * opposed to pattern-matching something that merely looked like its format.
   */
  confidence: number;
  parser: string;
  /** Parser-specific extras: assertion diffs, error codes, HTTP status. */
  details?: Record<string, unknown>;
}

export interface ParserContext {
  profile: ProjectProfile;
  /** Absolute workspace root, for making frame paths relative. */
  workspaceRoot: string;
}

export type Parser = (raw: string, ctx: ParserContext) => ParsedError | null;

// ---------------------------------------------------------------------------
// Project profile
// ---------------------------------------------------------------------------

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun' | 'pip' | 'poetry' | 'uv' | 'unknown';

export type FrameworkHint =
  | 'next'
  | 'vite'
  | 'react'
  | 'vue'
  | 'svelte'
  | 'express'
  | 'flask'
  | 'fastapi'
  | 'django'
  | 'unknown';

export interface ProjectProfile {
  root: string;
  languages: Language[];
  packageManagers: PackageManager[];
  frameworks: FrameworkHint[];
  /** Read from declared scripts wherever possible, never guessed silently. */
  testCommand?: string;
  devCommand?: string;
  buildCommand?: string;
  /** True when a command had to be inferred — the UI asks once and persists. */
  inferred: { testCommand: boolean; devCommand: boolean; buildCommand: boolean };
  isWebProject: boolean;
  /** Directories whose contents are never project-owned. */
  vendorDirs: string[];
  detectedFiles: string[];
}

export const DEFAULT_VENDOR_DIRS = [
  'node_modules',
  '.venv',
  'venv',
  'env',
  'site-packages',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  'coverage',
  '__pycache__',
  '.tox',
  'vendor',
];
