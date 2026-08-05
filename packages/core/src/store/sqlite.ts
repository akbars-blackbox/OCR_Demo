/**
 * Incident store. PHASE-1-SENSING.md §1.9.
 *
 * Versioned migrations from commit one — there is no "we'll add migrations
 * later" path that does not involve a hand-written recovery script for every
 * early adopter. `user_version` is the schema version; migrations run forward
 * only, inside a transaction, and a database from a *newer* version than this
 * build understands is refused rather than opened read-write.
 *
 * Retention (§1.9): raw signals 30 days, incidents indefinitely. Incidents are
 * the thing Phase 2 builds memory from; signals are the bulky, low-value
 * verbatim text kept only long enough to debug a bad parse.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Attachment, Incident, IncidentKind, Signal } from '../incident/types.js';
import { assertRedacted } from '../incident/normalize.js';
import { openDatabase, type OpenOptions, type SqliteDriver } from './driver.js';

export const SCHEMA_VERSION = 1;

interface Migration {
  version: number;
  up: string;
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    up: `
      CREATE TABLE incidents (
        id              TEXT PRIMARY KEY,
        fingerprint     TEXT NOT NULL,
        captured_at     TEXT NOT NULL,
        source          TEXT NOT NULL,
        kind            TEXT NOT NULL,
        language        TEXT NOT NULL,
        message         TEXT NOT NULL,
        raw_excerpt     TEXT NOT NULL,
        primary_file    TEXT,
        primary_line    INTEGER,
        primary_column  INTEGER,
        confidence      REAL NOT NULL,
        parser          TEXT NOT NULL,
        frames_json     TEXT NOT NULL,
        context_json    TEXT NOT NULL,
        provenance_json TEXT,
        details_json    TEXT
      );

      CREATE INDEX idx_incidents_fingerprint ON incidents (fingerprint);
      CREATE INDEX idx_incidents_captured_at ON incidents (captured_at DESC);
      CREATE INDEX idx_incidents_primary_file ON incidents (primary_file);

      CREATE TABLE signals (
        id           TEXT PRIMARY KEY,
        incident_id  TEXT,
        captured_at  TEXT NOT NULL,
        source       TEXT NOT NULL,
        text         TEXT NOT NULL,
        command      TEXT,
        exit_code    INTEGER,
        origin       TEXT,
        FOREIGN KEY (incident_id) REFERENCES incidents (id) ON DELETE SET NULL
      );

      CREATE INDEX idx_signals_captured_at ON signals (captured_at);
      CREATE INDEX idx_signals_incident ON signals (incident_id);

      CREATE TABLE attachments (
        id           TEXT PRIMARY KEY,
        incident_id  TEXT NOT NULL,
        kind         TEXT NOT NULL,
        content_type TEXT NOT NULL,
        path         TEXT,
        inline       TEXT,
        bytes        INTEGER NOT NULL,
        meta_json    TEXT,
        FOREIGN KEY (incident_id) REFERENCES incidents (id) ON DELETE CASCADE
      );

      CREATE INDEX idx_attachments_incident ON attachments (incident_id);

      -- Provenance dedupe key for Phase 6. Declared now because adding a
      -- UNIQUE constraint to a populated table later means a rebuild.
      CREATE TABLE external_refs (
        external_id TEXT PRIMARY KEY,
        channel     TEXT NOT NULL,
        incident_id TEXT NOT NULL,
        seen_at     TEXT NOT NULL,
        FOREIGN KEY (incident_id) REFERENCES incidents (id) ON DELETE CASCADE
      );
    `,
  },
];

export interface IncidentRow {
  incident: Incident;
}

export interface QueryOptions {
  limit?: number;
  since?: string;
  kind?: IncidentKind;
  fingerprint?: string;
}

export interface StoreOptions extends OpenOptions {
  /** Days to keep raw signals. Incidents are never auto-deleted. */
  rawSignalRetentionDays?: number;
  /** Skip the redaction assertion. Only ever set true in redaction tests. */
  unsafeSkipRedactionCheck?: boolean;
}

export class IncidentStore {
  private readonly db: SqliteDriver;
  private readonly retentionDays: number;
  private readonly skipRedactionCheck: boolean;

  private constructor(db: SqliteDriver, opts: StoreOptions) {
    this.db = db;
    this.retentionDays = opts.rawSignalRetentionDays ?? 30;
    this.skipRedactionCheck = opts.unsafeSkipRedactionCheck ?? false;
  }

  /** `<workspace>/.omni/incidents.sqlite`, creating `.omni/` if needed. */
  static open(file: string, opts: StoreOptions = {}): IncidentStore {
    const dir = path.dirname(file);
    if (dir && dir !== '.' && !fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const db = openDatabase(file, opts);
    const store = new IncidentStore(db, opts);
    store.migrate();
    return store;
  }

  get backend(): string {
    return this.db.backend;
  }

  get journalMode(): string {
    return this.db.journalMode;
  }

  private migrate(): void {
    this.db.exec('PRAGMA foreign_keys = ON;');
    const row = this.db.get<{ user_version: number }>('PRAGMA user_version');
    const current = Number(row?.user_version ?? 0);

    if (current > SCHEMA_VERSION) {
      throw new Error(
        `Incident store is at schema v${current} but this build understands v${SCHEMA_VERSION}. ` +
          'Refusing to open — upgrade the extension rather than letting an older build write to it.',
      );
    }

    const pending = MIGRATIONS.filter((m) => m.version > current);
    if (pending.length === 0) return;

    this.db.transaction(() => {
      for (const migration of pending) {
        this.db.exec(migration.up);
        // PRAGMA does not accept bound parameters; the value is an integer
        // literal from our own migration list, never user input.
        this.db.exec(`PRAGMA user_version = ${migration.version};`);
      }
    });
  }

  /**
   * The one write path for incidents — which is what makes the "no secret can
   * reach disk" claim in §1.8 checkable rather than aspirational.
   */
  insertIncident(incident: Incident, signal?: Signal): void {
    if (!this.skipRedactionCheck) {
      assertRedacted(incident, `incident ${incident.id}`);
      if (signal) assertRedacted(signal, `signal ${signal.id}`);
    }

    this.db.transaction(() => {
      this.db.run(
        `INSERT OR REPLACE INTO incidents (
           id, fingerprint, captured_at, source, kind, language, message, raw_excerpt,
           primary_file, primary_line, primary_column, confidence, parser,
           frames_json, context_json, provenance_json, details_json
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          incident.id,
          incident.fingerprint,
          incident.capturedAt,
          incident.source,
          incident.kind,
          incident.language,
          incident.message,
          incident.rawExcerpt,
          incident.primaryLocation?.file ?? null,
          incident.primaryLocation?.line ?? null,
          incident.primaryLocation?.column ?? null,
          incident.confidence,
          incident.parser,
          JSON.stringify(incident.frames),
          JSON.stringify(incident.context),
          incident.provenance ? JSON.stringify(incident.provenance) : null,
          JSON.stringify((incident as Incident & { details?: unknown }).details ?? null),
        ],
      );

      for (const a of incident.attachments) {
        this.db.run(
          `INSERT OR REPLACE INTO attachments
             (id, incident_id, kind, content_type, path, inline, bytes, meta_json)
           VALUES (?,?,?,?,?,?,?,?)`,
          [
            a.id,
            incident.id,
            a.kind,
            a.contentType,
            a.path ?? null,
            a.inline ?? null,
            a.bytes,
            a.meta ? JSON.stringify(a.meta) : null,
          ],
        );
      }

      if (signal) this.insertSignalInternal(signal);

      if (incident.provenance) {
        this.db.run(
          `INSERT OR IGNORE INTO external_refs (external_id, channel, incident_id, seen_at)
           VALUES (?,?,?,?)`,
          [
            incident.provenance.externalId,
            incident.provenance.channel,
            incident.id,
            incident.capturedAt,
          ],
        );
      }
    });
  }

  insertSignal(signal: Signal): void {
    if (!this.skipRedactionCheck) assertRedacted(signal, `signal ${signal.id}`);
    this.insertSignalInternal(signal);
  }

  private insertSignalInternal(signal: Signal): void {
    this.db.run(
      `INSERT OR REPLACE INTO signals
         (id, incident_id, captured_at, source, text, command, exit_code, origin)
       VALUES (?,?,?,?,?,?,?,?)`,
      [
        signal.id,
        signal.incidentId ?? null,
        signal.capturedAt,
        signal.source,
        signal.text,
        signal.command ?? null,
        signal.exitCode ?? null,
        signal.origin ?? null,
      ],
    );
  }

  getIncident(id: string): Incident | undefined {
    const row = this.db.get<Record<string, any>>('SELECT * FROM incidents WHERE id = ?', [id]);
    return row ? this.hydrate(row) : undefined;
  }

  /** Most recent first. */
  listIncidents(opts: QueryOptions = {}): Incident[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.since) {
      where.push('captured_at >= ?');
      params.push(opts.since);
    }
    if (opts.kind) {
      where.push('kind = ?');
      params.push(opts.kind);
    }
    if (opts.fingerprint) {
      where.push('fingerprint = ?');
      params.push(opts.fingerprint);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 1000);

    const rows = this.db.all<Record<string, any>>(
      `SELECT * FROM incidents ${clause} ORDER BY captured_at DESC, rowid DESC LIMIT ${limit}`,
      params,
    );
    return rows.map((r) => this.hydrate(r));
  }

  /** Fingerprint groups, most-recent-first — the tree view's top level (§1.10). */
  listFingerprintGroups(opts: QueryOptions = {}): Array<{
    fingerprint: string;
    count: number;
    latestAt: string;
    message: string;
    kind: IncidentKind;
    primaryFile?: string;
  }> {
    const params: unknown[] = [];
    let clause = '';
    if (opts.since) {
      clause = 'WHERE captured_at >= ?';
      params.push(opts.since);
    }
    const rows = this.db.all<Record<string, any>>(
      `SELECT fingerprint,
              COUNT(*)          AS count,
              MAX(captured_at)  AS latest_at,
              kind,
              message,
              primary_file
         FROM incidents
         ${clause}
        GROUP BY fingerprint
        ORDER BY latest_at DESC
        LIMIT ${Math.min(Math.max(opts.limit ?? 50, 1), 500)}`,
      params,
    );
    return rows.map((r) => ({
      fingerprint: String(r.fingerprint),
      count: Number(r.count),
      latestAt: String(r.latest_at),
      message: String(r.message),
      kind: r.kind as IncidentKind,
      ...(r.primary_file ? { primaryFile: String(r.primary_file) } : {}),
    }));
  }

  countIncidentsSince(iso: string): number {
    const row = this.db.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM incidents WHERE captured_at >= ?',
      [iso],
    );
    return Number(row?.n ?? 0);
  }

  getAttachments(incidentId: string): Attachment[] {
    const rows = this.db.all<Record<string, any>>(
      'SELECT * FROM attachments WHERE incident_id = ?',
      [incidentId],
    );
    return rows.map((r) => ({
      id: String(r.id),
      kind: r.kind,
      contentType: String(r.content_type),
      ...(r.path ? { path: String(r.path) } : {}),
      ...(r.inline ? { inline: String(r.inline) } : {}),
      bytes: Number(r.bytes),
      ...(r.meta_json ? { meta: JSON.parse(String(r.meta_json)) } : {}),
    }));
  }

  /** Phase 6 idempotency: has this external event already produced an incident? */
  findByExternalId(externalId: string): string | undefined {
    const row = this.db.get<{ incident_id: string }>(
      'SELECT incident_id FROM external_refs WHERE external_id = ?',
      [externalId],
    );
    return row?.incident_id;
  }

  /** Signals older than the retention window. Returns how many were removed. */
  pruneSignals(now: Date = new Date()): number {
    const cutoff = new Date(now.getTime() - this.retentionDays * 86_400_000).toISOString();
    const res = this.db.run('DELETE FROM signals WHERE captured_at < ?', [cutoff]);
    return res.changes;
  }

  deleteAllIncidents(): number {
    return this.db.transaction(() => {
      this.db.run('DELETE FROM attachments');
      this.db.run('DELETE FROM external_refs');
      this.db.run('DELETE FROM signals');
      return this.db.run('DELETE FROM incidents').changes;
    });
  }

  close(): void {
    this.db.close();
  }

  private hydrate(row: Record<string, any>): Incident {
    const incident: Incident = {
      id: String(row.id),
      fingerprint: String(row.fingerprint),
      capturedAt: String(row.captured_at),
      source: row.source,
      kind: row.kind,
      language: row.language,
      message: String(row.message),
      rawExcerpt: String(row.raw_excerpt),
      frames: JSON.parse(String(row.frames_json ?? '[]')),
      context: JSON.parse(String(row.context_json ?? '{}')),
      attachments: this.getAttachments(String(row.id)),
      confidence: Number(row.confidence),
      parser: String(row.parser),
    };
    if (row.primary_file) {
      incident.primaryLocation = {
        file: String(row.primary_file),
        line: Number(row.primary_line ?? 1),
        ...(row.primary_column != null ? { column: Number(row.primary_column) } : {}),
      };
    }
    if (row.provenance_json) incident.provenance = JSON.parse(String(row.provenance_json));
    const details = row.details_json ? JSON.parse(String(row.details_json)) : null;
    if (details) (incident as Incident & { details?: unknown }).details = details;
    return incident;
  }
}
