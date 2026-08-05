/**
 * Redaction at the boundary — PHASE-1-SENSING.md §1.8.
 *
 * Every string runs through `redact()` before it enters the store, which means
 * no later phase can accidentally persist or transmit a secret. Retrofitting
 * this in Phase 5 would mean auditing every write path; doing it here means
 * there is exactly one.
 *
 * Replacements are *typed* placeholders (`<REDACTED:api_key>`) rather than
 * blanking, so the model downstream still knows a key was there — "the request
 * failed with <REDACTED:api_key>" is a materially different diagnosis from
 * "the request failed with no auth header at all".
 */

export type SecretKind =
  | 'api_key'
  | 'aws_key'
  | 'github_token'
  | 'slack_token'
  | 'google_api_key'
  | 'stripe_key'
  | 'npm_token'
  | 'jwt'
  | 'private_key'
  | 'connection_string'
  | 'auth_header'
  | 'env_value'
  | 'email'
  | 'home_path';

export interface RedactionHit {
  kind: SecretKind;
  /** Character length of what was removed. Never the value itself. */
  length: number;
}

export interface RedactionResult {
  text: string;
  hits: RedactionHit[];
}

interface Rule {
  kind: SecretKind;
  pattern: RegExp;
  /**
   * Which capture group holds the secret. When undefined the whole match is
   * replaced; when set, only that group is, so surrounding structure survives
   * (`Authorization: <REDACTED:auth_header>` still reads as a header).
   */
  group?: number;
}

const PLACEHOLDER = (kind: SecretKind) => `<REDACTED:${kind}>`;

/**
 * Order is load-bearing. Structured, high-confidence shapes run first so that
 * a connection string is redacted as a connection string rather than being
 * partially eaten by the email rule on its `user:pass@host` half.
 */
const RULES: Rule[] = [
  // -- PEM blocks. Multi-line, must go first or the base64 body gets chewed up.
  {
    kind: 'private_key',
    pattern:
      /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY(?: BLOCK)?-----/g,
  },

  // -- Credentials embedded in a URL: postgres://user:pw@host/db
  {
    kind: 'connection_string',
    pattern: /\b([a-z][a-z0-9+.-]{2,}):\/\/[^\s/:@]+:([^\s/@]+)@/gi,
    group: 2,
  },

  // -- Authorization headers, both header-case and JSON-ish spellings.
  {
    kind: 'auth_header',
    pattern:
      /((?:authorization|proxy-authorization)["']?\s*[:=]\s*["']?)(?:bearer|basic|token|digest)?\s*([^\s"',}]+)/gi,
    group: 2,
  },

  // -- Vendor key shapes. Specific prefixes, so effectively zero false positives.
  { kind: 'api_key', pattern: /\bsk-ant-[a-zA-Z0-9_-]{16,}/g },
  { kind: 'api_key', pattern: /\bsk-(?:proj-|svcacct-|None-|admin-)?[a-zA-Z0-9_-]{16,}/g },
  { kind: 'stripe_key', pattern: /\b[rsp]k_(?:live|test)_[a-zA-Z0-9]{10,}/g },
  { kind: 'github_token', pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}/g },
  { kind: 'github_token', pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/g },
  { kind: 'npm_token', pattern: /\bnpm_[A-Za-z0-9]{30,}/g },
  { kind: 'slack_token', pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { kind: 'google_api_key', pattern: /\bAIza[0-9A-Za-z_-]{35}/g },
  { kind: 'aws_key', pattern: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g },
  // AWS secret keys have no prefix, so they are only recoverable from context.
  {
    kind: 'aws_key',
    pattern:
      /(aws_?secret_?access_?key["']?\s*[:=]\s*["']?)([A-Za-z0-9/+=]{40})/gi,
    group: 2,
  },

  // -- JWT: three base64url segments, the first decoding to '{"'.
  {
    kind: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  },

  // -- .env-shaped assignments where the *name* claims to be a secret.
  //    Gated on the key name so `exitCode=1` and `line=42` survive intact.
  {
    kind: 'env_value',
    pattern:
      /((?:^|[\s,{;])(?:[A-Za-z0-9_.-]*(?:SECRET|TOKEN|PASSWORD|PASSWD|PWD|APIKEY|API_KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL|CLIENT_SECRET|AUTH)[A-Za-z0-9_.-]*)["']?\s*[:=]\s*["']?)([^\s"',;}]{4,})/gi,
    group: 2,
  },

  { kind: 'email', pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
];

/**
 * Home directories are handled separately from RULES because only the
 * user-identifying *prefix* is removed. Blanking the whole path would destroy
 * the stack traces that are the entire point of capturing the incident.
 *
 *   C:\Users\jane\proj\src\a.ts  ->  <REDACTED:home>\proj\src\a.ts
 */
const HOME_PATTERNS: RegExp[] = [
  /(?:[A-Za-z]:)?[\\/]Users[\\/][^\\/\s:*?"<>|]+/g,
  /[\\/]home[\\/][^\\/\s:*?"<>|]+/g,
  /(?:[A-Za-z]:)?[\\/]Documents and Settings[\\/][^\\/\s:*?"<>|]+/g,
];

/** Path segments that are directories, not usernames — don't treat as home. */
const NOT_A_USERNAME = new Set(['Public', 'Default', 'All Users', 'Shared']);

export function redact(input: string | undefined | null): RedactionResult {
  if (!input) return { text: input ?? '', hits: [] };

  const hits: RedactionHit[] = [];
  let text = input;

  for (const rule of RULES) {
    text = text.replace(rule.pattern, (match, ...groups) => {
      const idx = rule.group;
      if (idx === undefined) {
        hits.push({ kind: rule.kind, length: match.length });
        return PLACEHOLDER(rule.kind);
      }
      const secret = groups[idx - 1] as string | undefined;
      if (!secret) return match;
      // Never redact something we already redacted.
      if (secret.startsWith('<REDACTED:')) return match;
      hits.push({ kind: rule.kind, length: secret.length });
      return match.replace(secret, PLACEHOLDER(rule.kind));
    });
  }

  for (const pattern of HOME_PATTERNS) {
    text = text.replace(pattern, (match) => {
      const user = match.split(/[\\/]/).pop() ?? '';
      if (!user || NOT_A_USERNAME.has(user)) return match;
      hits.push({ kind: 'home_path', length: match.length });
      return PLACEHOLDER('home_path');
    });
  }

  return { text, hits };
}

/** Convenience for the common case where only the scrubbed string is wanted. */
export function redactText(input: string | undefined | null): string {
  return redact(input).text;
}

/**
 * Deep-redacts every string in a structure. Used on anything heading for the
 * store that isn't already a single known field — attachment metadata, parser
 * `details`, browser console payloads.
 */
export function redactDeep<T>(value: T): T {
  if (typeof value === 'string') return redactText(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactDeep(v);
    }
    return out as unknown as T;
  }
  return value;
}

/**
 * Test/CI helper: does this text still contain anything that looks like a
 * secret? Used by the exit-gate scan over the SQLite file (§5.4). Deliberately
 * re-derived from RULES rather than duplicating the patterns, so a rule added
 * to redaction is automatically a rule the leak scanner enforces.
 */
export function findSecrets(text: string): RedactionHit[] {
  const { hits } = redact(text);
  return hits.filter((h) => h.kind !== 'home_path' && h.kind !== 'email');
}

export const REDACTION_PLACEHOLDER_RE = /<REDACTED:[a-z_]+>/g;
