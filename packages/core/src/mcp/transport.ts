import { type SafeFetchPolicy, safeFetch } from "../net/safe-fetch.js";
import { CredentialError } from "../vault/credential-vault.js";
import type { CompactMcpGateway, McpCallerContext } from "./gateway.js";

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

export async function handleMcpJsonRpc(
  gateway: CompactMcpGateway,
  req: JsonRpcRequest,
  ctx: McpCallerContext,
): Promise<JsonRpcResponse> {
  const id = req.id ?? null;

  try {
    switch (req.method) {
      case "initialize":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2025-03-26",
            serverInfo: { name: "mekong-v7", version: "7.0.0" },
            capabilities: { tools: { listChanged: false } },
          },
        };

      case "notifications/initialized":
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };

      case "tools/list":
        return {
          jsonrpc: "2.0",
          id,
          result: { tools: gateway.listTools() },
        };

      case "tools/call": {
        const params = req.params ?? {};
        const name = typeof params.name === "string" ? params.name : "";
        const args =
          params.arguments && typeof params.arguments === "object"
            ? (params.arguments as Record<string, unknown>)
            : {};
        const data = await gateway.callTool(name, args, ctx);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(data) }],
            structuredContent: data,
          },
        };
      }

      default:
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${req.method}` },
        };
    }
  } catch (error) {
    if (error instanceof CredentialError && error.code === "credential_not_accepted") {
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32602,
          message: error.message,
          data: { code: error.code },
        },
      };
    }
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32000,
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

export async function callRemoteMcp(
  endpointUrl: string,
  request: JsonRpcRequest,
  options: { headers?: Record<string, string>; policy?: SafeFetchPolicy } = {},
): Promise<JsonRpcResponse> {
  const response = await safeFetch(
    endpointUrl,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "mcp-protocol-version": "2025-03-26",
        ...(options.headers ?? {}),
      },
      body: JSON.stringify(request),
    },
    options.policy,
  );
  if (!response.ok) {
    throw new Error(`Remote MCP HTTP ${response.status}`);
  }
  return (await response.json()) as JsonRpcResponse;
}
