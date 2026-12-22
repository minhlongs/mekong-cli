import type { SqlDatabase } from "../db/sql-database.js";
import { type SafeFetchPolicy, assertSafeDestination, safeFetch } from "../net/safe-fetch.js";
import { canonicalJson, constantTimeEqual, hmacHex } from "../vault/credential-vault.js";
import type { ExecutionTruthStatus } from "./pev-runtime.js";

export const SOPHIA_CONTRACT_VERSION = "mekong.sophia.execution_contract.v1" as const;

export const SOPHIA_CONTRACT_OPERATIONS = [
  "submit_task",
  "get_ticket",
  "get_status",
  "get_verification_evidence",
  "get_artifacts",
  "request_cancel",
  "report_approval_required",
  "resume_reconcile",
  "list_durable_reports",
  "get_cost_usage",
] as const;

export type ExecutionOutcome =
  | "PLANNED"
  | "RUNNING"
  | "SIMULATED"
  | "EXECUTED"
  | "EXECUTION_FAILED"
  | "CANCELLED"
  | "UNAVAILABLE";

export type VerificationOutcome =
  | "UNVERIFIED"
  | "VERIFIED_SUCCESS"
  | "VERIFICATION_FAILED"
  | "WAITING_APPROVAL"
  | "NOT_RUN";

export type DeliveryOutcome =
  | "NOT_REQUESTED"
  | "PENDING"
  | "SENT"
  | "FAILED_RETRYABLE"
  | "DEAD_LETTER";

export type BusinessOutcome =
  | "NOT_EVALUATED"
  | "KPI_PENDING"
  | "KPI_ATTRIBUTED"
  | "REQUIRES_EXTERNAL_ORACLE";

export type CostStatus = "MEASURED" | "ESTIMATED" | "UNKNOWN" | "BUDGET_EXCEEDED";

export class SophiaContractValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SophiaContractValidationError";
  }
}

export class MandateIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MandateIntegrityError";
  }
}

export interface ImmutableMandate {
  readonly mandateVersion: string;
  readonly policyVersion: string;
  readonly permittedCapabilities: readonly string[];
  readonly owner: string;
  readonly resourceBoundaries: readonly string[];
  readonly riskClassification: string;
  readonly costBudget: number;
  readonly retryBudget: number;
}

export interface SophiaOutcomeEnvelope {
  readonly contractVersion: typeof SOPHIA_CONTRACT_VERSION;
  readonly ticketId: string;
  readonly truthStatus: ExecutionTruthStatus;
  readonly executionOutcome: ExecutionOutcome;
  readonly verificationOutcome: VerificationOutcome;
  readonly deliveryOutcome: DeliveryOutcome;
  readonly businessOutcome: BusinessOutcome;
  readonly simulated: boolean;
  readonly verifiedSuccessClaimPermitted: boolean;
}

export interface SophiaTaskSubmissionRequest {
  readonly owner?: string;
  readonly sourceId: string;
  readonly eventId: string;
  readonly goal: string;
  readonly requester?: string;
  readonly requestedCapabilities?: readonly string[];
  readonly resourceBoundaries?: readonly string[];
  readonly costBudget?: number;
  readonly retryBudget?: number;
  readonly simulatedRun?: boolean;
  readonly idempotent?: boolean;
  readonly callbackUrl?: string;
}

export interface SophiaTicketAssignment {
  readonly ticketId: string;
  readonly owner: string;
  readonly sourceId: string;
  readonly eventId: string;
  readonly goal: string;
  readonly requester: string;
  readonly mandate: ImmutableMandate;
  readonly mandateHash: string;
  readonly deduplicated: boolean;
}

export interface SophiaCostUsage {
  readonly ticketId: string;
  readonly costStatus: CostStatus;
  readonly measuredTokens: number | null;
  readonly estimatedTokens: number | null;
  readonly actualCost: number | null;
  readonly estimatedCost: number | null;
}

export function createSophiaOutcomeEnvelope(input: {
  ticketId: string;
  truthStatus: ExecutionTruthStatus;
  executionOutcome: ExecutionOutcome;
  verificationOutcome: VerificationOutcome;
  deliveryOutcome: DeliveryOutcome;
  businessOutcome: BusinessOutcome;
  simulated: boolean;
  verifiedSuccessClaimPermitted?: boolean;
}): SophiaOutcomeEnvelope {
  const canClaimSuccess =
    input.truthStatus === "VERIFIED_SUCCESS" &&
    input.executionOutcome === "EXECUTED" &&
    input.verificationOutcome === "VERIFIED_SUCCESS" &&
    input.simulated === false;

  if (input.verifiedSuccessClaimPermitted === true && !canClaimSuccess) {
    throw new SophiaContractValidationError(
      "verifiedSuccessClaimPermitted can only be true when truthStatus=VERIFIED_SUCCESS, executionOutcome=EXECUTED, verificationOutcome=VERIFIED_SUCCESS, and simulated=false",
    );
  }

  return {
    contractVersion: SOPHIA_CONTRACT_VERSION,
    ticketId: input.ticketId,
    truthStatus: input.truthStatus,
    executionOutcome: input.executionOutcome,
    verificationOutcome: input.verificationOutcome,
    deliveryOutcome: input.deliveryOutcome,
    businessOutcome: input.businessOutcome,
    simulated: input.simulated,
    verifiedSuccessClaimPermitted: input.verifiedSuccessClaimPermitted ?? canClaimSuccess,
  };
}

export class SophiaExecutionContractV1 {
  private readonly db: SqlDatabase;
  private readonly mandateSecret: string;
  private readonly maxCostBudget: number;
  private readonly maxRetryBudget: number;
  private readonly fetchPolicy: SafeFetchPolicy;

  constructor(
    db: SqlDatabase,
    options: {
      mandateSecret: string;
      maxCostBudget?: number;
      maxRetryBudget?: number;
      fetchPolicy?: SafeFetchPolicy;
    },
  ) {
    if (!options.mandateSecret || options.mandateSecret.length < 16) {
      throw new SophiaContractValidationError(
        "SophiaExecutionContractV1 requires a mandateSecret of at least 16 characters",
      );
    }
    this.db = db;
    this.mandateSecret = options.mandateSecret;
    this.maxCostBudget = options.maxCostBudget ?? 10.0;
    this.maxRetryBudget = options.maxRetryBudget ?? 3;
    this.fetchPolicy = options.fetchPolicy ?? {};
  }

  async submit_task(req: SophiaTaskSubmissionRequest): Promise<SophiaTicketAssignment> {
    if (!req.sourceId.trim() || !req.eventId.trim() || !req.goal.trim()) {
      throw new SophiaContractValidationError("sourceId, eventId, and goal are required");
    }
    const owner = req.owner?.trim() || "local";

    const existing = await this.db.first<Record<string, unknown>>(
      "SELECT * FROM sophia_tickets WHERE owner = ? AND source_id = ? AND event_id = ?",
      [owner, req.sourceId, req.eventId],
    );
    if (existing) {
      const assignment = await this.verifyTicketRow(existing);
      return { ...assignment, deduplicated: true };
    }

    if (req.callbackUrl) {
      await assertSafeDestination(req.callbackUrl, this.fetchPolicy);
    }

    const boundaries = req.resourceBoundaries ?? ["."];
    for (const b of boundaries) {
      if (b.includes("..")) {
        throw new SophiaContractValidationError(`Invalid resource boundary: ${b}`);
      }
    }

    const rawCost = req.costBudget ?? this.maxCostBudget;
    const rawRetry = req.retryBudget ?? this.maxRetryBudget;
    const costBudget =
      Number.isFinite(rawCost) && rawCost >= 0
        ? Math.min(rawCost, this.maxCostBudget)
        : this.maxCostBudget;
    const retryBudget =
      Number.isFinite(rawRetry) && rawRetry >= 0
        ? Math.min(Math.floor(rawRetry), this.maxRetryBudget)
        : this.maxRetryBudget;

    // Zero-Trust: server clamps costBudget, retryBudget, policyVersion, mandateVersion, and pins owner
    const mandate: ImmutableMandate = {
      mandateVersion: "1.0",
      policyVersion: "v7-zero-trust",
      owner,
      permittedCapabilities: req.requestedCapabilities ?? ["goal_execute"],
      resourceBoundaries: boundaries,
      riskClassification: "MEDIUM",
      costBudget,
      retryBudget,
    };
    const mandateJson = canonicalJson(mandate);
    const mandateHash = await hmacHex(this.mandateSecret, mandateJson, "SHA-256");

    const ticketId = `tkt_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const simulated = Boolean(req.simulatedRun);
    const truthStatus: ExecutionTruthStatus = simulated ? "SIMULATED" : "PLANNED";
    const executionOutcome: ExecutionOutcome = simulated ? "SIMULATED" : "PLANNED";
    const verificationOutcome: VerificationOutcome = simulated ? "NOT_RUN" : "UNVERIFIED";
    const deliveryOutcome: DeliveryOutcome = req.callbackUrl ? "PENDING" : "NOT_REQUESTED";

    const statements: Array<{ sql: string; params: Array<string | number> }> = [
      {
        sql: `INSERT INTO sophia_tickets
         (ticket_id, owner, source_id, event_id, goal, requester, truth_status, execution_outcome, verification_outcome,
          delivery_outcome, business_outcome, simulated, mandate_json, mandate_hash, cost_status, idempotent)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'NOT_EVALUATED', ?, ?, ?, 'UNKNOWN', ?)`,
        params: [
          ticketId,
          owner,
          req.sourceId,
          req.eventId,
          req.goal,
          req.requester ?? "sophia_orchestrator",
          truthStatus,
          executionOutcome,
          verificationOutcome,
          deliveryOutcome,
          simulated ? 1 : 0,
          mandateJson,
          mandateHash,
          req.idempotent === false ? 0 : 1,
        ],
      },
    ];

    if (req.callbackUrl) {
      const outboxId = `out_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
      statements.push({
        sql: "INSERT INTO sophia_outbox (id, ticket_id, callback_url, payload_json, delivery_status) VALUES (?, ?, ?, ?, 'PENDING')",
        params: [
          outboxId,
          ticketId,
          req.callbackUrl,
          JSON.stringify({ ticketId, owner, event: "ticket_admitted", truthStatus }),
        ],
      });
    }

    try {
      await this.db.batch(statements);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/unique/i.test(msg)) {
        const raceRow = await this.db.first<Record<string, unknown>>(
          "SELECT * FROM sophia_tickets WHERE owner = ? AND source_id = ? AND event_id = ?",
          [owner, req.sourceId, req.eventId],
        );
        if (raceRow) {
          const assignment = await this.verifyTicketRow(raceRow);
          return { ...assignment, deduplicated: true };
        }
      }
      throw error;
    }

    return {
      ticketId,
      owner,
      sourceId: req.sourceId,
      eventId: req.eventId,
      goal: req.goal,
      requester: req.requester ?? "sophia_orchestrator",
      mandate,
      mandateHash,
      deduplicated: false,
    };
  }

  async get_ticket(ticketId: string, owner = "local"): Promise<SophiaTicketAssignment> {
    const row = await this.db.first<Record<string, unknown>>(
      "SELECT * FROM sophia_tickets WHERE ticket_id = ? AND owner = ?",
      [ticketId, owner],
    );
    if (!row) throw new SophiaContractValidationError(`Ticket "${ticketId}" not found`);
    return this.verifyTicketRow(row);
  }

  async get_status(ticketId: string, owner = "local"): Promise<SophiaOutcomeEnvelope> {
    const row = await this.db.first<Record<string, unknown>>(
      "SELECT * FROM sophia_tickets WHERE ticket_id = ? AND owner = ?",
      [ticketId, owner],
    );
    if (!row) throw new SophiaContractValidationError(`Ticket "${ticketId}" not found`);
    await this.verifyTicketRow(row);
    return createSophiaOutcomeEnvelope({
      ticketId: String(row.ticket_id),
      truthStatus: String(row.truth_status) as ExecutionTruthStatus,
      executionOutcome: String(row.execution_outcome) as ExecutionOutcome,
      verificationOutcome: String(row.verification_outcome) as VerificationOutcome,
      deliveryOutcome: String(row.delivery_outcome) as DeliveryOutcome,
      businessOutcome: String(row.business_outcome) as BusinessOutcome,
      simulated: Number(row.simulated) !== 0,
    });
  }

  async recordVerification(input: {
    ticketId: string;
    owner?: string;
    truthStatus: ExecutionTruthStatus;
    exitCode: number;
    criteria: readonly { name: string; passed: boolean }[];
  }): Promise<void> {
    const owner = input.owner ?? "local";
    const row = await this.db.first<Record<string, unknown>>(
      "SELECT * FROM sophia_tickets WHERE ticket_id = ? AND owner = ?",
      [input.ticketId, owner],
    );
    if (!row) throw new SophiaContractValidationError(`Ticket "${input.ticketId}" not found`);
    await this.verifyTicketRow(row);

    const isSimulated = Number(row.simulated) !== 0;
    const allCriteriaPassed = input.criteria.every((c) => c.passed === true);
    if (input.truthStatus === "VERIFIED_SUCCESS") {
      if (isSimulated || input.exitCode !== 0 || !allCriteriaPassed) {
        throw new SophiaContractValidationError(
          "Cannot record VERIFIED_SUCCESS for a simulated ticket, non-zero exitCode, or failed acceptance criteria",
        );
      }
    }

    const executionOutcome: ExecutionOutcome = isSimulated
      ? "SIMULATED"
      : input.exitCode === 0
        ? "EXECUTED"
        : "EXECUTION_FAILED";
    const verificationOutcome: VerificationOutcome =
      input.truthStatus === "VERIFIED_SUCCESS"
        ? "VERIFIED_SUCCESS"
        : input.truthStatus === "WAITING_APPROVAL"
          ? "WAITING_APPROVAL"
          : "VERIFICATION_FAILED";

    const id = `ver_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    await this.db.batch([
      {
        sql: "INSERT INTO sophia_verification_runs (id, ticket_id, truth_status, exit_code, criteria_json) VALUES (?, ?, ?, ?, ?)",
        params: [
          id,
          input.ticketId,
          input.truthStatus,
          input.exitCode,
          JSON.stringify(input.criteria),
        ],
      },
      {
        sql: `UPDATE sophia_tickets
              SET truth_status = ?, execution_outcome = ?, verification_outcome = ?, updated_at = datetime('now')
              WHERE ticket_id = ? AND owner = ?`,
        params: [input.truthStatus, executionOutcome, verificationOutcome, input.ticketId, owner],
      },
    ]);
  }

  async get_verification_evidence(
    ticketId: string,
    owner = "local",
  ): Promise<{
    ticketId: string;
    runs: Array<{
      id: string;
      truthStatus: string;
      exitCode: number | null;
      criteria: unknown[];
    }>;
  }> {
    await this.get_ticket(ticketId, owner);
    const rows = await this.db.query<Record<string, unknown>>(
      "SELECT * FROM sophia_verification_runs WHERE ticket_id = ? ORDER BY created_at DESC",
      [ticketId],
    );
    return {
      ticketId,
      runs: rows.map((r) => ({
        id: String(r.id),
        truthStatus: String(r.truth_status),
        exitCode: r.exit_code === null ? null : Number(r.exit_code),
        criteria: JSON.parse(String(r.criteria_json ?? "[]")) as unknown[],
      })),
    };
  }

  async recordArtifact(input: {
    ticketId: string;
    owner?: string;
    path: string;
    sha256: string;
    sizeBytes: number;
  }): Promise<void> {
    await this.get_ticket(input.ticketId, input.owner ?? "local");
    const id = `art_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    await this.db.run(
      "INSERT INTO sophia_artifacts (id, ticket_id, path, sha256, size_bytes) VALUES (?, ?, ?, ?, ?)",
      [id, input.ticketId, input.path, input.sha256, input.sizeBytes],
    );
  }

  async get_artifacts(
    ticketId: string,
    owner = "local",
  ): Promise<{
    ticketId: string;
    artifacts: Array<{ id: string; path: string; sha256: string; sizeBytes: number }>;
  }> {
    await this.get_ticket(ticketId, owner);
    const rows = await this.db.query<Record<string, unknown>>(
      "SELECT * FROM sophia_artifacts WHERE ticket_id = ? ORDER BY created_at ASC",
      [ticketId],
    );
    return {
      ticketId,
      artifacts: rows.map((r) => ({
        id: String(r.id),
        path: String(r.path),
        sha256: String(r.sha256),
        sizeBytes: Number(r.size_bytes),
      })),
    };
  }

  async request_cancel(
    ticketId: string,
    reason: string,
    owner = "local",
  ): Promise<SophiaOutcomeEnvelope> {
    await this.db.run(
      `UPDATE sophia_tickets
       SET truth_status = 'CANCELLED', execution_outcome = 'CANCELLED', updated_at = datetime('now')
       WHERE ticket_id = ? AND owner = ?`,
      [ticketId, owner],
    );
    void reason;
    return this.get_status(ticketId, owner);
  }

  async report_approval_required(
    ticketId: string,
    _taskId: string | null,
    _reason: string,
    owner = "local",
  ): Promise<SophiaOutcomeEnvelope> {
    await this.db.run(
      `UPDATE sophia_tickets
       SET truth_status = 'WAITING_APPROVAL', verification_outcome = 'WAITING_APPROVAL', updated_at = datetime('now')
       WHERE ticket_id = ? AND owner = ?`,
      [ticketId, owner],
    );
    return this.get_status(ticketId, owner);
  }

  async resume_reconcile(
    ticketId: string,
    nowIso = new Date().toISOString(),
    owner = "local",
  ): Promise<{
    ticketId: string;
    action: "requeued" | "blocked_waiting_approval" | "unchanged";
    truthStatus: ExecutionTruthStatus;
  }> {
    const row = await this.db.first<Record<string, unknown>>(
      "SELECT truth_status, lease_expires_at, idempotent FROM sophia_tickets WHERE ticket_id = ? AND owner = ?",
      [ticketId, owner],
    );
    if (!row) throw new SophiaContractValidationError(`Ticket "${ticketId}" not found`);
    const expired =
      row.lease_expires_at !== null &&
      row.lease_expires_at !== undefined &&
      String(row.lease_expires_at) <= nowIso;

    if (String(row.truth_status) === "RUNNING" && expired) {
      const isIdempotent = Number(row.idempotent) !== 0;
      const nextStatus: ExecutionTruthStatus = isIdempotent ? "QUEUED" : "WAITING_APPROVAL";
      const nextVerification: VerificationOutcome = isIdempotent
        ? "UNVERIFIED"
        : "WAITING_APPROVAL";
      // Atomic CAS update prevents overwriting concurrent VERIFIED_SUCCESS
      const res = await this.db.run(
        `UPDATE sophia_tickets
         SET truth_status = ?, verification_outcome = ?, lease_expires_at = NULL, updated_at = datetime('now')
         WHERE ticket_id = ? AND owner = ? AND truth_status = 'RUNNING' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?`,
        [nextStatus, nextVerification, ticketId, owner, nowIso],
      );
      if (res.changes === 1) {
        return {
          ticketId,
          action: isIdempotent ? "requeued" : "blocked_waiting_approval",
          truthStatus: nextStatus,
        };
      }
    }

    const latest = await this.db.first<{ truth_status: string }>(
      "SELECT truth_status FROM sophia_tickets WHERE ticket_id = ? AND owner = ?",
      [ticketId, owner],
    );
    return {
      ticketId,
      action: "unchanged",
      truthStatus: String(latest?.truth_status ?? row.truth_status) as ExecutionTruthStatus,
    };
  }

  async dispatch_pending_reports(
    options: { owner?: string; limit?: number; maxAttempts?: number } = {},
  ): Promise<{ processed: number; sent: number; failedRetryable: number; deadLettered: number }> {
    const limit = Math.max(1, Math.floor(options.limit ?? 50));
    const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? 3));

    const clauses: string[] = [
      "o.delivery_status IN ('PENDING', 'FAILED_RETRYABLE')",
      "TRIM(o.callback_url) != ''",
    ];
    const params: Array<string | number> = [];
    if (options.owner) {
      clauses.push("t.owner = ?");
      params.push(options.owner);
    }
    params.push(limit);

    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT o.id, o.ticket_id, o.callback_url, o.payload_json, o.attempts, t.owner
       FROM sophia_outbox o
       JOIN sophia_tickets t ON t.ticket_id = o.ticket_id
       WHERE ${clauses.join(" AND ")}
       ORDER BY o.created_at ASC
       LIMIT ?`,
      params,
    );

    let processed = 0;
    let sent = 0;
    let failedRetryable = 0;
    let deadLettered = 0;

    for (const row of rows) {
      const outboxId = String(row.id);
      const ticketId = String(row.ticket_id);
      const rowOwner = String(row.owner ?? "local");
      const callbackUrl = String(row.callback_url).trim();
      if (!callbackUrl) continue;

      const rawPayload = String(row.payload_json ?? "{}");
      let bodyStr = rawPayload;
      try {
        bodyStr = canonicalJson(JSON.parse(rawPayload));
      } catch {
        // Preserve raw payload string if not valid JSON
      }

      const currentAttempts = Number(row.attempts ?? 0);
      const nextAttempts = currentAttempts + 1;
      const signature = await hmacHex(this.mandateSecret, bodyStr, "SHA-256");

      processed++;
      let succeeded = false;
      let errorMsg: string | null = null;

      try {
        const response = await safeFetch(
          callbackUrl,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-sophia-signature": signature,
            },
            body: bodyStr,
          },
          this.fetchPolicy,
        );
        await response.body?.cancel().catch(() => undefined);
        if (response.ok) {
          succeeded = true;
        } else {
          errorMsg = `HTTP ${response.status}`;
        }
      } catch (err) {
        errorMsg = err instanceof Error ? err.message : String(err);
      }

      if (succeeded) {
        await this.db.batch([
          {
            sql: `UPDATE sophia_outbox
                  SET delivery_status = 'SENT', attempts = ?, last_error = NULL, updated_at = datetime('now')
                  WHERE id = ?`,
            params: [nextAttempts, outboxId],
          },
          {
            sql: `UPDATE sophia_tickets
                  SET delivery_outcome = 'SENT', updated_at = datetime('now')
                  WHERE ticket_id = ? AND owner = ?`,
            params: [ticketId, rowOwner],
          },
        ]);
        sent++;
      } else {
        const nextStatus: DeliveryOutcome =
          nextAttempts >= maxAttempts ? "DEAD_LETTER" : "FAILED_RETRYABLE";
        await this.db.batch([
          {
            sql: `UPDATE sophia_outbox
                  SET delivery_status = ?, attempts = ?, last_error = ?, updated_at = datetime('now')
                  WHERE id = ?`,
            params: [nextStatus, nextAttempts, errorMsg ?? "delivery_failed", outboxId],
          },
          {
            sql: `UPDATE sophia_tickets
                  SET delivery_outcome = ?, updated_at = datetime('now')
                  WHERE ticket_id = ? AND owner = ?`,
            params: [nextStatus, ticketId, rowOwner],
          },
        ]);
        if (nextStatus === "DEAD_LETTER") {
          deadLettered++;
        } else {
          failedRetryable++;
        }
      }
    }

    return { processed, sent, failedRetryable, deadLettered };
  }

  async list_durable_reports(
    filter: {
      owner?: string;
      ticketId?: string;
      deliveryStatus?: DeliveryOutcome;
    } = {},
  ): Promise<
    Array<{
      id: string;
      ticketId: string;
      callbackUrl: string;
      deliveryStatus: DeliveryOutcome;
      attempts: number;
    }>
  > {
    const owner = filter.owner ?? "local";
    const clauses: string[] = ["t.owner = ?"];
    const params: string[] = [owner];
    if (filter.ticketId) {
      clauses.push("o.ticket_id = ?");
      params.push(filter.ticketId);
    }
    if (filter.deliveryStatus) {
      clauses.push("o.delivery_status = ?");
      params.push(filter.deliveryStatus);
    }
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT o.* FROM sophia_outbox o
       JOIN sophia_tickets t ON t.ticket_id = o.ticket_id
       WHERE ${clauses.join(" AND ")}
       ORDER BY o.created_at DESC`,
      params,
    );
    return rows.map((r) => ({
      id: String(r.id),
      ticketId: String(r.ticket_id),
      callbackUrl: String(r.callback_url),
      deliveryStatus: String(r.delivery_status) as DeliveryOutcome,
      attempts: Number(r.attempts),
    }));
  }

  async get_cost_usage(ticketId: string, owner = "local"): Promise<SophiaCostUsage> {
    const row = await this.db.first<Record<string, unknown>>(
      "SELECT ticket_id, cost_status, measured_tokens, estimated_tokens, actual_cost, estimated_cost FROM sophia_tickets WHERE ticket_id = ? AND owner = ?",
      [ticketId, owner],
    );
    if (!row) throw new SophiaContractValidationError(`Ticket "${ticketId}" not found`);
    // Never fabricate 0 for unmeasured usage — return null when absent
    return {
      ticketId: String(row.ticket_id),
      costStatus: String(row.cost_status) as CostStatus,
      measuredTokens:
        row.measured_tokens === null || row.measured_tokens === undefined
          ? null
          : Number(row.measured_tokens),
      estimatedTokens:
        row.estimated_tokens === null || row.estimated_tokens === undefined
          ? null
          : Number(row.estimated_tokens),
      actualCost:
        row.actual_cost === null || row.actual_cost === undefined ? null : Number(row.actual_cost),
      estimatedCost:
        row.estimated_cost === null || row.estimated_cost === undefined
          ? null
          : Number(row.estimated_cost),
    };
  }

  private async verifyTicketRow(row: Record<string, unknown>): Promise<SophiaTicketAssignment> {
    const mandateJson = String(row.mandate_json);
    const storedHash = String(row.mandate_hash);
    const expectedHash = await hmacHex(this.mandateSecret, mandateJson, "SHA-256");
    if (!constantTimeEqual(storedHash, expectedHash)) {
      throw new MandateIntegrityError(
        `Mandate HMAC verification failed for ticket "${String(row.ticket_id)}"`,
      );
    }
    return {
      ticketId: String(row.ticket_id),
      owner: String(row.owner ?? "local"),
      sourceId: String(row.source_id),
      eventId: String(row.event_id),
      goal: String(row.goal),
      requester: String(row.requester),
      mandate: JSON.parse(mandateJson) as ImmutableMandate,
      mandateHash: storedHash,
      deduplicated: false,
    };
  }
}
