import type { SqlMigration } from "./sql-database.js";

export const CORE_MIGRATIONS: readonly SqlMigration[] = [
  {
    id: "0001_v7_core_schema",
    sql: `
      CREATE TABLE IF NOT EXISTS vault_connections (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('mcp', 'rest')),
        base_url TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        credential_placement TEXT NOT NULL DEFAULT 'header',
        credential_header_name TEXT NOT NULL DEFAULT 'Authorization',
        secret_ref TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(owner, name)
      );

      CREATE TABLE IF NOT EXISTS vault_operations (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        connection_id TEXT NOT NULL REFERENCES vault_connections(id) ON DELETE CASCADE,
        operation_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        method TEXT NOT NULL,
        path_template TEXT NOT NULL,
        params_schema_json TEXT NOT NULL DEFAULT '{}',
        risk_level TEXT NOT NULL DEFAULT 'HIGH',
        mode TEXT NOT NULL DEFAULT 'ask' CHECK (mode IN ('allow', 'ask', 'deny')),
        quarantined INTEGER NOT NULL DEFAULT 1,
        fingerprint TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        projection_path TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(owner, connection_id, operation_id)
      );

      CREATE TABLE IF NOT EXISTS vault_credentials (
        owner TEXT NOT NULL,
        connection_id TEXT NOT NULL REFERENCES vault_connections(id) ON DELETE CASCADE,
        key_id TEXT NOT NULL,
        iv TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (owner, connection_id)
      );

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        args_digest TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        requester_client_id TEXT NOT NULL,
        decided_by_client_id TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'consumed', 'expired')),
        reason TEXT NOT NULL DEFAULT '',
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        decided_at TEXT,
        consumed_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_approvals_lookup
        ON approvals(owner, status, args_digest, fingerprint);

      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner TEXT NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        risk_level TEXT NOT NULL,
        decision TEXT NOT NULL,
        detail_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS sophia_tickets (
        ticket_id TEXT PRIMARY KEY,
        owner TEXT NOT NULL DEFAULT 'local',
        source_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        goal TEXT NOT NULL,
        requester TEXT NOT NULL,
        truth_status TEXT NOT NULL,
        execution_outcome TEXT NOT NULL,
        verification_outcome TEXT NOT NULL,
        delivery_outcome TEXT NOT NULL,
        business_outcome TEXT NOT NULL,
        simulated INTEGER NOT NULL DEFAULT 0,
        mandate_json TEXT NOT NULL,
        mandate_hash TEXT NOT NULL,
        cost_status TEXT NOT NULL DEFAULT 'UNKNOWN',
        measured_tokens INTEGER,
        estimated_tokens INTEGER,
        actual_cost REAL,
        estimated_cost REAL,
        lease_expires_at TEXT,
        idempotent INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(owner, source_id, event_id)
      );

      CREATE TABLE IF NOT EXISTS sophia_verification_runs (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL REFERENCES sophia_tickets(ticket_id) ON DELETE CASCADE,
        truth_status TEXT NOT NULL,
        exit_code INTEGER,
        criteria_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS sophia_artifacts (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL REFERENCES sophia_tickets(ticket_id) ON DELETE CASCADE,
        path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS sophia_outbox (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL REFERENCES sophia_tickets(ticket_id) ON DELETE CASCADE,
        callback_url TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        delivery_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (delivery_status IN ('PENDING', 'SENT', 'FAILED_RETRYABLE', 'DEAD_LETTER')),
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `,
  },
];
