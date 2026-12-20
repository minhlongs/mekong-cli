import {
  CANONICAL_STAGES,
  EXECUTION_TRUTH_STATUSES,
  MAX_REPAIR_ATTEMPTS,
  MandateIntegrityError,
  PevRuntime,
  SOPHIA_CONTRACT_OPERATIONS,
  SophiaContractValidationError,
  SophiaExecutionContractV1,
  createSophiaOutcomeEnvelope,
} from "@mekong/core";
import { describe, expect, it } from "vitest";
import { DUAL_ADAPTER_FACTORIES } from "./helpers/d1-mock.js";

describe("PevRuntime (10 Stages, 12 Truth States, Repair Cap 3)", () => {
  it("pins 10 canonical stages, 12 truth states, and hard repair cap 3", async () => {
    expect(CANONICAL_STAGES).toHaveLength(10);
    expect(EXECUTION_TRUTH_STATUSES).toHaveLength(12);
    expect(MAX_REPAIR_ATTEMPTS).toBe(3);

    const pev = new PevRuntime();
    let calls = 0;
    const failed = await pev.run({
      goal: "always fail",
      execute: async () => {
        calls++;
        return { ok: false, exitCode: 1, output: "err" };
      },
    });
    expect(calls).toBe(4); // initial + 3 repair attempts
    expect(failed.repairAttempts).toBe(3);
    expect(failed.truthStatus).toBe("EXECUTION_FAILED");

    const sim = await pev.run({ goal: "dry run", simulated: true });
    expect(sim.truthStatus).toBe("SIMULATED");
    expect(sim.simulated).toBe(true);

    // Non-simulated run without execute callback MUST NOT fabricate VERIFIED_SUCCESS
    const noExec = await pev.run({ goal: "no callback" });
    expect(noExec.truthStatus).toBe("UNAVAILABLE");
    expect(noExec.simulated).toBe(false);

    // Explicit execute callback that succeeds and verifies returns VERIFIED_SUCCESS
    const verified = await pev.run({
      goal: "real execution",
      execute: async () => ({ ok: true, exitCode: 0, output: "done" }),
    });
    expect(verified.truthStatus).toBe("VERIFIED_SUCCESS");
    expect(verified.simulated).toBe(false);
    expect(verified.output).toBe("done");

    // Non-retryable terminalStatus (e.g. WAITING_APPROVAL) MUST NOT burn repair retries
    let approvalCalls = 0;
    const held = await pev.run({
      goal: "needs approval",
      execute: async () => {
        approvalCalls++;
        return {
          ok: false,
          exitCode: 1,
          output: '{"status":"WAITING_APPROVAL"}',
          terminalStatus: "WAITING_APPROVAL",
        };
      },
    });
    expect(approvalCalls).toBe(1);
    expect(held.repairAttempts).toBe(0);
    expect(held.truthStatus).toBe("WAITING_APPROVAL");
  });
});

for (const factory of DUAL_ADAPTER_FACTORIES) {
  describe(`SophiaExecutionContractV1 [${factory.name}]`, () => {
    it("enforces 4-axis truth rules, all 10 ops, deduplication, and HMAC mandate integrity", async () => {
      expect(SOPHIA_CONTRACT_OPERATIONS).toHaveLength(10);

      // Hard rule: simulated=true cannot claim verifiedSuccessClaimPermitted=true
      expect(() =>
        createSophiaOutcomeEnvelope({
          ticketId: "tkt_1",
          truthStatus: "SIMULATED",
          executionOutcome: "SIMULATED",
          verificationOutcome: "NOT_RUN",
          deliveryOutcome: "NOT_REQUESTED",
          businessOutcome: "NOT_EVALUATED",
          simulated: true,
          verifiedSuccessClaimPermitted: true,
        }),
      ).toThrow(SophiaContractValidationError);

      const { db, cleanup } = await factory.create();
      try {
        const sophia = new SophiaExecutionContractV1(db, {
          mandateSecret: "test_mandate_secret_at_least_32_chars",
        });

        // 1. submit_task + (sourceId, eventId) deduplication
        const first = await sophia.submit_task({
          sourceId: "sophia-prod",
          eventId: "evt_001",
          goal: "Generate invoice summary",
          costBudget: 999, // clamped by server
          callbackUrl: "https://factory.sophia.ai/callbacks/tickets",
        });
        expect(first.deduplicated).toBe(false);
        expect(first.mandate.costBudget).toBe(10.0);

        const dup = await sophia.submit_task({
          sourceId: "sophia-prod",
          eventId: "evt_001",
          goal: "Generate invoice summary",
        });
        expect(dup.deduplicated).toBe(true);
        expect(dup.ticketId).toBe(first.ticketId);

        // 2. get_ticket + 3. get_status
        const fetched = await sophia.get_ticket(first.ticketId);
        expect(fetched.ticketId).toBe(first.ticketId);
        const status0 = await sophia.get_status(first.ticketId);
        expect(status0.verifiedSuccessClaimPermitted).toBe(false);

        // 4. get_verification_evidence + 5. get_artifacts
        await sophia.recordVerification({
          ticketId: first.ticketId,
          truthStatus: "VERIFIED_SUCCESS",
          exitCode: 0,
          criteria: [{ name: "tests", passed: true }],
        });
        const evidence = await sophia.get_verification_evidence(first.ticketId);
        expect(evidence.runs).toHaveLength(1);
        const verifiedStatus = await sophia.get_status(first.ticketId);
        expect(verifiedStatus.verifiedSuccessClaimPermitted).toBe(true);

        await sophia.recordArtifact({
          ticketId: first.ticketId,
          path: "artifacts/report.json",
          sha256: "abc123",
          sizeBytes: 42,
        });
        expect((await sophia.get_artifacts(first.ticketId)).artifacts).toHaveLength(1);

        // 7. report_approval_required + 8. resume_reconcile + 9. list_durable_reports + 10. get_cost_usage
        const waiting = await sophia.report_approval_required(first.ticketId, null, "high risk");
        expect(waiting.truthStatus).toBe("WAITING_APPROVAL");

        const reconciled = await sophia.resume_reconcile(first.ticketId);
        expect(reconciled.action).toBe("unchanged");

        const reports = await sophia.list_durable_reports({ ticketId: first.ticketId });
        expect(reports).toHaveLength(1);
        expect(reports[0]!.deliveryStatus).toBe("PENDING");

        const cost = await sophia.get_cost_usage(first.ticketId);
        expect(cost.costStatus).toBe("UNKNOWN");
        expect(cost.measuredTokens).toBeNull();
        expect(cost.actualCost).toBeNull();

        // 6. request_cancel
        const cancelled = await sophia.request_cancel(first.ticketId, "operator cancel");
        expect(cancelled.truthStatus).toBe("CANCELLED");

        // Cross-tenant isolation: another owner submitting same (sourceId, eventId) gets their own ticket
        const otherTenant = await sophia.submit_task({
          owner: "tenant_b",
          sourceId: "sophia-prod",
          eventId: "evt_001",
          goal: "Tenant B isolated ticket",
          simulatedRun: true,
        });
        expect(otherTenant.deduplicated).toBe(false);
        expect(otherTenant.ticketId).not.toBe(first.ticketId);

        // Simulated ticket MUST reject VERIFIED_SUCCESS in recordVerification
        await expect(
          sophia.recordVerification({
            ticketId: otherTenant.ticketId,
            owner: "tenant_b",
            truthStatus: "VERIFIED_SUCCESS",
            exitCode: 0,
            criteria: [{ name: "tests", passed: true }],
          }),
        ).rejects.toThrow(SophiaContractValidationError);

        // Tampering mandate_json in DB MUST trigger MandateIntegrityError on read
        await db.run("UPDATE sophia_tickets SET mandate_json = ? WHERE ticket_id = ?", [
          '{"tampered":true}',
          first.ticketId,
        ]);
        await expect(sophia.get_ticket(first.ticketId)).rejects.toThrow(MandateIntegrityError);
      } finally {
        await cleanup();
      }
    });
  });
}
