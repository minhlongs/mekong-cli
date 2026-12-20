import {
  ApprovalService,
  Governance,
  SeparationOfDutiesError,
  assertManagementScope,
  classifyRisk,
} from "@mekong/core";
import { describe, expect, it } from "vitest";
import { DUAL_ADAPTER_FACTORIES } from "./helpers/d1-mock.js";

describe("Governance (Single Fail-Closed Path)", () => {
  it("classifies risk levels deterministically and fails closed on unknown risk", () => {
    expect(classifyRisk("LOW")).toBe("SAFE");
    expect(classifyRisk("MEDIUM")).toBe("SAFE");
    expect(classifyRisk("HIGH")).toBe("REVIEW_REQUIRED");
    expect(classifyRisk("CRITICAL")).toBe("FORBIDDEN");
    expect(classifyRisk("UNKNOWN_LEVEL")).toBe("FORBIDDEN");
    expect(classifyRisk("")).toBe("FORBIDDEN");
  });

  it("restricts untrustedContext to LOW-only and blocks path traversal", () => {
    const gov = new Governance();
    expect(gov.evaluate({ riskLevel: "LOW", untrustedContext: true }).allowed).toBe(true);
    expect(gov.evaluate({ riskLevel: "MEDIUM", untrustedContext: true }).actionClass).toBe(
      "FORBIDDEN",
    );
    expect(gov.evaluate({ riskLevel: "HIGH", untrustedContext: true }).actionClass).toBe(
      "FORBIDDEN",
    );
    expect(gov.evaluate({ riskLevel: "LOW", resourcePath: "../secrets.env" }).actionClass).toBe(
      "FORBIDDEN",
    );
  });

  it("rejects mcp:invoke tokens on management scope with 403 separation_of_duties", () => {
    expect(() => assertManagementScope(["mcp:invoke"])).toThrow(SeparationOfDutiesError);
    expect(() => assertManagementScope(["vault:manage"])).not.toThrow();
  });
});

for (const factory of DUAL_ADAPTER_FACTORIES) {
  describe(`ApprovalService [${factory.name}]`, () => {
    it("enforces SoD, canonical argsDigest, fingerprint binding, and single-use consume", async () => {
      const { db, cleanup } = await factory.create();
      try {
        const approvals = new ApprovalService(db);
        const req = await approvals.requestApproval({
          owner: "t1",
          connectionId: "conn_1",
          operationId: "send_customer_message",
          args: { b: 2, a: 1 },
          fingerprint: "fp_abc123",
          requesterClientId: "agent-1",
        });

        // Self-approval MUST fail with separation_of_duties
        await expect(
          approvals.decideApproval({
            owner: "t1",
            approvalId: req.id,
            decidedByClientId: "agent-1",
            decision: "approved",
          }),
        ).rejects.toThrow(SeparationOfDutiesError);

        // Distinct human reviewer succeeds
        const decided = await approvals.decideApproval({
          owner: "t1",
          approvalId: req.id,
          decidedByClientId: "human-reviewer",
          decision: "approved",
        });
        expect(decided.status).toBe("approved");

        // Mismatched args cannot consume
        const wrongArgs = await approvals.consumeApproval({
          owner: "t1",
          approvalId: req.id,
          connectionId: "conn_1",
          operationId: "send_customer_message",
          args: { a: 1, b: 999 },
          fingerprint: "fp_abc123",
          requesterClientId: "agent-1",
        });
        expect(wrongArgs).toBeNull();

        // Canonical-equivalent args (key order reversed) consume once
        const consumed = await approvals.consumeApproval({
          owner: "t1",
          approvalId: req.id,
          connectionId: "conn_1",
          operationId: "send_customer_message",
          args: { a: 1, b: 2 },
          fingerprint: "fp_abc123",
          requesterClientId: "agent-1",
        });
        expect(consumed?.status).toBe("consumed");

        // Second consume (replay) returns null
        const replay = await approvals.consumeApproval({
          owner: "t1",
          approvalId: req.id,
          connectionId: "conn_1",
          operationId: "send_customer_message",
          args: { a: 1, b: 2 },
          fingerprint: "fp_abc123",
          requesterClientId: "agent-1",
        });
        expect(replay).toBeNull();
      } finally {
        await cleanup();
      }
    });
  });
}
