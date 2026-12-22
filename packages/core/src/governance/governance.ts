import type { SqlDatabase } from "../db/sql-database.js";
import type { RiskLevel } from "../vault/importers.js";

export type ActionClass = "SAFE" | "REVIEW_REQUIRED" | "FORBIDDEN";
export type TokenScope = "mcp:invoke" | "vault:manage" | "approval:decide" | "admin";

export interface GovernanceEvaluationInput {
  readonly riskLevel: string;
  readonly untrustedContext?: boolean;
  readonly capabilityId?: string;
  readonly allowedCapabilities?: readonly string[];
  readonly resourcePath?: string;
  readonly allowedBoundaries?: readonly string[];
}

export interface GovernanceDecision {
  readonly actionClass: ActionClass;
  readonly allowed: boolean;
  readonly requiresApproval: boolean;
  readonly reason: string;
}

export class SeparationOfDutiesError extends Error {
  readonly code = "separation_of_duties" as const;
  readonly status = 403 as const;

  constructor(message: string) {
    super(message);
    this.name = "SeparationOfDutiesError";
  }
}

const RISK_MAP: Readonly<Record<RiskLevel, ActionClass>> = {
  LOW: "SAFE",
  MEDIUM: "SAFE",
  HIGH: "REVIEW_REQUIRED",
  CRITICAL: "FORBIDDEN",
};

export function classifyRisk(riskLevel: string): ActionClass {
  const upper = riskLevel.trim().toUpperCase() as RiskLevel;
  return RISK_MAP[upper] ?? "FORBIDDEN";
}

export function assertManagementScope(scopes: readonly TokenScope[]): void {
  const hasManage = scopes.includes("vault:manage") || scopes.includes("admin");
  if (!hasManage) {
    throw new SeparationOfDutiesError(
      "Invoker tokens (mcp:invoke) are forbidden from vault management or approval mutations",
    );
  }
}

export function assertApprovalDecideScope(scopes: readonly TokenScope[]): void {
  const hasDecide = scopes.includes("approval:decide") || scopes.includes("admin");
  if (!hasDecide) {
    throw new SeparationOfDutiesError("Token lacks approval:decide scope (separation_of_duties)");
  }
}

export class Governance {
  private readonly db?: SqlDatabase;

  constructor(db?: SqlDatabase) {
    this.db = db;
  }

  evaluate(input: GovernanceEvaluationInput): GovernanceDecision {
    const normalizedRisk = input.riskLevel.trim().toUpperCase();
    const actionClass = classifyRisk(normalizedRisk);

    if (input.resourcePath) {
      if (input.resourcePath.includes("..")) {
        return {
          actionClass: "FORBIDDEN",
          allowed: false,
          requiresApproval: false,
          reason: "path_traversal_denied",
        };
      }
      if (input.allowedBoundaries && input.allowedBoundaries.length > 0) {
        const withinBoundary = input.allowedBoundaries.some(
          (b) => b === "." || input.resourcePath === b || input.resourcePath!.startsWith(`${b}/`),
        );
        if (!withinBoundary) {
          return {
            actionClass: "FORBIDDEN",
            allowed: false,
            requiresApproval: false,
            reason: "outside_resource_boundary",
          };
        }
      }
    }

    if (
      input.capabilityId &&
      input.allowedCapabilities &&
      input.allowedCapabilities.length > 0 &&
      !input.allowedCapabilities.includes("*") &&
      !input.allowedCapabilities.includes(input.capabilityId)
    ) {
      return {
        actionClass: "FORBIDDEN",
        allowed: false,
        requiresApproval: false,
        reason: "capability_not_permitted",
      };
    }

    if (input.untrustedContext === true && normalizedRisk !== "LOW") {
      return {
        actionClass: "FORBIDDEN",
        allowed: false,
        requiresApproval: false,
        reason: "untrusted_context_low_only",
      };
    }

    if (actionClass === "FORBIDDEN") {
      return {
        actionClass,
        allowed: false,
        requiresApproval: false,
        reason: "risk_forbidden_fail_closed",
      };
    }

    if (actionClass === "REVIEW_REQUIRED") {
      return {
        actionClass,
        allowed: false,
        requiresApproval: true,
        reason: "waiting_approval",
      };
    }

    return {
      actionClass: "SAFE",
      allowed: true,
      requiresApproval: false,
      reason: normalizedRisk === "MEDIUM" ? "safe_audited" : "safe",
    };
  }

  async recordAudit(entry: {
    owner: string;
    actor: string;
    action: string;
    riskLevel: string;
    decision: string;
    detail?: Record<string, unknown>;
  }): Promise<void> {
    if (!this.db) return;
    await this.db.run(
      "INSERT INTO audit_log (owner, actor, action, risk_level, decision, detail_json) VALUES (?, ?, ?, ?, ?, ?)",
      [
        entry.owner,
        entry.actor,
        entry.action,
        entry.riskLevel,
        entry.decision,
        JSON.stringify(entry.detail ?? {}),
      ],
    );
  }
}
