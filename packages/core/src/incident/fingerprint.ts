/**
 * Stable incident signatures. PHASE-1-SENSING.md §2.
 *
 * This is the join key against memory in Phase 2 and the reason a repeat bug
 * resolves for free. Two properties are in tension and the exit gate tests both
 * directions (§5.2):
 *
 *   too fine   the same bug fingerprints differently on every run, memory
 *              never matches, and the whole product degrades to fuzzy search
 *   too coarse different bugs collide, and Phase 2 confidently serves the
 *              wrong past fix — worse than no memory at all
 *
 * The design: normalize the message down to a *template* (the volatile parts
 * are what differ between runs of one bug), then anchor it to the top
 * project-owned frame (the stable part that differs between distinct bugs).
 *
 * The version prefix is not decoration. Tuning this algorithm invalidates every
 * stored fingerprint, and a stored `fp1:` next to a freshly computed `fp2:`
 * must fail to match loudly rather than silently mismatch.
 */

import { createHash } from 'node:crypto';
import type { Frame, IncidentKind, Language } from './types.js';

export const FINGERPRINT_VERSION = 'fp1';

export interface FingerprintInput {
  kind: IncidentKind;
  language: Language;
  message: string;
  frames: Frame[];
  /** Phase 6 sources have no stack to anchor on. */
  anchorless?: boolean;
}

export interface FingerprintResult {
  fingerprint: string;
  /** The normalized template, kept for debugging and for eval output. */
  template: string;
  /** 0..1 — how much weight Phase 2 should give an exact match. */
  confidence: number;
}

/**
 * The number pass, and the tokens it must not touch.
 *
 * Some digit runs *identify* the error rather than describing one instance of
 * it: `TS2304`, `ERR_MODULE_NOT_FOUND`, `ECONNREFUSED`, an HTTP status. Erasing
 * those would merge every type error in the codebase into one fingerprint,
 * which is the "too coarse" failure mode the exit gate checks for.
 *
 * They are handled as the first alternative of a single pass rather than being
 * lifted out and substituted back. Lifting requires a sentinel, and any sentinel
 * cheap enough to write is also something a later rule can mangle — which is
 * exactly what happened to the first version of this function: the sentinel's
 * own index digits were eaten by the number rule, so nothing was ever restored.
 * One pass, no sentinel, no restoration step to get wrong.
 */
const NUMBER_PASS =
  /(\bTS\d{4,5}\b|\bERR_[A-Z0-9_]+\b|\bE[A-Z]{2,}\b|\bHTTP\/\d(?:\.\d)?|\b(?:status|code)(?: code)?\s+[1-5]\d{2}\b)|(?<![\w<.])-?\d+(?:\.\d+)?/g;

const PLACEHOLDERS = {
  path: '<path>',
  num: '<n>',
  hex: '<hex>',
  addr: '<addr>',
  uuid: '<uuid>',
  ts: '<ts>',
  url: '<url>',
  id: '<id>',
} as const;

export function normalizeMessage(message: string): string {
  let s = message ?? '';

  s = s
    // Existing redaction placeholders are already templates.
    .replace(/<REDACTED:[a-z_]+>/g, PLACEHOLDERS.id)
    // Timestamps, before the generic digit rule can eat them.
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, PLACEHOLDERS.ts)
    .replace(/\b\d{1,2}:\d{2}:\d{2}(?:\s?[AP]M)?\b/gi, PLACEHOLDERS.ts)
    // UUIDs and long hashes.
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, PLACEHOLDERS.uuid)
    .replace(/\b[0-9a-f]{16,}\b/gi, PLACEHOLDERS.hex)
    // Memory addresses / object reprs: 0x7f… and `<object at 0x…>`.
    .replace(/\b0x[0-9a-f]+\b/gi, PLACEHOLDERS.addr)
    // URLs, including the port that changes when a dev server picks a new one.
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"`)]+/gi, PLACEHOLDERS.url)
    // File paths, absolute or relative, with or without a line:col suffix.
    // The leading separator is part of the path: leaving it behind turns
    // `/Users/x/a.ts` into `/<path>`, which no longer matches the `<path>` a
    // Windows machine produces for the same file.
    .replace(
      /(?:[A-Za-z]:)?[\\/]?(?:[\w.@-]+[\\/])+[\w.@-]+\.[A-Za-z0-9]{1,5}(?::\d+(?::\d+)?)?/g,
      PLACEHOLDERS.path,
    )
    // A bare filename with a line:col is still a location.
    .replace(/\b[\w.@-]+\.[A-Za-z0-9]{1,5}:\d+(?::\d+)?/g, PLACEHOLDERS.path)
    // Quoted values: keep plain identifiers (they name the broken thing),
    // blank anything containing digits (ids, generated names, sample data).
    .replace(/(['"`])([^'"`]{1,80})\1/g, (_m, q: string, inner: string) => {
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(inner) && !/\d/.test(inner)) return `${q}${inner}${q}`;
      return `${q}${PLACEHOLDERS.id}${q}`;
    })
    // Remaining numbers, except the ones that identify the error itself.
    .replace(NUMBER_PASS, (_m, keep?: string) => keep ?? PLACEHOLDERS.num)
    // Whitespace last, so the rules above could rely on line structure.
    .replace(/\s+/g, ' ')
    .trim();

  return s;
}

/**
 * The anchor is the top project-owned frame's file and symbol — deliberately
 * *not* its line number. Line numbers shift every time an unrelated line is
 * added above the bug; including them would make a bug's fingerprint change
 * when you edit a comment, which is exactly the "too fine" failure.
 */
function frameAnchor(frames: Frame[]): string {
  const owned = frames.find((f) => f.isProjectOwned);
  const frame = owned ?? frames[0];
  if (!frame) return '';
  const symbol = frame.symbol ? `#${frame.symbol}` : '';
  return `${frame.file}${symbol}`;
}

export function computeFingerprint(input: FingerprintInput): FingerprintResult {
  const template = normalizeMessage(input.message);
  const anchor = input.anchorless ? '' : frameAnchor(input.frames);

  const payload = [input.kind, input.language, template, anchor].join('');
  const digest = createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 16);

  return {
    fingerprint: `${FINGERPRINT_VERSION}:${digest}`,
    template,
    confidence: confidenceFor(input, anchor),
  };
}

/**
 * Conversational incidents (Phase 6) have no stack frame to anchor on, so their
 * fingerprint is lower-confidence *by construction* — a hint for search rather
 * than a ground-truth join key. Encoding that here rather than at the call site
 * means Phase 2 cannot forget to check.
 */
function confidenceFor(input: FingerprintInput, anchor: string): number {
  if (input.anchorless) return 0.4;
  if (!anchor) return 0.5;
  if (!input.frames.some((f) => f.isProjectOwned)) return 0.65;
  const template = normalizeMessage(input.message);
  // A template that is nothing but placeholders discriminates nothing.
  const informative = template.replace(/<[a-z]+>/g, '').replace(/\s+/g, '');
  if (informative.length < 8) return 0.6;
  return 0.9;
}
