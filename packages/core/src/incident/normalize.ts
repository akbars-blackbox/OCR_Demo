/**
 * raw signal -> Incident. PHASE-1-SENSING.md §2.
 *
 * The ordering of the pipeline is the interesting part, and it is not the
 * obvious one. Redaction is specified as running "on every string before it
 * enters the store" (§1.8), which reads like it should be step one — but
 * redacting first destroys the absolute paths the parsers need, because home
 * directories are exactly the prefix that gets scrubbed. `C:/Users/jane/proj/
 * src/a.ts` would arrive at the parser as `<REDACTED:home>/proj/src/a.ts` and
 * relativization against the workspace root would fail.
 *
 * So the real invariant is "nothing unredacted reaches the store", which this
 * satisfies with:
 *
 *   strip ANSI -> parse -> resolve source maps -> relativize -> REDACT -> store
 *
 * Relativization runs before redaction and removes the home prefix from every
 * in-workspace path anyway; what survives to be redacted is genuinely outside
 * the project, and those frames are never `isProjectOwned`. Every field that
 * reaches the returned `Incident` has been through `redact()`, and
 * `assertRedacted()` below is the belt to that braces.
 */

import { randomUUID } from 'node:crypto';
import { stripAnsi } from '../ansi.js';
import { redact, redactDeep, redactText, findSecrets } from '../redact.js';
import { parseError } from './parsers/index.js';
import { computeFingerprint } from './fingerprint.js';
import { resolveFrames, type FileReader } from './sourcemap.js';
import type {
  Attachment,
  CodeLocation,
  Frame,
  Incident,
  IncidentContext,
  IncidentProvenance,
  IncidentSource,
  ParsedError,
  ProjectProfile,
  Signal,
} from './types.js';
import { RAW_EXCERPT_MAX_BYTES } from './types.js';

export interface NormalizeInput {
  source: IncidentSource;
  /** Verbatim observed text. May contain ANSI and secrets. */
  raw: string;
  profile: ProjectProfile;
  workspaceRoot: string;
  context?: Partial<IncidentContext>;
  attachments?: Attachment[];
  provenance?: IncidentProvenance;
  capturedAt?: string;
  /**
   * Supplied by capture sources that already have structure and should not be
   * re-derived from text — VS Code diagnostics carry a severity, a range and a
   * source ("ts", "eslint") that no amount of regex would recover as reliably.
   */
  parsed?: ParsedError;
  /** For source-map resolution. Omitted in tests that do not need it. */
  readFile?: FileReader;
  /** Injectable for deterministic tests. */
  idFactory?: () => string;
  now?: () => Date;
}

export interface NormalizeResult {
  incident: Incident;
  signal: Signal;
}

export function normalizeToIncident(input: NormalizeInput): NormalizeResult | null {
  const text = stripAnsi(input.raw ?? '');
  if (!text.trim()) return null;

  const ctx = { profile: input.profile, workspaceRoot: input.workspaceRoot };
  const parsed = input.parsed ?? parseError(text, ctx);
  if (!parsed) return null;

  const frames = input.readFile
    ? resolveFrames(parsed.frames, {
        workspaceRoot: input.workspaceRoot,
        readFile: input.readFile,
        vendorDirs: input.profile.vendorDirs,
      })
    : parsed.frames;

  // ---- everything below this line is redacted ----------------------------
  const redactedFrames: Frame[] = frames.map((f) => ({
    ...f,
    file: redactText(f.file),
    raw: redactText(f.raw),
    ...(f.symbol ? { symbol: redactText(f.symbol) } : {}),
  }));

  const message = redactText(parsed.message);
  const rawExcerpt = redactText(boundExcerpt(text, parsed.message));
  const details = parsed.details ? redactDeep(parsed.details) : undefined;

  const id = (input.idFactory ?? randomUUID)();
  const capturedAt = input.capturedAt ?? (input.now ?? (() => new Date()))().toISOString();

  const anchorless = input.source === 'slack' || input.source === 'meet' || input.source === 'github_pr';
  const fp = computeFingerprint({
    kind: parsed.kind,
    language: parsed.language,
    message,
    frames: redactedFrames,
    anchorless,
  });

  const context = buildContext(input.context);
  const primaryLocation = pickPrimaryLocation(redactedFrames);

  const incident: Incident = {
    id,
    fingerprint: fp.fingerprint,
    capturedAt,
    source: input.source,
    kind: parsed.kind,
    language: parsed.language,
    message,
    rawExcerpt,
    frames: redactedFrames,
    ...(primaryLocation ? { primaryLocation } : {}),
    context,
    attachments: (input.attachments ?? []).map((a) => redactDeep(a)),
    ...(input.provenance ? { provenance: redactDeep(input.provenance) } : {}),
    // Combine how sure the parser was with how sure the fingerprint is; a
    // located, source-mapped, well-parsed error should read as more trustworthy
    // than a generic-parser guess, and Phase 3 routes on this number.
    confidence: round2(parsed.confidence * 0.7 + fp.confidence * 0.3),
    parser: parsed.parser,
  };

  if (details && Object.keys(details).length) {
    (incident as Incident & { details?: unknown }).details = details;
  }

  const signal: Signal = {
    id: `${id}-signal`,
    capturedAt,
    source: input.source,
    text: rawExcerpt,
    ...(context.command ? { command: context.command } : {}),
    ...(context.exitCode !== undefined ? { exitCode: context.exitCode } : {}),
    ...(context.origin ? { origin: context.origin } : {}),
    incidentId: id,
  };

  return { incident, signal };
}

/**
 * The first project-owned frame is "the file to look at" (§1.7). Falling back
 * to the first frame at all is a judgement call: a stack entirely inside
 * node_modules still tells you *something*, and an incident with no location is
 * much harder to act on than one with a low-confidence location — which is why
 * `confidence` already dropped for exactly this case.
 */
export function pickPrimaryLocation(frames: Frame[]): CodeLocation | undefined {
  const frame = frames.find((f) => f.isProjectOwned) ?? frames[0];
  if (!frame) return undefined;
  return {
    file: frame.file,
    line: frame.line,
    ...(frame.column !== undefined ? { column: frame.column } : {}),
  };
}

function buildContext(partial: Partial<IncidentContext> | undefined): IncidentContext {
  const p = partial ?? {};
  return {
    ...(p.command ? { command: redactText(p.command) } : {}),
    ...(p.exitCode !== undefined ? { exitCode: p.exitCode } : {}),
    ...(p.gitSha ? { gitSha: p.gitSha } : {}),
    gitDirty: p.gitDirty ?? false,
    ...(p.branch ? { branch: redactText(p.branch) } : {}),
    recentlyEditedFiles: (p.recentlyEditedFiles ?? []).map(redactText),
    openEditors: (p.openEditors ?? []).map(redactText),
    ...(p.origin ? { origin: redactText(p.origin) } : {}),
  };
}

/**
 * Bound the verbatim slice to 8 KB. A dev server log can be megabytes; taking
 * the first 8 KB would capture the startup banner and none of the error.
 * Centre the window on the error itself, biased towards the text *after* it,
 * because stack frames follow the message.
 */
export function boundExcerpt(text: string, message: string, max = RAW_EXCERPT_MAX_BYTES): string {
  if (Buffer.byteLength(text, 'utf8') <= max) return text;

  const firstLine = (message.split('\n')[0] ?? '').trim().slice(0, 120);
  let anchor = firstLine ? text.indexOf(firstLine) : -1;
  if (anchor < 0) anchor = Math.max(0, text.length - max);

  const before = Math.floor(max * 0.25);
  const start = Math.max(0, anchor - before);
  const slice = text.slice(start, start + max);

  const prefix = start > 0 ? '…\n' : '';
  const suffix = start + max < text.length ? '\n…' : '';
  // Trim to the byte budget after adding the ellipsis markers.
  return truncateToBytes(`${prefix}${slice}${suffix}`, max);
}

function truncateToBytes(s: string, max: number): string {
  if (Buffer.byteLength(s, 'utf8') <= max) return s;
  let out = s;
  while (Buffer.byteLength(out, 'utf8') > max) {
    out = out.slice(0, Math.floor(out.length * 0.95) || 0);
    if (!out) break;
  }
  return out;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Development-time assertion used by the store and by the exit-gate scan: no
 * value anywhere in this object still looks like a secret.
 */
export function assertRedacted(value: unknown, where: string): void {
  const json = JSON.stringify(value ?? null);
  const hits = findSecrets(json);
  if (hits.length) {
    const kinds = [...new Set(hits.map((h) => h.kind))].join(', ');
    throw new Error(`Refusing to persist unredacted ${kinds} in ${where}`);
  }
}

export { redact };
