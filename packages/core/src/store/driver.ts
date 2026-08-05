/**
 * SQLite driver abstraction.
 *
 * PHASE-1-SENSING.md §1.9 specifies `better-sqlite3`. It is not what ships, and
 * the reason is worth recording where the next person will find it:
 *
 * better-sqlite3 is a native addon. The VS Code extension host runs on
 * Electron's ABI, not Node's, so the prebuilt binaries npm installs (built for
 * Node) fail to load inside the extension — the module would have to be
 * rebuilt against Electron headers for every VS Code version we support. That
 * is a per-release compatibility burden on the one component whose failure mode
 * is "the extension does not activate at all".
 *
 * `node-sqlite3-wasm` is SQLite compiled to WebAssembly: same synchronous API
 * shape, same real `.sqlite` file on disk (so the §5.4 leak scan still works by
 * scanning the file), and no ABI to get wrong. The cost is that its VFS does
 * not implement WAL, so the journal mode falls back to `delete`. That matters
 * for concurrent writers; we have exactly one, the extension host.
 *
 * The interface stays narrow so better-sqlite3 remains a drop-in for a future
 * CLI or daemon (Phase 6) running on plain Node, where the ABI problem does not
 * exist. `openDatabase` prefers it when it is present and loadable.
 */

export interface SqliteStatementResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

export interface SqliteDriver {
  exec(sql: string): void;
  run(sql: string, params?: unknown[]): SqliteStatementResult;
  get<T = Record<string, unknown>>(sql: string, params?: unknown[]): T | undefined;
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): T[];
  transaction<T>(fn: () => T): T;
  close(): void;
  readonly journalMode: string;
  readonly backend: 'better-sqlite3' | 'node-sqlite3-wasm';
}

/** Values SQLite can bind. Anything else is a programming error, not user data. */
function assertBindable(params: unknown[]): void {
  for (const p of params) {
    const t = typeof p;
    if (p === null || t === 'string' || t === 'number' || t === 'bigint' || t === 'boolean') continue;
    if (p instanceof Uint8Array) continue;
    if (p === undefined) continue;
    throw new TypeError(`Cannot bind ${t} to a SQLite parameter`);
  }
}

/** node-sqlite3-wasm rejects `undefined`; SQL NULL is what we mean. */
function coerce(params: unknown[]): unknown[] {
  return params.map((p) => (p === undefined ? null : typeof p === 'boolean' ? (p ? 1 : 0) : p));
}

class WasmDriver implements SqliteDriver {
  readonly backend = 'node-sqlite3-wasm' as const;
  journalMode = 'delete';
  private depth = 0;

  constructor(private readonly db: any) {}

  exec(sql: string): void {
    this.db.exec(sql);
  }

  run(sql: string, params: unknown[] = []): SqliteStatementResult {
    assertBindable(params);
    const res = this.db.run(sql, coerce(params));
    return {
      changes: res?.changes ?? 0,
      lastInsertRowid: res?.lastInsertRowid ?? 0,
    };
  }

  get<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T | undefined {
    assertBindable(params);
    return (this.db.get(sql, coerce(params)) ?? undefined) as T | undefined;
  }

  all<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T[] {
    assertBindable(params);
    return (this.db.all(sql, coerce(params)) ?? []) as T[];
  }

  transaction<T>(fn: () => T): T {
    // Nested calls join the outer transaction rather than opening a second one,
    // which SQLite would reject.
    if (this.depth > 0) return fn();
    this.depth++;
    this.db.exec('BEGIN');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* the original error is the one worth surfacing */
      }
      throw err;
    } finally {
      this.depth--;
    }
  }

  close(): void {
    this.db.close();
  }
}

class BetterSqliteDriver implements SqliteDriver {
  readonly backend = 'better-sqlite3' as const;
  journalMode = 'wal';

  constructor(private readonly db: any) {}

  exec(sql: string): void {
    this.db.exec(sql);
  }

  run(sql: string, params: unknown[] = []): SqliteStatementResult {
    assertBindable(params);
    const info = this.db.prepare(sql).run(...coerce(params));
    return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
  }

  get<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T | undefined {
    assertBindable(params);
    return this.db.prepare(sql).get(...coerce(params)) as T | undefined;
  }

  all<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T[] {
    assertBindable(params);
    return this.db.prepare(sql).all(...coerce(params)) as T[];
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  close(): void {
    this.db.close();
  }
}

export interface OpenOptions {
  /** Force a backend. Tests use this to exercise both. */
  backend?: 'better-sqlite3' | 'node-sqlite3-wasm';
}

export function openDatabase(file: string, opts: OpenOptions = {}): SqliteDriver {
  const want = opts.backend;

  if (want !== 'node-sqlite3-wasm') {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const Better = require('better-sqlite3');
      const db = new Better(file);
      const driver = new BetterSqliteDriver(db);
      db.pragma('journal_mode = WAL');
      driver.journalMode = String(db.pragma('journal_mode', { simple: true }));
      return driver;
    } catch (err) {
      if (want === 'better-sqlite3') throw err;
      // Expected inside the extension host — fall through to the wasm build.
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Database } = require('node-sqlite3-wasm');
  const db = new Database(file);
  const driver = new WasmDriver(db);
  try {
    db.exec('PRAGMA journal_mode = WAL;');
    const mode = db.get('PRAGMA journal_mode') as { journal_mode?: string } | undefined;
    driver.journalMode = mode?.journal_mode ?? 'delete';
  } catch {
    driver.journalMode = 'delete';
  }
  return driver;
}
