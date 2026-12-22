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

export interface CallRemoteMcpOptions {
  headers?: Record<string, string>;
  policy?: SafeFetchPolicy;
  sessionId?: string;
  onSessionId?: (sessionId: string) => void;
}

function isJsonRpcResponseObject(value: unknown): value is JsonRpcResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return rec.jsonrpc === "2.0" && ("result" in rec || "error" in rec);
}

function parseSseJsonRpcResponses(bodyText: string): JsonRpcResponse[] {
  const responses: JsonRpcResponse[] = [];
  const lines = bodyText.split(/\r?\n/);
  let dataLines: string[] = [];

  const flushEvent = () => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join("\n").trim();
    dataLines = [];
    if (!payload) return;
    try {
      const parsed: unknown = JSON.parse(payload);
      if (isJsonRpcResponseObject(parsed)) {
        responses.push(parsed);
      }
    } catch {
      // Ignore non-JSON keepalives or non-JSON-RPC SSE payloads
    }
  };

  for (const line of lines) {
    if (line === "") {
      flushEvent();
      continue;
    }
    if (line.startsWith(":")) {
      continue;
    }
    if (line.startsWith("data:")) {
      const value = line.startsWith("data: ") ? line.slice(6) : line.slice(5);
      dataLines.push(value);
    }
  }
  flushEvent();

  return responses;
}

export async function callRemoteMcp(
  endpointUrl: string,
  request: JsonRpcRequest,
  options: CallRemoteMcpOptions = {},
): Promise<JsonRpcResponse> {
  const headers = new Headers({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-03-26",
  });
  if (options.sessionId) {
    headers.set("mcp-session-id", options.sessionId);
  }
  if (options.headers) {
    for (const [k, v] of Object.entries(options.headers)) {
      headers.set(k, v);
    }
  }

  const response = await safeFetch(
    endpointUrl,
    {
      method: "POST",
      headers,
      body: JSON.stringify(request),
    },
    options.policy,
  );
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Remote MCP HTTP ${response.status}`);
  }

  const returnedSessionId = response.headers.get("mcp-session-id");
  if (returnedSessionId && options.onSessionId) {
    options.onSessionId(returnedSessionId);
  }

  if (response.status === 202 && request.id === undefined) {
    await response.body?.cancel().catch(() => undefined);
    return { jsonrpc: "2.0", id: null, result: {} };
  }

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("text/event-stream")) {
    const text = await response.text();
    const frames = parseSseJsonRpcResponses(text);
    if (frames.length === 0) {
      throw new Error("Remote MCP SSE stream contained no valid JSON-RPC response");
    }
    if (request.id !== undefined && request.id !== null) {
      for (let i = frames.length - 1; i >= 0; i--) {
        if (frames[i]!.id === request.id) {
          return frames[i]!;
        }
      }
    }
    return frames[frames.length - 1]!;
  }

  if (response.status === 202) {
    const text = (await response.text()).trim();
    if (!text) {
      return { jsonrpc: "2.0", id: request.id ?? null, result: {} };
    }
    return JSON.parse(text) as JsonRpcResponse;
  }

  return (await response.json()) as JsonRpcResponse;
}
