import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ApiVault,
  ApprovalService,
  CORE_MIGRATIONS,
  CompactMcpGateway,
  CredentialVault,
  Governance,
  type JsonRpcRequest,
  generateKeyBase64,
  handleMcpJsonRpc,
  parseKeyring,
  runMigrations,
} from "@mekong/core";
import { NodeSqliteAdapter } from "@mekong/core/node-sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleMcpCommand } from "../packages/cli/src/commands-mcp.js";

const CLI_BIN = resolve("packages/cli/dist/bin.js");

function runCli(
  args: readonly string[],
  homeDir: string,
  extraEnv: Record<string, string | undefined> = {},
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [CLI_BIN, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      MEKONG_HOME: homeDir,
      ...extraEnv,
    },
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

describe("Mekong CLI v7 Black-Box E2E", () => {
  let tempHome = "";

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), "mekong-cli-e2e-"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (tempHome) {
      rmSync(tempHome, { recursive: true, force: true });
      tempHome = "";
    }
  });

  it("prints 7.0.0 for --version / -v and exits 1 on unknown command or flag", () => {
    const vLong = runCli(["--version"], tempHome);
    expect(vLong.status).toBe(0);
    expect(vLong.stdout.trim()).toBe("7.0.0");

    const vShort = runCli(["-v"], tempHome);
    expect(vShort.status).toBe(0);
    expect(vShort.stdout.trim()).toBe("7.0.0");

    const help = runCli(["--help"], tempHome);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("--version");
    expect(help.stdout).toContain("retarget");
    expect(help.stdout).toContain("--token");

    const unknownCmd = runCli(["nonexistent-command"], tempHome);
    expect(unknownCmd.status).toBe(1);
    expect(unknownCmd.stderr).toContain("Unknown command");

    const unknownFlag = runCli(["vault", "list", "--unknown-flag"], tempHome);
    expect(unknownFlag.status).toBe(1);
    expect(unknownFlag.stderr).toContain("Unknown option");
  });

  it("runs full local vault lifecycle including import, approve, and retarget re-quarantine", () => {
    const previewRes = runCli(
      ["vault", "import", "packs/vietqr.openapi.yaml", "--name", "vietqr", "--preview"],
      tempHome,
    );
    expect(previewRes.status).toBe(0);
    const previewJson = JSON.parse(previewRes.stdout) as {
      mode: string;
      digest: string;
      operations: Array<{ name: string }>;
    };
    expect(previewJson.mode).toBe("preview");
    expect(previewJson.digest).toHaveLength(64);

    const applyRes = runCli(
      [
        "vault",
        "import",
        "packs/vietqr.openapi.yaml",
        "--name",
        "vietqr",
        "--apply",
        previewJson.digest,
      ],
      tempHome,
    );
    expect(applyRes.status).toBe(0);
    const applyJson = JSON.parse(applyRes.stdout) as {
      mode: string;
      connection: string;
      quarantinedByDefault: boolean;
    };
    expect(applyJson.mode).toBe("applied");
    expect(applyJson.connection).toBe("vietqr");
    expect(applyJson.quarantinedByDefault).toBe(true);

    const approveRes = runCli(["vault", "approve", "vietqr.list_banks"], tempHome);
    expect(approveRes.status).toBe(0);
    const approveJson = JSON.parse(approveRes.stdout) as {
      ok: boolean;
      operation: string;
      quarantined: boolean;
    };
    expect(approveJson.ok).toBe(true);
    expect(approveJson.quarantined).toBe(false);

    const retargetMissingFlags = runCli(["vault", "retarget", "vietqr"], tempHome);
    expect(retargetMissingFlags.status).toBe(1);

    const retargetMissingConn = runCli(
      ["vault", "retarget", "missing-conn", "--base-url", "https://sandbox.vietqr.io"],
      tempHome,
    );
    expect(retargetMissingConn.status).toBe(1);

    const retargetRes = runCli(
      ["vault", "retarget", "vietqr", "--base-url", "https://sandbox.vietqr.io"],
      tempHome,
    );
    expect(retargetRes.status).toBe(0);
    const retargetJson = JSON.parse(retargetRes.stdout) as {
      ok: boolean;
      connection: string;
      requarantined: number;
    };
    expect(retargetJson.ok).toBe(true);
    expect(retargetJson.connection).toBe("vietqr");
    expect(retargetJson.requarantined).toBeGreaterThanOrEqual(1);

    const listRes = runCli(["vault", "list"], tempHome);
    expect(listRes.status).toBe(0);
    const listJson = JSON.parse(listRes.stdout) as {
      connections: Array<{ name: string; baseUrl: string }>;
      operations: Array<{ name: string; quarantined: boolean }>;
    };
    const conn = listJson.connections.find((c) => c.name === "vietqr");
    expect(conn?.baseUrl).toBe("https://sandbox.vietqr.io");
    const listBanks = listJson.operations.find((o) => o.name === "vietqr.list_banks");
    expect(listBanks?.quarantined).toBe(true);
  });

  it("fails closed on SSRF loopback URLs and invalid --args JSON in mcp connect", () => {
    const ssrfRes = runCli(["mcp", "connect", "http://127.0.0.1:8787/mcp"], tempHome);
    expect(ssrfRes.status).toBe(1);
    expect(ssrfRes.stderr).toMatch(/Blocked URL scheme|Blocked destination/i);

    const badJsonRes = runCli(
      [
        "mcp",
        "connect",
        "https://mcp.agentkit.best/mcp",
        "--call",
        "mcp_list_servers",
        "--args",
        "{not-json",
      ],
      tempHome,
    );
    expect(badJsonRes.status).toBe(1);
    expect(badJsonRes.stderr).toContain("Invalid --args JSON");

    const arrayArgsRes = runCli(
      [
        "mcp",
        "connect",
        "https://mcp.agentkit.best/mcp",
        "--call",
        "mcp_list_servers",
        "--args",
        "[1,2,3]",
      ],
      tempHome,
    );
    expect(arrayArgsRes.status).toBe(1);
    expect(arrayArgsRes.stderr).toContain("expected a JSON object");
  });

  it("sends Bearer token, x-mekong-profile, and JSON-RPC tools/call + tools/list without leaking secrets", async () => {
    const db = await NodeSqliteAdapter.open(":memory:");
    await runMigrations(db, CORE_MIGRATIONS);
    const keyring = await parseKeyring(JSON.stringify({ k1: generateKeyBase64() }), "k1");
    const vault = new ApiVault(db, new CredentialVault(keyring));
    const gateway = new CompactMcpGateway(vault, new Governance(db), new ApprovalService(db));

    const seenHeaders: Array<{ auth?: string; profile?: string }> = [];
    const server = createServer((req, res) => {
      seenHeaders.push({
        auth: req.headers.authorization,
        profile:
          typeof req.headers["x-mekong-profile"] === "string"
            ? req.headers["x-mekong-profile"]
            : undefined,
      });
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        void (async () => {
          const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonRpcRequest;
          const rpcRes = await handleMcpJsonRpc(gateway, payload, {
            owner: "test-owner",
            clientId: "test-client",
          });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(rpcRes));
        })();
      });
    });

    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const addr = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${addr.port}/mcp`;

    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(args.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...args) => {
      errors.push(args.map(String).join(" "));
    });

    const prevEnvToken = process.env.MEKONG_MCP_TOKEN;
    try {
      const callCode = await handleMcpCommand(
        [
          "connect",
          url,
          "--token",
          "test_tok_123",
          "--profile",
          "vn-bizops",
          "--call",
          "mcp_list_servers",
          "--args",
          "{}",
        ],
        { fetchPolicy: { allowHttp: true, allowedHosts: ["127.0.0.1"] } },
      );
      expect(callCode).toBe(0);
      expect(seenHeaders[0]).toEqual({
        auth: "Bearer test_tok_123",
        profile: "vn-bizops",
      });
      const callOut = JSON.parse(logs[0] ?? "{}") as { result?: { structuredContent?: unknown } };
      expect(callOut.result?.structuredContent).toBeDefined();
      expect(logs.join("\n")).not.toContain("test_tok_123");
      expect(errors.join("\n")).not.toContain("test_tok_123");

      // tools/list via MEKONG_MCP_TOKEN env fallback
      process.env.MEKONG_MCP_TOKEN = "env_tok_456";
      const listCode = await handleMcpCommand(["connect", url], {
        fetchPolicy: { allowHttp: true, allowedHosts: ["127.0.0.1"] },
      });
      expect(listCode).toBe(0);
      expect(seenHeaders[1]?.auth).toBe("Bearer env_tok_456");
      const listOut = JSON.parse(logs[1] ?? "{}") as { result?: { tools?: unknown[] } };
      expect(Array.isArray(listOut.result?.tools)).toBe(true);
      expect(logs.join("\n")).not.toContain("env_tok_456");

      // JSON-RPC error exits 1
      const errCode = await handleMcpCommand(["connect", url, "--call", "unknown_meta_tool"], {
        fetchPolicy: { allowHttp: true, allowedHosts: ["127.0.0.1"] },
      });
      expect(errCode).toBe(1);
      const errOut = JSON.parse(logs[2] ?? "{}") as { error?: { code: number } };
      expect(errOut.error).toBeDefined();
    } finally {
      if (prevEnvToken === undefined) {
        Reflect.deleteProperty(process.env, "MEKONG_MCP_TOKEN");
      } else {
        process.env.MEKONG_MCP_TOKEN = prevEnvToken;
      }
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      await db.close();
    }
  });
});
