import type { SqlDatabase, SqlRunResult, SqlStatement, SqlValue } from "./sql-database.js";

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<{ meta?: { changes?: number; last_row_id?: number } }>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = unknown>(
    statements: D1PreparedStatementLike[],
  ): Promise<Array<{ meta?: { changes?: number; last_row_id?: number }; results?: T[] }>>;
  exec(query: string): Promise<unknown>;
}

function normalizeParam(value: SqlValue): string | number | null | Uint8Array {
  if (typeof value === "boolean") return value ? 1 : 0;
  return value;
}

export class D1SqliteAdapter implements SqlDatabase {
  private readonly d1: D1DatabaseLike;

  constructor(d1: D1DatabaseLike) {
    this.d1 = d1;
  }

  async query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params: readonly SqlValue[] = [],
  ): Promise<T[]> {
    const stmt = this.d1.prepare(sql).bind(...params.map(normalizeParam));
    const res = await stmt.all<T>();
    return res.results ?? [];
  }

  async first<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params: readonly SqlValue[] = [],
  ): Promise<T | null> {
    const stmt = this.d1.prepare(sql).bind(...params.map(normalizeParam));
    const row = await stmt.first<T>();
    return row ?? null;
  }

  async run(sql: string, params: readonly SqlValue[] = []): Promise<SqlRunResult> {
    const stmt = this.d1.prepare(sql).bind(...params.map(normalizeParam));
    const res = await stmt.run();
    return {
      changes: res.meta?.changes ?? 0,
      lastInsertRowid: res.meta?.last_row_id,
    };
  }

  async batch(statements: readonly SqlStatement[]): Promise<SqlRunResult[]> {
    const prepared = statements.map((s) =>
      this.d1.prepare(s.sql).bind(...(s.params ?? []).map(normalizeParam)),
    );
    const results = await this.d1.batch(prepared);
    return results.map((r) => ({
      changes: r.meta?.changes ?? 0,
      lastInsertRowid: r.meta?.last_row_id,
    }));
  }

  async exec(sql: string): Promise<void> {
    await this.d1.exec(sql);
  }
}
