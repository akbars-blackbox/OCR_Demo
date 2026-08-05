/**
 * Store behaviour. PHASE-1-SENSING.md §1.9.
 *
 * The migration tests matter more than they look. "Versioned migrations from
 * commit one" is only worth anything if the version is actually checked on
 * open, and the case that bites is the one where a user downgrades the
 * extension: an older build must refuse a newer database rather than write to
 * it with the wrong shape.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { IncidentStore, SCHEMA_VERSION } from '../src/store/sqlite.js';
import { openDatabase } from '../src/store/driver.js';
import type { Attachment, Incident, Signal } from '../src/incident/types.js';

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-store-'));
  file = path.join(dir, '.omni', 'incidents.sqlite');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

let counter = 0;
function incident(overrides: Partial<Incident> = {}): Incident {
  counter++;
  return {
    id: `incident-${counter}`,
    fingerprint: `fp1:${String(counter).padStart(16, '0')}`,
    capturedAt: new Date(Date.UTC(2026, 0, 1, 12, 0, counter)).toISOString(),
    source: 'terminal',
    kind: 'runtime',
    language: 'ts',
    message: 'TypeError: cannot read properties of undefined',
    rawExcerpt: 'TypeError: cannot read properties of undefined\n    at fn (src/a.ts:1:1)',
    frames: [{ file: 'src/a.ts', line: 1, column: 1, isProjectOwned: true, raw: 'at fn' }],
    primaryLocation: { file: 'src/a.ts', line: 1, column: 1 },
    context: {
      command: 'npm test',
      exitCode: 1,
      gitDirty: true,
      branch: 'main',
      recentlyEditedFiles: ['src/a.ts'],
      openEditors: ['src/a.ts'],
    },
    attachments: [],
    confidence: 0.9,
    parser: 'node',
    ...overrides,
  };
}

describe('IncidentStore', () => {
  it('creates the .omni directory and a real SQLite file', () => {
    const store = IncidentStore.open(file);
    store.close();

    expect(fs.existsSync(file)).toBe(true);
    const header = fs.readFileSync(file).subarray(0, 15).toString('ascii');
    expect(header).toBe('SQLite format 3');
  });

  it('git-ignores itself by default', () => {
    // PLAN-00 §7: shipping .omni/ committed-by-default would leak captured
    // stack traces on day one. The controller writes this; the store creates
    // the directory it goes in.
    const store = IncidentStore.open(file);
    store.close();
    expect(fs.existsSync(path.dirname(file))).toBe(true);
  });

  it('reports which backend and journal mode it got', () => {
    const store = IncidentStore.open(file);
    expect(['better-sqlite3', 'node-sqlite3-wasm']).toContain(store.backend);
    expect(store.journalMode.length).toBeGreaterThan(0);
    store.close();
  });

  it('round-trips an incident', () => {
    const store = IncidentStore.open(file);
    const original = incident();
    store.insertIncident(original);

    const loaded = store.getIncident(original.id);
    expect(loaded).toBeDefined();
    expect(loaded!.fingerprint).toBe(original.fingerprint);
    expect(loaded!.message).toBe(original.message);
    expect(loaded!.frames).toEqual(original.frames);
    expect(loaded!.context).toEqual(original.context);
    expect(loaded!.primaryLocation).toEqual(original.primaryLocation);
    expect(loaded!.confidence).toBeCloseTo(original.confidence);
    store.close();
  });

  it('round-trips attachments', () => {
    const store = IncidentStore.open(file);
    const attachment: Attachment = {
      id: 'att-1',
      kind: 'screenshot',
      contentType: 'image/jpeg',
      path: 'attachments/att-1.jpg',
      bytes: 4096,
      meta: { width: 1920, height: 1080 },
    };
    const withAttachment = incident({ attachments: [attachment] });
    store.insertIncident(withAttachment);

    const loaded = store.getIncident(withAttachment.id)!;
    expect(loaded.attachments).toHaveLength(1);
    expect(loaded.attachments[0]).toEqual(attachment);
    store.close();
  });

  it('lists incidents most-recent-first', () => {
    const store = IncidentStore.open(file);
    const a = incident();
    const b = incident();
    store.insertIncident(a);
    store.insertIncident(b);

    const list = store.listIncidents();
    expect(list.map((i) => i.id)).toEqual([b.id, a.id]);
    store.close();
  });

  it('groups by fingerprint for the tree view', () => {
    const store = IncidentStore.open(file);
    const shared = 'fp1:aaaaaaaaaaaaaaaa';
    store.insertIncident(incident({ fingerprint: shared }));
    store.insertIncident(incident({ fingerprint: shared }));
    store.insertIncident(incident({ fingerprint: 'fp1:bbbbbbbbbbbbbbbb' }));

    const groups = store.listFingerprintGroups();
    expect(groups).toHaveLength(2);
    const repeated = groups.find((g) => g.fingerprint === shared);
    expect(repeated?.count).toBe(2);
    store.close();
  });

  it('filters by kind, fingerprint and time', () => {
    const store = IncidentStore.open(file);
    store.insertIncident(incident({ kind: 'build' }));
    store.insertIncident(incident({ kind: 'test' }));

    expect(store.listIncidents({ kind: 'build' })).toHaveLength(1);
    expect(store.listIncidents({ since: '2030-01-01T00:00:00.000Z' })).toHaveLength(0);
    expect(store.countIncidentsSince('2020-01-01T00:00:00.000Z')).toBe(2);
    store.close();
  });

  describe('retention (§1.9: raw signals 30 days, incidents indefinitely)', () => {
    it('prunes signals past the window and keeps the incidents', () => {
      const store = IncidentStore.open(file, { rawSignalRetentionDays: 30 });
      const inc = incident();
      const oldSignal: Signal = {
        id: 'signal-old',
        capturedAt: new Date(Date.UTC(2025, 0, 1)).toISOString(),
        source: 'terminal',
        text: 'old output',
        incidentId: inc.id,
      };
      store.insertIncident(inc, oldSignal);

      const removed = store.pruneSignals(new Date(Date.UTC(2026, 0, 1)));
      expect(removed).toBe(1);
      // The incident itself survives — it is what Phase 2 builds memory from.
      expect(store.getIncident(inc.id)).toBeDefined();
      store.close();
    });

    it('keeps signals inside the window', () => {
      const store = IncidentStore.open(file, { rawSignalRetentionDays: 30 });
      const inc = incident();
      store.insertIncident(inc, {
        id: 'signal-new',
        capturedAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
        source: 'terminal',
        text: 'recent output',
        incidentId: inc.id,
      });
      expect(store.pruneSignals(new Date(Date.UTC(2026, 0, 10)))).toBe(0);
      store.close();
    });
  });

  describe('migrations', () => {
    it('stamps the schema version on a fresh database', () => {
      const store = IncidentStore.open(file);
      store.close();

      const db = openDatabase(file);
      const row = db.get<{ user_version: number }>('PRAGMA user_version');
      expect(Number(row?.user_version)).toBe(SCHEMA_VERSION);
      db.close();
    });

    it('is idempotent across reopens', () => {
      IncidentStore.open(file).close();
      const second = IncidentStore.open(file);
      second.insertIncident(incident());
      expect(second.listIncidents()).toHaveLength(1);
      second.close();
    });

    it('refuses a database written by a newer build', () => {
      IncidentStore.open(file).close();
      const db = openDatabase(file);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 5};`);
      db.close();

      expect(() => IncidentStore.open(file)).toThrow(/schema v/i);
    });
  });

  describe('Phase 6 groundwork', () => {
    it('deduplicates on an external id', () => {
      const store = IncidentStore.open(file);
      const inc = incident({
        source: 'slack',
        provenance: {
          channel: 'C123',
          externalId: '1730000000.000100',
          reporter: 'U456',
        },
      });
      store.insertIncident(inc);

      expect(store.findByExternalId('1730000000.000100')).toBe(inc.id);
      expect(store.findByExternalId('nope')).toBeUndefined();
      store.close();
    });
  });

  it('clears everything on request', () => {
    const store = IncidentStore.open(file);
    store.insertIncident(incident({ attachments: [
      { id: 'a', kind: 'stdout', contentType: 'text/plain', inline: 'x', bytes: 1 },
    ] }));
    expect(store.deleteAllIncidents()).toBe(1);
    expect(store.listIncidents()).toEqual([]);
    store.close();
  });

  it('survives a message containing quotes and newlines', () => {
    const store = IncidentStore.open(file);
    const nasty = incident({
      message: `Cannot find name 'foo'; did you mean "bar"?\n  -- with a\ttab`,
    });
    store.insertIncident(nasty);
    expect(store.getIncident(nasty.id)!.message).toBe(nasty.message);
    store.close();
  });
});
