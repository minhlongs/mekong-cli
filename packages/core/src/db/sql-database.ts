export type SqlValue = string | number | boolean | null | Uint8Array;

export interface SqlStatement {
  sql: string;
  params?: readonly SqlValue[];
}

export interface SqlRunResult {
  changes: number;
  lastInsertRowid?: number | bigint;
}

export interface SqlDatabase {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlValue[],
  ): Promise<T[]>;
  first<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlValue[],
  ): Promise<T | null>;
  run(sql: string, params?: readonly SqlValue[]): Promise<SqlRunResult>;
  batch(statements: readonly SqlStatement[]): Promise<SqlRunResult[]>;
  exec(sql: string): Promise<void>;
  close?(): Promise<void>;
}

export interface SqlMigration {
  id: string;
  sql: string;
}

export async function runMigrations(
  db: SqlDatabase,
  migrations: readonly SqlMigration[],
): Promise<string[]> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS _mekong_migrations (
      id TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  const rows = await db.query<{ id: string }>("SELECT id FROM _mekong_migrations");
  const applied = new Set(rows.map((r) => r.id));
  const newlyApplied: string[] = [];

  for (const migration of migrations) {
    if (applied.has(migration.id)) continue;
    await db.exec(migration.sql);
    await db.run("INSERT INTO _mekong_migrations (id) VALUES (?)", [migration.id]);
    newlyApplied.push(migration.id);
  }

  return newlyApplied;
}
