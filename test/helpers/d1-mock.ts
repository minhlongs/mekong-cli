import { DatabaseSync } from "node:sqlite";
import {
  CORE_MIGRATIONS,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  D1SqliteAdapter,
  type SqlDatabase,
  runMigrations,
} from "@mekong/core";
import { NodeSqliteAdapter } from "@mekong/core/node-sqlite";

export class MockD1Database implements D1DatabaseLike {
  readonly sqlite: DatabaseSync;
  private queryCount = 0;

  constructor() {
    this.sqlite = new DatabaseSync(":memory:");
    this.sqlite.exec("PRAGMA foreign_keys = ON;");
  }

  resetQueryCount(): void {
    this.queryCount = 0;
  }

  getQueryCount(): number {
    return this.queryCount;
  }

  prepare(query: string): D1PreparedStatementLike {
    const db = this.sqlite;
    const bump = () => {
      this.queryCount++;
    };
    let bound: unknown[] = [];

    const stmt: D1PreparedStatementLike = {
      bind(...values: unknown[]) {
        bound = values;
        return stmt;
      },
      async all<T = Record<string, unknown>>() {
        bump();
        const rows = db
          .prepare(query)
          .all(...(bound as Array<string | number | null | Uint8Array>));
        return { results: rows.map((r) => ({ ...(r as Record<string, unknown>) }) as T) };
      },
      async first<T = Record<string, unknown>>() {
        bump();
        const row = db.prepare(query).get(...(bound as Array<string | number | null | Uint8Array>));
        return row ? ({ ...(row as Record<string, unknown>) } as T) : null;
      },
      async run() {
        bump();
        const res = db.prepare(query).run(...(bound as Array<string | number | null | Uint8Array>));
        return {
          meta: {
            changes: Number(res.changes),
            last_row_id: Number(res.lastInsertRowid),
          },
        };
      },
    };
    return stmt;
  }

  async batch<T = unknown>(
    statements: D1PreparedStatementLike[],
  ): Promise<Array<{ meta?: { changes?: number; last_row_id?: number }; results?: T[] }>> {
    this.sqlite.exec("BEGIN IMMEDIATE");
    try {
      const results: Array<{ meta?: { changes?: number; last_row_id?: number }; results?: T[] }> =
        [];
      for (const s of statements) {
        const res = await s.run();
        results.push({ meta: res.meta });
      }
      this.sqlite.exec("COMMIT");
      return results;
    } catch (err) {
      this.sqlite.exec("ROLLBACK");
      throw err;
    }
  }

  async exec(query: string): Promise<void> {
    this.sqlite.exec(query);
  }

  close(): void {
    this.sqlite.close();
  }
}

export interface AdapterFactory {
  readonly name: string;
  create(): Promise<{ db: SqlDatabase; cleanup(): Promise<void> }>;
}

export const DUAL_ADAPTER_FACTORIES: readonly AdapterFactory[] = [
  {
    name: "NodeSqliteAdapter",
    async create() {
      const db = await NodeSqliteAdapter.open(":memory:");
      await runMigrations(db, CORE_MIGRATIONS);
      return { db, cleanup: () => db.close() };
    },
  },
  {
    name: "D1SqliteAdapter",
    async create() {
      const mock = new MockD1Database();
      const db = new D1SqliteAdapter(mock);
      await runMigrations(db, CORE_MIGRATIONS);
      return {
        db,
        cleanup: async () => {
          mock.close();
        },
      };
    },
  },
];
