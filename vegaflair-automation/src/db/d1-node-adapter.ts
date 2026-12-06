import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import type { D1Database, D1PreparedStatement, D1Result, D1ExecResult } from '@cloudflare/workers-types';

type SqlParam = string | number | null | Uint8Array;

function normalizeParams(values: unknown[]): SqlParam[] {
  return values.map((v) => {
    if (v === undefined || v === null) return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (typeof v === 'number' || typeof v === 'string') return v;
    if (v instanceof Uint8Array) return v;
    return String(v);
  });
}

class NodeD1PreparedStatement {
  private bound: SqlParam[] = [];
  constructor(private readonly db: DatabaseSync, private readonly sql: string) {}

  bind(...values: unknown[]): D1PreparedStatement {
    const next = new NodeD1PreparedStatement(this.db, this.sql);
    next.bound = normalizeParams(values);
    return next as unknown as D1PreparedStatement;
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const stmt = this.db.prepare(this.sql);
    const row = stmt.get(...this.bound) as Record<string, unknown> | undefined;
    if (!row) return null;
    if (colName !== undefined) {
      return (row[colName] as T) ?? null;
    }
    return { ...row } as T;
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const start = performance.now();
    const stmt = this.db.prepare(this.sql);
    const info = stmt.run(...this.bound);
    const duration = performance.now() - start;
    return {
      results: [],
      success: true,
      meta: {
        duration,
        size_after: 0,
        rows_read: 0,
        rows_written: Number(info.changes ?? 0),
        last_row_id: Number(info.lastInsertRowid ?? 0),
        changed_db: Number(info.changes ?? 0) > 0,
        changes: Number(info.changes ?? 0),
      },
    };
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const start = performance.now();
    const stmt = this.db.prepare(this.sql);
    const rows = stmt.all(...this.bound) as Record<string, unknown>[];
    const duration = performance.now() - start;
    return {
      results: rows.map((r) => ({ ...r })) as T[],
      success: true,
      meta: {
        duration,
        size_after: 0,
        rows_read: rows.length,
        rows_written: 0,
        last_row_id: 0,
        changed_db: false,
        changes: 0,
      },
    };
  }

  async raw<T = unknown[]>(): Promise<T[]> {
    const stmt = this.db.prepare(this.sql);
    const rows = stmt.all(...this.bound) as Record<string, unknown>[];
    return rows.map((r) => Object.values(r)) as T[];
  }
}

export class NodeSqliteD1Database {
  public readonly rawDb: DatabaseSync;

  constructor(filename = ':memory:') {
    if (filename !== ':memory:') {
      fs.mkdirSync(path.dirname(filename), { recursive: true });
    }
    this.rawDb = new DatabaseSync(filename);
    this.rawDb.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
  }

  prepare(query: string): D1PreparedStatement {
    return new NodeD1PreparedStatement(this.rawDb, query) as unknown as D1PreparedStatement;
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    const results: D1Result<T>[] = [];
    this.rawDb.exec('BEGIN IMMEDIATE');
    try {
      for (const stmt of statements) {
        const res = await stmt.all<T>();
        results.push(res);
      }
      this.rawDb.exec('COMMIT');
      return results;
    } catch (err) {
      this.rawDb.exec('ROLLBACK');
      throw err;
    }
  }

  async exec(query: string): Promise<D1ExecResult> {
    const start = performance.now();
    this.rawDb.exec(query);
    return {
      count: 1,
      duration: performance.now() - start,
    };
  }

  async dump(): Promise<ArrayBuffer> {
    return new ArrayBuffer(0);
  }

  close(): void {
    this.rawDb.close();
  }

  asD1(): D1Database {
    return this as unknown as D1Database;
  }
}

export function applyMigrationsFromDir(db: NodeSqliteD1Database, migrationsDir: string): string[] {
  db.rawDb.exec(`
    CREATE TABLE IF NOT EXISTS _vegaflair_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const applied: string[] = [];
  for (const file of files) {
    const exists = db.rawDb
      .prepare('SELECT filename FROM _vegaflair_migrations WHERE filename = ?')
      .get(file);
    if (exists) continue;
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    db.rawDb.exec(sql);
    db.rawDb
      .prepare('INSERT INTO _vegaflair_migrations (filename, applied_at) VALUES (?, ?)')
      .run(file, new Date().toISOString());
    applied.push(file);
  }
  return applied;
}
