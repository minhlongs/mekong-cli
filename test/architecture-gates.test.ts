import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type CloudWorkerEnv,
  createCloudWorkerApp,
  signCloudBearerToken,
} from "@mekong/cloud-worker";
import { COMPACT_META_TOOLS, generateKeyBase64, previewOpenApiImport } from "@mekong/core";
import { describe, expect, it } from "vitest";
import { MockD1Database } from "./helpers/d1-mock.js";

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (entry === "dist" || entry === "node_modules") continue;
      out.push(...walkTsFiles(full));
    } else if (entry.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

describe("Self-Defending Architecture Gates (v7)", () => {
  it("enforces hard tracked file ceiling <= 95 files", () => {
    const raw = execFileSync("git", ["ls-files"], { encoding: "utf8" });
    const files = raw
      .split("\n")
      .map((f) => f.trim())
      .filter(Boolean);
    expect(files.length).toBeLessThanOrEqual(95);
  });

  it("forbids vendor LLM SDKs and node:fs inside packages/core/src/", () => {
    const coreFiles = walkTsFiles(resolve("packages/core/src"));
    expect(coreFiles.length).toBeGreaterThan(0);

    const forbidden = [
      /from\s+["']@anthropic-ai\//,
      /from\s+["']anthropic["']/,
      /from\s+["']openai["']/,
      /from\s+["']node:fs["']/,
      /from\s+["']fs["']/,
    ];

    for (const file of coreFiles) {
      const content = readFileSync(file, "utf8");
      for (const pattern of forbidden) {
        expect(pattern.test(content), `Forbidden import ${pattern} found in ${file}`).toBe(false);
      }
    }
  });

  it("keeps packages/core/src/index.ts free of node-sqlite exports/imports for Worker bundling", () => {
    const barrel = readFileSync(resolve("packages/core/src/index.ts"), "utf8");
    expect(barrel).not.toMatch(/node-sqlite/i);
    expect(barrel).not.toMatch(/NodeSqliteAdapter/);
  });

  it("requires .github/workflows/ci.yml to exist", () => {
    const ciPath = resolve(".github/workflows/ci.yml");
    expect(existsSync(ciPath)).toBe(true);
    const content = readFileSync(ciPath, "utf8");
    expect(content).toContain("pnpm build:worker");
    expect(content).toContain("pnpm test");
  });

  it("forbids fallback secret literals and explicit : any across packages/", () => {
    const allPkgFiles = walkTsFiles(resolve("packages"));
    const forbiddenLiterals = [
      "fallback-secret",
      "local-approval-hmac-key",
      "_LOCAL_FALLBACK_HMAC_KEY",
    ];
    for (const file of allPkgFiles) {
      const content = readFileSync(file, "utf8");
      for (const literal of forbiddenLiterals) {
        expect(content.includes(literal), `Forbidden secret literal "${literal}" in ${file}`).toBe(
          false,
        );
      }
      expect(/:\s*any\b/.test(content), `Forbidden ": any" type in ${file}`).toBe(false);
    }
  });

  it("keeps compact MCP tools/list strictly < 2,000 estimated tokens", () => {
    const json = JSON.stringify({ tools: COMPACT_META_TOOLS });
    const estimatedTokens = json.length / 4;
    expect(estimatedTokens).toBeLessThan(2000);
  });

  it("keeps governed /mcp tools/call strictly <= 6 D1 queries", async () => {
    const d1 = new MockD1Database();
    try {
      await d1.exec(
        readFileSync(resolve("packages/cloud-worker/migrations/0001_init_raas_schema.sql"), "utf8"),
      );
      await d1.exec(
        readFileSync(
          resolve("packages/cloud-worker/migrations/0002_v7_vault_and_payments.sql"),
          "utf8",
        ),
      );
      await d1
        .prepare("INSERT INTO tenants (id, name, api_key_hash, tier) VALUES (?, ?, ?, ?)")
        .bind("tenant_gate", "Gate Org", "hash_gate", "pro")
        .run();
      await d1
        .prepare("INSERT INTO credits (tenant_id, amount, reason) VALUES (?, ?, ?)")
        .bind("tenant_gate", 5, "seed")
        .run();

      const authSecret = "gate_auth_signing_secret_32_bytes_long";
      const env: CloudWorkerEnv = {
        DB: d1,
        ENVIRONMENT: "test",
        AUTH_SIGNING_SECRET: authSecret,
        DATA_ENCRYPTION_KEYS: JSON.stringify({ k1: generateKeyBase64() }),
        DATA_ENCRYPTION_CURRENT_KEY_ID: "k1",
        FETCH_POLICY: {
          fetchImpl: async () =>
            new Response(JSON.stringify({ code: "00", data: [] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
        },
      };

      const app = createCloudWorkerApp();
      const exp = Math.floor(Date.now() / 1000) + 3600;
      const manageToken = await signCloudBearerToken(authSecret, {
        tenantId: "tenant_gate",
        clientId: "manager-1",
        scopes: ["vault:manage"],
        exp,
      });
      const invokeToken = await signCloudBearerToken(authSecret, {
        tenantId: "tenant_gate",
        clientId: "agent-1",
        scopes: ["mcp:invoke"],
        exp,
      });

      const pack = readFileSync(resolve("packs/vietqr.openapi.yaml"), "utf8");
      const preview = await previewOpenApiImport(pack, "vietqr");
      const applyRes = await app.request(
        "/api/v1/vault/import/apply",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${manageToken}`,
          },
          body: JSON.stringify({ spec: pack, name: "vietqr", digest: preview.digest }),
        },
        env,
      );
      expect(applyRes.status).toBe(201);

      const patchRes = await app.request(
        "/api/v1/vault/operations/vietqr.list_banks",
        {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${manageToken}`,
          },
          body: JSON.stringify({ quarantined: false, mode: "allow" }),
        },
        env,
      );
      expect(patchRes.status).toBe(200);

      d1.resetQueryCount();
      const mcpRes = await app.request(
        "/mcp",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${invokeToken}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "mcp_call_tool",
              arguments: { name: "vietqr.list_banks", arguments: {} },
            },
          }),
        },
        env,
      );
      expect(mcpRes.status).toBe(200);
      const mcpJson = (await mcpRes.json()) as {
        result?: { structuredContent?: { status?: string } };
      };
      expect(mcpJson.result?.structuredContent?.status).toBe("EXECUTED");
      expect(d1.getQueryCount()).toBeLessThanOrEqual(6);
    } finally {
      d1.close();
    }
  });

  it("keeps MIT LICENSE, Apache-2.0 third_party notices, and 3 valid OpenAPI packs intact", async () => {
    expect(existsSync(resolve("LICENSE"))).toBe(true);
    expect(existsSync(resolve("third_party/agentkit-mcp/LICENSE-APACHE-2.0"))).toBe(true);
    expect(existsSync(resolve("third_party/agentkit-mcp/NOTICE"))).toBe(true);

    const packs = [
      "packs/vietqr.openapi.yaml",
      "packs/zalo-oa.openapi.yaml",
      "packs/sophia-factory.openapi.yaml",
    ];
    for (const p of packs) {
      const preview = await previewOpenApiImport(readFileSync(resolve(p), "utf8"));
      expect(preview.operations.length).toBeGreaterThanOrEqual(2);
      expect(preview.digest).toHaveLength(64);
    }
  });
});
