import { Governance } from "../governance/governance.js";

export const CANONICAL_STAGES = [
  "GOAL",
  "CONTEXT",
  "PLAN",
  "DELEGATE",
  "EXECUTE",
  "OBSERVE",
  "VERIFY",
  "REPAIR",
  "REMEMBER",
  "COMMIT",
] as const;

export type PevStage = (typeof CANONICAL_STAGES)[number];

export const EXECUTION_TRUTH_STATUSES = [
  "PLANNED",
  "SIMULATED",
  "QUEUED",
  "RUNNING",
  "WAITING_APPROVAL",
  "RETRY_WAIT",
  "VERIFIED_SUCCESS",
  "EXECUTION_FAILED",
  "VERIFICATION_FAILED",
  "BLOCKED",
  "CANCELLED",
  "UNAVAILABLE",
] as const;

export type ExecutionTruthStatus = (typeof EXECUTION_TRUTH_STATUSES)[number];

export const MAX_REPAIR_ATTEMPTS = 3;

export interface PevStepResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly output: string;
  readonly terminalStatus?: "WAITING_APPROVAL" | "BLOCKED";
}

export interface PevRunInput {
  readonly goal: string;
  readonly context?: Record<string, unknown>;
  readonly riskLevel?: string;
  readonly untrustedContext?: boolean;
  readonly simulated?: boolean;
  readonly execute?: (attempt: number) => Promise<PevStepResult>;
  readonly verify?: (execResult: PevStepResult) => Promise<{ passed: boolean; reason: string }>;
}

export interface PevRunResult {
  readonly missionId: string;
  readonly goal: string;
  readonly stagesExecuted: readonly PevStage[];
  readonly truthStatus: ExecutionTruthStatus;
  readonly simulated: boolean;
  readonly repairAttempts: number;
  readonly output: string;
  readonly commitKind: "runtime_state_commit" | "git_commit";
}

export class PevRuntime {
  private readonly governance: Governance;
  private readonly memory = new Map<string, string>();

  constructor(governance: Governance = new Governance()) {
    this.governance = governance;
  }

  async run(input: PevRunInput): Promise<PevRunResult> {
    const missionId = `msn_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const stages: PevStage[] = ["GOAL", "CONTEXT", "PLAN", "DELEGATE"];

    const decision = this.governance.evaluate({
      riskLevel: input.riskLevel ?? "LOW",
      untrustedContext: input.untrustedContext,
    });

    if (decision.actionClass === "FORBIDDEN") {
      return {
        missionId,
        goal: input.goal,
        stagesExecuted: stages,
        truthStatus: "BLOCKED",
        simulated: Boolean(input.simulated),
        repairAttempts: 0,
        output: `Blocked by governance: ${decision.reason}`,
        commitKind: "runtime_state_commit",
      };
    }

    if (decision.requiresApproval) {
      return {
        missionId,
        goal: input.goal,
        stagesExecuted: stages,
        truthStatus: "WAITING_APPROVAL",
        simulated: Boolean(input.simulated),
        repairAttempts: 0,
        output: "Waiting for human approval",
        commitKind: "runtime_state_commit",
      };
    }

    if (input.simulated) {
      stages.push("EXECUTE", "OBSERVE", "REMEMBER", "COMMIT");
      this.memory.set(missionId, `simulated:${input.goal}`);
      return {
        missionId,
        goal: input.goal,
        stagesExecuted: stages,
        truthStatus: "SIMULATED",
        simulated: true,
        repairAttempts: 0,
        output: "Simulated dry-run completed (never VERIFIED_SUCCESS)",
        commitKind: "runtime_state_commit",
      };
    }

    if (!input.execute) {
      return {
        missionId,
        goal: input.goal,
        stagesExecuted: stages,
        truthStatus: "UNAVAILABLE",
        simulated: false,
        repairAttempts: 0,
        output:
          "No execute callback provided; VERIFIED_SUCCESS requires real execution and verification",
        commitKind: "runtime_state_commit",
      };
    }

    const execFn = input.execute;
    const verifyFn =
      input.verify ??
      (async (res: PevStepResult) => ({
        passed: res.ok && res.exitCode === 0,
        reason: res.ok ? "exit_code_zero" : `exit_code_${res.exitCode}`,
      }));

    let repairAttempts = 0;
    let lastExec: PevStepResult = { ok: false, exitCode: 1, output: "" };
    let verified = false;
    let terminalStatus: "WAITING_APPROVAL" | "BLOCKED" | undefined;

    for (let attempt = 0; attempt <= MAX_REPAIR_ATTEMPTS; attempt++) {
      stages.push("EXECUTE");
      lastExec = await execFn(attempt);
      stages.push("OBSERVE");
      if (lastExec.terminalStatus) {
        terminalStatus = lastExec.terminalStatus;
        break;
      }
      stages.push("VERIFY");
      const check = await verifyFn(lastExec);
      if (check.passed && lastExec.ok) {
        verified = true;
        break;
      }
      if (attempt < MAX_REPAIR_ATTEMPTS) {
        repairAttempts++;
        stages.push("REPAIR");
      }
    }

    stages.push("REMEMBER");
    this.memory.set(missionId, lastExec.output);
    stages.push("COMMIT");

    const truthStatus: ExecutionTruthStatus =
      terminalStatus ??
      (verified ? "VERIFIED_SUCCESS" : lastExec.ok ? "VERIFICATION_FAILED" : "EXECUTION_FAILED");

    return {
      missionId,
      goal: input.goal,
      stagesExecuted: stages,
      truthStatus,
      simulated: false,
      repairAttempts,
      output: lastExec.output,
      commitKind: "runtime_state_commit",
    };
  }

  getRemembered(missionId: string): string | undefined {
    return this.memory.get(missionId);
  }
}
