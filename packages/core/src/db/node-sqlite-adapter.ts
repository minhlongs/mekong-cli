import type { SqlDatabase, SqlRunResult, SqlStatement, SqlValue } from "./sql-database.js";

interface NodeSqliteStatement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
}

interface NodeSqliteDatabase {
  prepare(sql: string): NodeSqliteStatement;
  exec(sql: string): void;
  close(): void;
}

function normalizeParam(value: SqlValue): string | number | null | Uint8Array {
  if (typeof value === "boolean") return value ? 1 : 0;
  return value;
}

export class NodeSqliteAdapter implements SqlDatabase {
  private readonly db: NodeSqliteDatabase;

  constructor(db: NodeSqliteDatabase) {
    this.db = db;
  }

  static async open(location: string): Promise<NodeSqliteAdapter> {
    const sqlite = (await import("node:sqlite")) as unknown as {
      DatabaseSync: new (path: string) => NodeSqliteDatabase;
    };
    const db = new sqlite.DatabaseSync(location);
    db.exec("PRAGMA foreign_keys = ON;");
    if (location !== ":memory:") {
      db.exec("PRAGMA journal_mode = WAL;");
    }
    return new NodeSqliteAdapter(db);
  }

  async query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params: readonly SqlValue[] = [],
  ): Promise<T[]> {
    const stmt = this.db.prepare(sql);
    const normalized = params.map(normalizeParam);
    const rows = stmt.all(...normalized);
    return rows.map((row) => ({ ...(row as Record<string, unknown>) }) as T);
  }

  async first<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params: readonly SqlValue[] = [],
  ): Promise<T | null> {
    const stmt = this.db.prepare(sql);
    const normalized = params.map(normalizeParam);
    const row = stmt.get(...normalized);
    if (row === undefined || row === null) return null;
    return { ...(row as Record<string, unknown>) } as T;
  }

  async run(sql: string, params: readonly SqlValue[] = []): Promise<SqlRunResult> {
    const stmt = this.db.prepare(sql);
    const normalized = params.map(normalizeParam);
    const result = stmt.run(...normalized);
    return {
      changes: Number(result.changes),
      lastInsertRowid: result.lastInsertRowid,
    };
  }

  async batch(statements: readonly SqlStatement[]): Promise<SqlRunResult[]> {
    const results: SqlRunResult[] = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const s of statements) {
        results.push(await this.run(s.sql, s.params ?? []));
      }
      this.db.exec("COMMIT");
      return results;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async exec(sql: string): Promise<void> {
    this.db.exec(sql);
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
