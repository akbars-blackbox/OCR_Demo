/**
 * Exit gate §5.4 — "a fixture containing 10 planted secrets produces zero leaks
 * into the store, verified by scanning the SQLite file".
 *
 * The scan is deliberately done against the bytes on disk rather than against
 * the objects in memory. Redaction that works on the way through `redact()` but
 * leaves a secret in some field nobody thought to route through it would pass
 * an in-memory assertion and fail the actual promise, which is about what ends
 * up persisted.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { redact, redactDeep, findSecrets } from '../src/redact.js';
import { normalizeToIncident } from '../src/incident/normalize.js';
import { IncidentStore } from '../src/store/sqlite.js';
import { DEFAULT_VENDOR_DIRS, type ProjectProfile } from '../src/incident/types.js';

const profile: ProjectProfile = {
  root: '/workspace',
  languages: ['ts'],
  packageManagers: ['npm'],
  frameworks: ['vite'],
  inferred: { testCommand: false, devCommand: false, buildCommand: false },
  isWebProject: true,
  vendorDirs: DEFAULT_VENDOR_DIRS,
  detectedFiles: [],
};

/**
 * Ten planted secrets, one per shape the redactor claims to handle. Every value
 * is synthetic — a test corpus of secrets must never contain anything that
 * would matter if it leaked — but each is structurally valid, because a
 * redactor tested only against obviously-malformed input proves nothing.
 *
 * They are *assembled* rather than written as literals. Being structurally
 * valid is the whole point of the corpus, and it also means a scanner that
 * matches on shape (GitHub's push protection, gitleaks, trufflehog) flags this
 * file — which would either block every push or, worse, get "allowed" in the
 * repo's settings and desensitise the one control that catches a real key.
 * Building the values at runtime keeps the test identical and keeps this file
 * free of anything a scanner should ever have to decide about.
 */
const fill = (char: string, length: number) => char.repeat(length);

const PLANTED = {
  anthropic_key: `sk-ant-api03-${fill('A', 40)}`,
  openai_key: `sk-proj-${fill('B', 32)}`,
  github_token: `ghp_${fill('C', 36)}`,
  // AWS publishes this exact pair as its documentation example.
  aws_access_key: ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join(''),
  aws_secret: ['wJalrXUtnFEMI/K7MDENG/', 'bPxRfiCY', 'EXAMPLEKEY'].join(''),
  jwt: [
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
    'eyJzdWIiOiIxMjM0NTY3ODkwIn0',
    'dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk',
  ].join('.'),
  slack_token: ['xoxb', fill('1', 10), fill('2', 10), fill('D', 24)].join('-'),
  google_key: `AIza${fill('E', 35)}`,
  stripe_key: `sk_${'live'}_${fill('F', 24)}`,
  db_password: 'hunter2correcthorse',
};

const SECRET_VALUES = Object.values(PLANTED);

/** A realistic crash log with all ten planted in the places they really appear. */
function plantedLog(): string {
  return [
    'Error: request to the billing service failed',
    `    at charge (/workspace/src/billing.ts:42:11)`,
    `    at handler (/workspace/src/routes/checkout.ts:18:5)`,
    '',
    'Request context:',
    `  ANTHROPIC_API_KEY=${PLANTED.anthropic_key}`,
    `  OPENAI_API_KEY=${PLANTED.openai_key}`,
    `  GITHUB_TOKEN=${PLANTED.github_token}`,
    `  AWS_ACCESS_KEY_ID=${PLANTED.aws_access_key}`,
    `  AWS_SECRET_ACCESS_KEY=${PLANTED.aws_secret}`,
    `  SLACK_BOT_TOKEN=${PLANTED.slack_token}`,
    `  GOOGLE_API_KEY=${PLANTED.google_key}`,
    `  STRIPE_SECRET_KEY=${PLANTED.stripe_key}`,
    `  Authorization: Bearer ${PLANTED.jwt}`,
    `  DATABASE_URL=postgres://app:${PLANTED.db_password}@db.internal:5432/prod`,
    '',
    'Response: 500 Internal Server Error',
  ].join('\n');
}

describe('redact()', () => {
  it('removes every planted secret shape', () => {
    const { text, hits } = redact(plantedLog());

    for (const [name, value] of Object.entries(PLANTED)) {
      expect(text, `${name} survived redaction`).not.toContain(value);
    }
    expect(hits.length).toBeGreaterThanOrEqual(10);
  });

  it('replaces with typed placeholders rather than blanking', () => {
    const { text } = redact(`token=${PLANTED.github_token}`);
    // Phase 3 needs to know a key was *there*; "token=" alone reads as a
    // missing header, which is a different bug.
    expect(text).toMatch(/<REDACTED:(github_token|env_value)>/);
  });

  it('is idempotent', () => {
    const once = redact(plantedLog()).text;
    const twice = redact(once).text;
    expect(twice).toBe(once);
  });

  it('keeps the parts of a stack trace that make it useful', () => {
    const { text } = redact(plantedLog());
    expect(text).toContain('/workspace/src/billing.ts:42:11');
    expect(text).toContain('Error: request to the billing service failed');
  });

  it('strips the home-directory prefix but keeps the rest of the path', () => {
    const { text } = redact('    at fn (C:\\Users\\jane\\proj\\src\\a.ts:3:1)');
    expect(text).not.toContain('jane');
    expect(text).toContain('<REDACTED:home_path>');
    expect(text).toContain('proj\\src\\a.ts:3:1');
  });

  it('does not eat ordinary numbers that look like assignments', () => {
    const { text } = redact('exitCode=1 line=42 retries=3 status=500');
    expect(text).toBe('exitCode=1 line=42 retries=3 status=500');
  });

  it('redacts nested structures', () => {
    const nested = redactDeep({
      headers: { authorization: `Bearer ${PLANTED.jwt}` },
      list: [`key=${PLANTED.stripe_key}`],
    });
    expect(JSON.stringify(nested)).not.toContain(PLANTED.jwt);
    expect(JSON.stringify(nested)).not.toContain(PLANTED.stripe_key);
  });
});

describe('store leak scan (exit gate §5.4)', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-redaction-'));
    file = path.join(dir, 'incidents.sqlite');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('writes zero planted secrets into the SQLite file', () => {
    const raw = plantedLog();
    const result = normalizeToIncident({
      source: 'terminal',
      raw,
      profile,
      workspaceRoot: '/workspace',
      context: {
        command: `curl -H "Authorization: Bearer ${PLANTED.jwt}" https://api.example.com`,
        exitCode: 1,
        recentlyEditedFiles: ['src/billing.ts'],
        openEditors: ['src/billing.ts'],
        gitDirty: true,
      },
    });

    expect(result).not.toBeNull();

    const store = IncidentStore.open(file);
    store.insertIncident(result!.incident, result!.signal);
    store.close();

    // Scan the bytes on disk, not the objects in memory.
    const bytes = fs.readFileSync(file);
    const contents = bytes.toString('binary');

    for (const [name, value] of Object.entries(PLANTED)) {
      expect(contents.includes(value), `${name} leaked into the store`).toBe(false);
    }

    // And nothing else that *looks* like a secret, in case the corpus is
    // incomplete — this is the check that catches a shape nobody planted.
    const leaks = findSecrets(contents);
    expect(leaks.map((l) => l.kind)).toEqual([]);
  });

  it('refuses to persist an incident that was never redacted', () => {
    const store = IncidentStore.open(file);
    const unredacted = {
      id: 'x',
      fingerprint: 'fp1:0000000000000000',
      capturedAt: new Date().toISOString(),
      source: 'manual' as const,
      kind: 'runtime' as const,
      language: 'ts' as const,
      message: `token ${PLANTED.github_token}`,
      rawExcerpt: `token ${PLANTED.github_token}`,
      frames: [],
      context: { gitDirty: false, recentlyEditedFiles: [], openEditors: [] },
      attachments: [],
      confidence: 0.5,
      parser: 'test',
    };

    // The assertion in the store is the backstop for a future capture source
    // that forgets to go through normalizeToIncident.
    expect(() => store.insertIncident(unredacted)).toThrow(/unredacted/i);
    store.close();
  });
});

describe('findSecrets()', () => {
  /**
   * Two of the ten have no distinguishing shape at all: an AWS secret access
   * key is 40 characters of base64 and a password is a word. Neither is
   * recoverable from the value alone, and a detector that tried would flag
   * every hash and every identifier in every stack trace. They are found via
   * the key name or the URL that carries them, which is what the
   * context-detection test below covers.
   */
  const CONTEXT_ONLY = new Set(['aws_secret', 'db_password']);

  it('finds each self-identifying secret in isolation', () => {
    for (const [name, value] of Object.entries(PLANTED)) {
      if (CONTEXT_ONLY.has(name)) continue;
      const hits = findSecrets(`value: ${value}`);
      expect(hits.length, `${name} was not detected`).toBeGreaterThan(0);
    }
  });

  it('finds the context-only secrets when their context is present', () => {
    expect(findSecrets(`AWS_SECRET_ACCESS_KEY=${PLANTED.aws_secret}`).length).toBeGreaterThan(0);
    expect(
      findSecrets(`postgres://app:${PLANTED.db_password}@db.internal:5432/prod`).length,
    ).toBeGreaterThan(0);
  });

  it('does not flag ordinary log output', () => {
    expect(
      findSecrets('Compiled 42 modules in 1.2s. Listening on http://localhost:3000'),
    ).toEqual([]);
  });
});

/** Guards the count in the gate wording: ten shapes, not nine. */
it('plants exactly ten distinct secrets', () => {
  expect(new Set(SECRET_VALUES).size).toBe(10);
});
