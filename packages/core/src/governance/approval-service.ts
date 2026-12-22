import type { SqlDatabase } from "../db/sql-database.js";
import { canonicalJson, sha256Hex } from "../vault/credential-vault.js";
import { SeparationOfDutiesError } from "./governance.js";

export type ApprovalStatus = "pending" | "approved" | "denied" | "consumed" | "expired";

export interface ApprovalRecord {
  readonly id: string;
  readonly owner: string;
  readonly connectionId: string;
  readonly operationId: string;
  readonly argsDigest: string;
  readonly fingerprint: string;
  readonly requesterClientId: string;
  readonly decidedByClientId: string | null;
  readonly status: ApprovalStatus;
  readonly reason: string;
  readonly expiresAt: string;
  readonly createdAt: string;
}

export async function computeArgsDigest(args: Record<string, unknown>): Promise<string> {
  return sha256Hex(canonicalJson(args));
}

export class ApprovalService {
  private readonly db: SqlDatabase;

  constructor(db: SqlDatabase) {
    this.db = db;
  }

  async requestApproval(input: {
    owner: string;
    connectionId: string;
    operationId: string;
    args: Record<string, unknown>;
    fingerprint: string;
    requesterClientId: string;
    reason?: string;
    ttlSeconds?: number;
  }): Promise<ApprovalRecord> {
    const id = `apr_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
    const argsDigest = await computeArgsDigest(input.args);
    const ttl = input.ttlSeconds ?? 900;
    const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();

    await this.db.run(
      `INSERT INTO approvals
       (id, owner, connection_id, operation_id, args_digest, fingerprint, requester_client_id, status, reason, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      [
        id,
        input.owner,
        input.connectionId,
        input.operationId,
        argsDigest,
        input.fingerprint,
        input.requesterClientId,
        input.reason ?? "",
        expiresAt,
      ],
    );

    return (await this.getApproval(input.owner, id))!;
  }

  async decideApproval(input: {
    owner: string;
    approvalId: string;
    decidedByClientId: string;
    decision: "approved" | "denied";
    reason?: string;
  }): Promise<ApprovalRecord> {
    const existing = await this.getApproval(input.owner, input.approvalId);
    if (!existing) {
      throw new Error(`Approval "${input.approvalId}" not found`);
    }
    if (existing.requesterClientId === input.decidedByClientId) {
      throw new SeparationOfDutiesError(
        "Requester cannot decide their own approval (requesterClientId === decidedByClientId)",
      );
    }
    if (existing.status !== "pending") {
      throw new Error(`Approval "${input.approvalId}" is not pending (status=${existing.status})`);
    }
    if (existing.expiresAt <= new Date().toISOString()) {
      await this.db.run("UPDATE approvals SET status = 'expired' WHERE id = ? AND owner = ?", [
        input.approvalId,
        input.owner,
      ]);
      throw new Error(`Approval "${input.approvalId}" has expired`);
    }

    const res = await this.db.run(
      `UPDATE approvals
       SET status = ?, decided_by_client_id = ?, reason = COALESCE(NULLIF(?, ''), reason), decided_at = datetime('now')
       WHERE id = ? AND owner = ? AND status = 'pending' AND requester_client_id != ?`,
      [
        input.decision,
        input.decidedByClientId,
        input.reason ?? "",
        input.approvalId,
        input.owner,
        input.decidedByClientId,
      ],
    );
    if (res.changes !== 1) {
      throw new SeparationOfDutiesError("Approval could not be decided (SoD or concurrent update)");
    }

    return (await this.getApproval(input.owner, input.approvalId))!;
  }

  /**
   * Atomically consumes a single-use approved token bound to exact (argsDigest, fingerprint)
   * and distinct requester/decider. Returns the consumed record or null if none is valid.
   */
  async consumeApproval(input: {
    owner: string;
    approvalId: string;
    connectionId: string;
    operationId: string;
    args: Record<string, unknown>;
    fingerprint: string;
    requesterClientId: string;
  }): Promise<ApprovalRecord | null> {
    const argsDigest = await computeArgsDigest(input.args);
    const nowIso = new Date().toISOString();

    const row = await this.db.first<Record<string, unknown>>(
      `UPDATE approvals
       SET status = 'consumed', consumed_at = datetime('now')
       WHERE id = ?
         AND owner = ?
         AND connection_id = ?
         AND operation_id = ?
         AND args_digest = ?
         AND fingerprint = ?
         AND requester_client_id = ?
         AND status = 'approved'
         AND decided_by_client_id IS NOT NULL
         AND decided_by_client_id != requester_client_id
         AND decided_by_client_id != ?
         AND expires_at > ?
       RETURNING *`,
      [
        input.approvalId,
        input.owner,
        input.connectionId,
        input.operationId,
        argsDigest,
        input.fingerprint,
        input.requesterClientId,
        input.requesterClientId,
        nowIso,
      ],
    );

    return row ? mapApproval(row) : null;
  }

  async getApproval(owner: string, id: string): Promise<ApprovalRecord | null> {
    const row = await this.db.first<Record<string, unknown>>(
      "SELECT * FROM approvals WHERE owner = ? AND id = ?",
      [owner, id],
    );
    return row ? mapApproval(row) : null;
  }

  async listApprovals(owner: string, status?: ApprovalStatus): Promise<ApprovalRecord[]> {
    const rows = status
      ? await this.db.query<Record<string, unknown>>(
          "SELECT * FROM approvals WHERE owner = ? AND status = ? ORDER BY created_at DESC",
          [owner, status],
        )
      : await this.db.query<Record<string, unknown>>(
          "SELECT * FROM approvals WHERE owner = ? ORDER BY created_at DESC",
          [owner],
        );
    return rows.map(mapApproval);
  }
}

function mapApproval(row: Record<string, unknown>): ApprovalRecord {
  return {
    id: String(row.id),
    owner: String(row.owner),
    connectionId: String(row.connection_id),
    operationId: String(row.operation_id),
    argsDigest: String(row.args_digest),
    fingerprint: String(row.fingerprint),
    requesterClientId: String(row.requester_client_id),
    decidedByClientId:
      row.decided_by_client_id === null || row.decided_by_client_id === undefined
        ? null
        : String(row.decided_by_client_id),
    status: String(row.status) as ApprovalStatus,
    reason: String(row.reason ?? ""),
    expiresAt: String(row.expires_at),
    createdAt: String(row.created_at),
  };
}
