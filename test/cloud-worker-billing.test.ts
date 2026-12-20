import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type CloudWorkerEnv,
  createCloudWorkerApp,
  signCloudBearerToken,
} from "@mekong/cloud-worker";
import { generateKeyBase64, hmacHex, previewOpenApiImport } from "@mekong/core";
import { describe, expect, it } from "vitest";
import { MockD1Database } from "./helpers/d1-mock.js";

const SQL_0001 = readFileSync(
  resolve("packages/cloud-worker/migrations/0001_init_raas_schema.sql"),
  "utf8",
);
const SQL_0002 = readFileSync(
  resolve("packages/cloud-worker/migrations/0002_v7_vault_and_payments.sql"),
  "utf8",
);
const VIETQR_PACK = readFileSync(resolve("packs/vietqr.openapi.yaml"), "utf8");
const TEST_AUTH_SECRET = "test_auth_signing_secret_32_bytes_long";

async function setupWorker(overrides: Partial<CloudWorkerEnv> = {}) {
  const d1 = new MockD1Database();
  await d1.exec(SQL_0001);
  await d1.exec(SQL_0002);
  await d1
    .prepare("INSERT INTO tenants (id, name, api_key_hash, tier) VALUES (?, ?, ?, ?)")
    .bind("tenant_1", "Acme VN", "hash_1", "free")
    .run();

  const env: CloudWorkerEnv = {
    DB: d1,
    ENVIRONMENT: "test",
    OAUTH_ISSUER: "https://cloud.mekong.dev",
    AUTH_SIGNING_SECRET: TEST_AUTH_SECRET,
    DATA_ENCRYPTION_KEYS: JSON.stringify({ k1: generateKeyBase64() }),
    DATA_ENCRYPTION_CURRENT_KEY_ID: "k1",
    MANDATE_SECRET: "worker_mandate_secret_32_bytes_long",
    MOMO_SECRET_KEY: "momo_test_secret_key",
    POLAR_WEBHOOK_SECRET: "polar_test_secret_key",
    VIETQR_WEBHOOK_SECRET: "vietqr_test_secret_key",
    VNPAY_HASH_SECRET: "vnpay_test_secret_key",
    ...overrides,
  };
  return { app: createCloudWorkerApp(), d1, env };
}

function bearerHeader(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

describe("@mekong/cloud-worker (Signed Auth, Billing Webhooks, SoD & D1 Query Budget)", () => {
  it("serves /healthz and /.well-known/oauth-protected-resource/mcp, and rejects unsigned headers", async () => {
    const { app, d1, env } = await setupWorker();
    try {
      const health = await app.request("/healthz", {}, env);
      expect(health.status).toBe(200);
      const oauth = await app.request("/.well-known/oauth-protected-resource/mcp", {}, env);
      expect(oauth.status).toBe(200);
      const body = (await oauth.json()) as { scopes_supported: string[] };
      expect(body.scopes_supported).toContain("mcp:invoke");

      // Forged raw headers without signed Bearer token MUST be rejected with 401
      const forged = await app.request(
        "/api/v1/billing/balance",
        {
          headers: {
            "x-tenant-id": "tenant_1",
            "x-client-id": "attacker",
            "x-token-scopes": "admin",
          },
        },
        env,
      );
      expect(forged.status).toBe(401);
    } finally {
      d1.close();
    }
  });

  it("fails closed on missing secret (503), missing/bad HMAC (401), deduplicates replays, and never downgrades tier", async () => {
    const { app, d1, env } = await setupWorker({ MOMO_SECRET_KEY: undefined });
    try {
      const adminToken = await signCloudBearerToken(TEST_AUTH_SECRET, {
        tenantId: "tenant_1",
        clientId: "admin-1",
        scopes: ["admin"],
        exp: Math.floor(Date.now() / 1000) + 3600,
      });

      // (a) Unconfigured secret -> 503
      const payload = JSON.stringify({
        orderId: "ord_9001",
        tenantId: "tenant_1",
        credits: 200,
        amountMinor: 499000,
        currency: "VND",
        plan: "enterprise",
        resultCode: 0,
      });
      const unconfigured = await app.request(
        "/api/v1/billing/webhooks/momo",
        { method: "POST", body: payload, headers: { "content-type": "application/json" } },
        env,
      );
      expect(unconfigured.status).toBe(503);

      // (b) Missing signature -> 401
      const configuredEnv = { ...env, MOMO_SECRET_KEY: "momo_live_secret" };
      const missingSig = await app.request(
        "/api/v1/billing/webhooks/momo",
        { method: "POST", body: payload, headers: { "content-type": "application/json" } },
        configuredEnv,
      );
      expect(missingSig.status).toBe(401);

      // (c) Valid signed delivery credits once; replay returns duplicate=true, credits_added=0
      const sig = await hmacHex("momo_live_secret", payload, "SHA-256");
      const first = await app.request(
        "/api/v1/billing/webhooks/momo",
        {
          method: "POST",
          body: payload,
          headers: { "content-type": "application/json", "x-momo-signature": sig },
        },
        configuredEnv,
      );
      expect(first.status).toBe(200);
      expect(await first.json()).toMatchObject({
        received: true,
        duplicate: false,
        credits_added: 200,
      });

      const replay = await app.request(
        "/api/v1/billing/webhooks/momo",
        {
          method: "POST",
          body: payload,
          headers: { "content-type": "application/json", "x-momo-signature": sig },
        },
        configuredEnv,
      );
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({
        received: true,
        duplicate: true,
        credits_added: 0,
      });

      // Buying a lower "starter" pack later must NOT downgrade enterprise -> pro
      const lowerPack = JSON.stringify({
        orderId: "ord_9002",
        tenantId: "tenant_1",
        credits: 50,
        amountMinor: 199000,
        currency: "VND",
        plan: "starter",
        resultCode: 0,
      });
      const lowerSig = await hmacHex("momo_live_secret", lowerPack, "SHA-256");
      await app.request(
        "/api/v1/billing/webhooks/momo",
        {
          method: "POST",
          body: lowerPack,
          headers: { "content-type": "application/json", "x-momo-signature": lowerSig },
        },
        configuredEnv,
      );
      const tierRow = await d1
        .prepare("SELECT tier FROM tenants WHERE id = ?")
        .bind("tenant_1")
        .first<{ tier: string }>();
      expect(tierRow?.tier).toBe("enterprise");

      // Confirm balance is strictly 250
      const balRes = await app.request(
        "/api/v1/billing/balance",
        { headers: bearerHeader(adminToken) },
        configuredEnv,
      );
      expect(await balRes.json()).toMatchObject({ balance: 250 });
    } finally {
      d1.close();
    }
  });

  it("enforces SoD (403) for mcp:invoke on management routes and keeps governed /mcp call <= 6 D1 queries", async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ code: "00", data: [{ shortName: "VCB" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    const { app, d1, env } = await setupWorker({ FETCH_POLICY: { fetchImpl: mockFetch } });
    try {
      const exp = Math.floor(Date.now() / 1000) + 3600;
      const invokerToken = await signCloudBearerToken(TEST_AUTH_SECRET, {
        tenantId: "tenant_1",
        clientId: "agent-1",
        scopes: ["mcp:invoke"],
        exp,
      });
      const manageToken = await signCloudBearerToken(TEST_AUTH_SECRET, {
        tenantId: "tenant_1",
        clientId: "admin-1",
        scopes: ["vault:manage"],
        exp,
      });

      // Seed 10 credits
      await d1
        .prepare("INSERT INTO credits (tenant_id, amount, reason) VALUES (?, ?, ?)")
        .bind("tenant_1", 10, "seed")
        .run();

      // Invoker token MUST get 403 separation_of_duties on management mutation
      const sodRes = await app.request(
        "/api/v1/vault/import/preview",
        {
          method: "POST",
          headers: { "content-type": "application/json", ...bearerHeader(invokerToken) },
          body: JSON.stringify({ spec: VIETQR_PACK }),
        },
        env,
      );
      expect(sodRes.status).toBe(403);
      expect(await sodRes.json()).toMatchObject({ error: "separation_of_duties" });

      // Manager imports and unquarantines vietqr.list_banks
      const preview = await previewOpenApiImport(VIETQR_PACK, "vietqr");
      const applyRes = await app.request(
        "/api/v1/vault/import/apply",
        {
          method: "POST",
          headers: { "content-type": "application/json", ...bearerHeader(manageToken) },
          body: JSON.stringify({ spec: VIETQR_PACK, name: "vietqr", digest: preview.digest }),
        },
        env,
      );
      expect(applyRes.status).toBe(201);
      await d1
        .prepare("UPDATE vault_operations SET quarantined = 0, mode = 'allow' WHERE name = ?")
        .bind("vietqr.list_banks")
        .run();

      // Measure D1 queries for a governed /mcp tools/call
      d1.resetQueryCount();
      const mcpRes = await app.request(
        "/mcp",
        {
          method: "POST",
          headers: { "content-type": "application/json", ...bearerHeader(invokerToken) },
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
      expect(d1.getQueryCount()).toBeLessThanOrEqual(6);
    } finally {
      d1.close();
    }
  });
});
