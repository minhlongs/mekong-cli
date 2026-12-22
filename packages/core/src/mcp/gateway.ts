import type { ApprovalService } from "../governance/approval-service.js";
import type { Governance } from "../governance/governance.js";
import type { ApiVault } from "../vault/api-vault.js";
import { CredentialError } from "../vault/credential-vault.js";
import { bm25Search } from "./bm25.js";

export interface McpToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface McpCallerContext {
  readonly owner: string;
  readonly clientId: string;
  readonly profile?: string;
  readonly untrustedContext?: boolean;
}

const FORBIDDEN_CREDENTIAL_KEYS = new Set([
  "authorization",
  "apikey",
  "api_key",
  "api-key",
  "x-api-key",
  "x-auth-token",
  "secret",
  "secret-key",
  "secret_key",
  "token",
  "password",
  "credential",
  "credentials",
  "access_token",
  "access-token",
  "bearer",
  "cookie",
]);

function assertNoCredentialsInArgs(args: unknown): void {
  if (!args || typeof args !== "object") return;
  if (Array.isArray(args)) {
    for (const item of args) assertNoCredentialsInArgs(item);
    return;
  }
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    if (FORBIDDEN_CREDENTIAL_KEYS.has(k.toLowerCase())) {
      throw new CredentialError(
        "credential_not_accepted",
        `Credential field "${k}" is rejected over MCP; bind credentials out-of-band via vault`,
      );
    }
    assertNoCredentialsInArgs(v);
  }
}

export const COMPACT_META_TOOLS: readonly McpToolDescriptor[] = [
  {
    name: "mcp_list_servers",
    description: "List configured vault connections (mcp or rest) filtered by tag/profile.",
    inputSchema: {
      type: "object",
      properties: { tag: { type: "string" } },
    },
  },
  {
    name: "mcp_search_tools",
    description: "BM25 search across approved operations (top 5) with optional tag/profile filter.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        tag: { type: "string" },
        limit: { type: "number" },
      },
      required: ["query"],
    },
  },
  {
    name: "mcp_get_tool",
    description: "Fetch full parameter schema and risk metadata for one operation on demand.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
  },
  {
    name: "mcp_call_tool",
    description: "Invoke an approved operation through Governance, ApprovalService, and safeFetch.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        arguments: { type: "object" },
        approvalId: { type: "string" },
      },
      required: ["name"],
    },
  },
];

export class CompactMcpGateway {
  private readonly vault: ApiVault;
  private readonly governance: Governance;
  private readonly approvals: ApprovalService;

  constructor(vault: ApiVault, governance: Governance, approvals: ApprovalService) {
    this.vault = vault;
    this.governance = governance;
    this.approvals = approvals;
  }

  listTools(): readonly McpToolDescriptor[] {
    return COMPACT_META_TOOLS;
  }

  async callTool(
    toolName: string,
    rawArgs: Record<string, unknown>,
    ctx: McpCallerContext,
  ): Promise<unknown> {
    assertNoCredentialsInArgs(rawArgs);

    switch (toolName) {
      case "mcp_list_servers": {
        const tag = typeof rawArgs.tag === "string" ? rawArgs.tag : ctx.profile;
        const connections = await this.vault.listConnections(ctx.owner, tag);
        return {
          servers: connections.map((c) => ({
            id: c.id,
            name: c.name,
            kind: c.kind,
            tags: c.tags,
          })),
        };
      }

      case "mcp_search_tools": {
        const query = typeof rawArgs.query === "string" ? rawArgs.query : "";
        const tag = typeof rawArgs.tag === "string" ? rawArgs.tag : ctx.profile;
        const limit =
          typeof rawArgs.limit === "number" && rawArgs.limit > 0 ? Math.min(rawArgs.limit, 5) : 5;
        const ops = await this.vault.listOperations(ctx.owner, { tag, includeQuarantined: false });
        const docs = ops.map((op) => ({
          id: op.name,
          text: `${op.name} ${op.description} ${op.method} ${op.pathTemplate} ${op.tags.join(" ")}`,
          tags: op.tags,
          op,
        }));
        const hits = bm25Search(docs, query, { limit, tag });
        return {
          tools: hits.map((h) => ({
            name: h.item.op.name,
            description: h.item.op.description,
            riskLevel: h.item.op.riskLevel,
            mode: h.item.op.mode,
            tags: h.item.op.tags,
            score: Number(h.score.toFixed(4)),
          })),
        };
      }

      case "mcp_get_tool": {
        const name = typeof rawArgs.name === "string" ? rawArgs.name : "";
        const op = await this.vault.findOperation(ctx.owner, name);
        if (!op || op.quarantined) {
          throw new Error(`Approved operation "${name}" not found`);
        }
        return {
          name: op.name,
          connection: op.connectionName,
          method: op.method,
          pathTemplate: op.pathTemplate,
          riskLevel: op.riskLevel,
          mode: op.mode,
          paramsSchema: op.paramsSchema,
          tags: op.tags,
        };
      }

      case "mcp_call_tool": {
        const name = typeof rawArgs.name === "string" ? rawArgs.name : "";
        const callArgs =
          rawArgs.arguments && typeof rawArgs.arguments === "object"
            ? (rawArgs.arguments as Record<string, unknown>)
            : {};
        const approvalId = typeof rawArgs.approvalId === "string" ? rawArgs.approvalId : undefined;

        const op = await this.vault.findOperation(ctx.owner, name);
        if (!op) throw new Error(`Operation "${name}" not found`);
        if (op.quarantined) {
          return {
            status: "BLOCKED",
            reason: "operation_quarantined",
            operation: op.name,
          };
        }
        if (op.mode === "deny") {
          return {
            status: "BLOCKED",
            reason: "operation_denied_by_policy",
            operation: op.name,
          };
        }

        const govDecision = this.governance.evaluate({
          riskLevel: op.riskLevel,
          untrustedContext: ctx.untrustedContext,
        });

        if (govDecision.actionClass === "FORBIDDEN") {
          return {
            status: "BLOCKED",
            reason: govDecision.reason,
            operation: op.name,
          };
        }

        const needsApproval = govDecision.requiresApproval || op.mode === "ask";
        if (needsApproval) {
          if (!approvalId) {
            const pending = await this.approvals.requestApproval({
              owner: ctx.owner,
              connectionId: op.connectionId,
              operationId: op.operationId,
              args: callArgs,
              fingerprint: op.fingerprint,
              requesterClientId: ctx.clientId,
              reason: `Tool invocation ${op.name}`,
            });
            return {
              status: "WAITING_APPROVAL",
              approvalId: pending.id,
              operation: op.name,
            };
          }

          const consumed = await this.approvals.consumeApproval({
            owner: ctx.owner,
            approvalId,
            connectionId: op.connectionId,
            operationId: op.operationId,
            args: callArgs,
            fingerprint: op.fingerprint,
            requesterClientId: ctx.clientId,
          });
          if (!consumed) {
            return {
              status: "WAITING_APPROVAL",
              reason: "approval_invalid_or_already_consumed",
              operation: op.name,
            };
          }
        }

        const result =
          op.connectionKind === "mcp"
            ? await this.vault.executeMcpOperation(ctx.owner, op, callArgs)
            : await this.vault.executeRestOperation(ctx.owner, op, callArgs);
        return {
          status: "EXECUTED",
          httpStatus: result.status,
          data: result.data,
        };
      }

      default:
        throw new Error(`Unknown MCP tool "${toolName}"`);
    }
  }
}
