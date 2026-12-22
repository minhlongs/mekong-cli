import { createServer } from "node:http";
import { createInterface } from "node:readline";
import {
  type JsonRpcRequest,
  type SafeFetchPolicy,
  callRemoteMcp,
  handleMcpJsonRpc,
} from "@mekong/core";
import { NODE_SAFE_FETCH_POLICY, openLocalContext } from "./context.js";
import { CliFlagError, getBooleanFlag, getStringFlag, parseFlags } from "./flags.js";

const MAX_HTTP_BODY_BYTES = 1024 * 1024; // 1 MiB
const CONNECT_USAGE =
  "Usage: mekong mcp connect <https-url> [--token <bearer>] [--profile <tag>] [--call <tool> [--args '<json>']]";

function isAllowedLocalOrigin(origin: string, port: number): boolean {
  return (
    origin === `http://127.0.0.1:${port}` ||
    origin === `http://localhost:${port}` ||
    origin === `http://[::1]:${port}`
  );
}

export async function handleMcpCommand(
  args: readonly string[],
  options?: { fetchPolicy?: SafeFetchPolicy },
): Promise<number> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h") {
    console.log(
      "Usage: mekong mcp <serve --stdio|--http [--port 8787] [--profile <tag>] | connect <url> [--token <bearer>] [--profile <tag>] [--call <tool> [--args '<json>']]>",
    );
    return 0;
  }

  const rest = args.slice(1);

  if (sub === "connect") {
    let parsed: ReturnType<typeof parseFlags>;
    try {
      parsed = parseFlags(rest, {
        boolean: ["--help", "-h"],
        string: ["--token", "--call", "--args", "--profile"],
      });
    } catch (err) {
      console.error(err instanceof CliFlagError ? err.message : String(err));
      return 1;
    }
    if (getBooleanFlag(parsed, "--help") || getBooleanFlag(parsed, "-h")) {
      console.log(CONNECT_USAGE);
      return 0;
    }
    const url = parsed.positionals[0];
    if (!url) {
      console.error(CONNECT_USAGE);
      return 1;
    }

    const token = getStringFlag(parsed, "--token") ?? process.env.MEKONG_MCP_TOKEN;
    const profile = getStringFlag(parsed, "--profile");
    const toolName = getStringFlag(parsed, "--call");
    const rawArgs = getStringFlag(parsed, "--args");

    if (rawArgs !== undefined && !toolName) {
      console.error("Error: --args requires --call <tool>");
      return 1;
    }

    let request: JsonRpcRequest;
    if (toolName) {
      let parsedArgs: Record<string, unknown> = {};
      if (rawArgs !== undefined) {
        try {
          const decoded = JSON.parse(rawArgs) as unknown;
          if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
            console.error("Invalid --args value: expected a JSON object");
            return 1;
          }
          parsedArgs = decoded as Record<string, unknown>;
        } catch (err) {
          console.error(`Invalid --args JSON: ${err instanceof Error ? err.message : String(err)}`);
          return 1;
        }
      }
      request = {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: toolName, arguments: parsedArgs },
      };
    } else {
      request = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    }

    const headers: Record<string, string> = {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(profile ? { "x-mekong-profile": profile } : {}),
    };

    try {
      const res = await callRemoteMcp(url, request, {
        headers,
        policy: options?.fetchPolicy ?? NODE_SAFE_FETCH_POLICY,
      });
      console.log(JSON.stringify(res, null, 2));
      return res.error ? 1 : 0;
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      return 1;
    }
  }

  if (sub === "serve") {
    let parsed: ReturnType<typeof parseFlags>;
    try {
      parsed = parseFlags(rest, {
        boolean: ["--stdio", "--http"],
        string: ["--port", "--profile"],
      });
    } catch (err) {
      console.error(err instanceof CliFlagError ? err.message : String(err));
      return 1;
    }

    const profile = getStringFlag(parsed, "--profile");
    const useStdio = getBooleanFlag(parsed, "--stdio");
    const useHttp = getBooleanFlag(parsed, "--http");
    if (useStdio && useHttp) {
      console.error("Cannot combine --stdio and --http");
      return 1;
    }
    const ctx = await openLocalContext();

    if (!useHttp) {
      const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
      for await (const line of rl) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const req = JSON.parse(trimmed) as JsonRpcRequest;
          const res = await handleMcpJsonRpc(ctx.gateway, req, {
            owner: ctx.owner,
            clientId: "stdio-agent",
            profile,
          });
          process.stdout.write(`${JSON.stringify(res)}\n`);
        } catch (err) {
          process.stdout.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: null,
              error: { code: -32700, message: err instanceof Error ? err.message : "Parse error" },
            })}\n`,
          );
        }
      }
      await ctx.close();
      return 0;
    }

    const rawPort = getStringFlag(parsed, "--port") ?? "8787";
    const port = Number.parseInt(rawPort, 10);
    if (!/^\d+$/.test(rawPort) || port < 1 || port > 65535) {
      await ctx.close();
      console.error(`Invalid port: ${rawPort} (expected integer 1..65535)`);
      return 1;
    }

    const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);

    const server = createServer((req, res) => {
      // Prevent DNS rebinding & cross-origin browser requests per MCP Streamable HTTP security spec
      const host = req.headers.host?.toLowerCase();
      if (!host || !allowedHosts.has(host)) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "forbidden_host" }));
        return;
      }
      const origin = req.headers.origin;
      if (origin && !isAllowedLocalOrigin(origin.toLowerCase(), port)) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "forbidden_origin" }));
        return;
      }

      if (req.method !== "POST" || req.url !== "/mcp") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let aborted = false;

      req.on("data", (c: Buffer) => {
        if (aborted) return;
        totalBytes += c.byteLength;
        if (totalBytes > MAX_HTTP_BODY_BYTES) {
          aborted = true;
          res.writeHead(413, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "payload_too_large" }));
          req.destroy();
          return;
        }
        chunks.push(c);
      });

      req.on("end", () => {
        if (aborted) return;
        void (async () => {
          try {
            const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonRpcRequest;
            const rpcRes = await handleMcpJsonRpc(ctx.gateway, payload, {
              owner: ctx.owner,
              clientId: "http-agent",
              profile,
            });
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify(rpcRes));
          } catch (err) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: null,
                error: { code: -32700, message: err instanceof Error ? err.message : "Bad JSON" },
              }),
            );
          }
        })();
      });
    });

    const shutdown = () => {
      server.close(() => {
        void ctx.close();
      });
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);

    await new Promise<void>((resolve) => {
      server.listen(port, "127.0.0.1", () => {
        console.log(`Mekong MCP Streamable HTTP listening on http://127.0.0.1:${port}/mcp`);
        resolve();
      });
    });
    return 0;
  }

  console.error(`Unknown mcp subcommand: ${sub}`);
  return 1;
}
