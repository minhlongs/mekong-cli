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
      expect(body.scopes_supported).toEqual([
        "mcp:invoke",
        "vault:manage",
        "approval:decide",
        "admin",
      ]);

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

  it("runs full HTTP lifecycle: import -> credential -> SoD 403 -> un-quarantine(ask) -> held /mcp -> approve -> executed /mcp (<=6 D1 queries)", async () => {
    let seenApiKeyHeader: string | null = null;
    const mockFetch: typeof fetch = async (_url, init) => {
      const headers = new Headers(init?.headers);
      seenApiKeyHeader = headers.get("x-api-key");
      return new Response(JSON.stringify({ code: "00", data: [{ shortName: "VCB" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const { app, d1, env } = await setupWorker({ FETCH_POLICY: { fetchImpl: mockFetch } });
    try {
      const exp = Math.floor(Date.now() / 1000) + 3600;
      const managerToken = await signCloudBearerToken(TEST_AUTH_SECRET, {
        tenantId: "tenant_1",
        clientId: "client_manager",
        scopes: ["vault:manage"],
        exp,
      });
      const invokerToken = await signCloudBearerToken(TEST_AUTH_SECRET, {
        tenantId: "tenant_1",
        clientId: "client_agent",
        scopes: ["mcp:invoke"],
        exp,
      });
      const approverToken = await signCloudBearerToken(TEST_AUTH_SECRET, {
        tenantId: "tenant_1",
        clientId: "client_human",
        scopes: ["approval:decide"],
        exp,
      });

      await d1
        .prepare("INSERT INTO credits (tenant_id, amount, reason) VALUES (?, ?, ?)")
        .bind("tenant_1", 10, "seed")
        .run();

      // 1. Import OpenAPI spec
      const preview = await previewOpenApiImport(VIETQR_PACK, "vietqr");
      const applyRes = await app.request(
        "/api/v1/vault/import/apply",
        {
          method: "POST",
          headers: { "content-type": "application/json", ...bearerHeader(managerToken) },
          body: JSON.stringify({ spec: VIETQR_PACK, name: "vietqr", digest: preview.digest }),
        },
        env,
      );
      expect(applyRes.status).toBe(201);
      const applied = (await applyRes.json()) as { connection: { id: string; name: string } };

      // 2. List connections & operations
      const listRes = await app.request(
        "/api/v1/vault/connections",
        { headers: bearerHeader(managerToken) },
        env,
      );
      expect(listRes.status).toBe(200);
      const listed = (await listRes.json()) as {
        connections: Array<{ id: string }>;
        operations: Array<{ name: string; quarantined: boolean }>;
      };
      expect(listed.connections).toHaveLength(1);
      expect(listed.operations.some((o) => o.name === "vietqr.list_banks" && o.quarantined)).toBe(
        true,
      );

      // 3. Set credential
      const credRes = await app.request(
        `/api/v1/vault/connections/${applied.connection.id}/credential`,
        {
          method: "POST",
          headers: { "content-type": "application/json", ...bearerHeader(managerToken) },
          body: JSON.stringify({
            scheme: "api_key",
            headerName: "x-api-key",
            value: "vietqr_secret_token_value",
          }),
        },
        env,
      );
      expect(credRes.status).toBe(200);

      // 4. Invoker attempting PATCH /vault/operations/:name gets 403 separation_of_duties
      const sodPatch = await app.request(
        "/api/v1/vault/operations/vietqr.list_banks",
        {
          method: "PATCH",
          headers: { "content-type": "application/json", ...bearerHeader(invokerToken) },
          body: JSON.stringify({ quarantined: false, mode: "ask" }),
        },
        env,
      );
      expect(sodPatch.status).toBe(403);
      expect(await sodPatch.json()).toMatchObject({ error: "separation_of_duties" });

      // 5. Manager un-quarantines and sets mode: "ask"
      const patchRes = await app.request(
        "/api/v1/vault/operations/vietqr.list_banks",
        {
          method: "PATCH",
          headers: { "content-type": "application/json", ...bearerHeader(managerToken) },
          body: JSON.stringify({ quarantined: false, mode: "ask" }),
        },
        env,
      );
      expect(patchRes.status).toBe(200);
      expect(await patchRes.json()).toMatchObject({
        name: "vietqr.list_banks",
        quarantined: false,
        mode: "ask",
      });

      // 6. Invoker calls POST /mcp -> WAITING_APPROVAL and credit refunded (balance stays 10)
      const heldRes = await app.request(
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
      expect(heldRes.status).toBe(200);
      const heldJson = (await heldRes.json()) as {
        result: { structuredContent: { status: string; approvalId: string } };
      };
      expect(heldJson.result.structuredContent.status).toBe("WAITING_APPROVAL");
      const approvalId = heldJson.result.structuredContent.approvalId;
      expect(approvalId).toBeTruthy();

      const balAfterHold = await d1
        .prepare("SELECT COALESCE(SUM(amount), 0) AS bal FROM credits WHERE tenant_id = ?")
        .bind("tenant_1")
        .first<{ bal: number }>();
      expect(balAfterHold?.bal).toBe(10);

      // 7. Distinct human approver lists & approves
      const approvalsListRes = await app.request(
        "/api/v1/approvals",
        { headers: bearerHeader(approverToken) },
        env,
      );
      expect(approvalsListRes.status).toBe(200);
      const decideRes = await app.request(
        `/api/v1/approvals/${approvalId}/decide`,
        {
          method: "POST",
          headers: { "content-type": "application/json", ...bearerHeader(approverToken) },
          body: JSON.stringify({ decision: "approved", reason: "Looks good" }),
        },
        env,
      );
      expect(decideRes.status).toBe(200);
      expect(await decideRes.json()).toMatchObject({ id: approvalId, status: "approved" });

      // 8. Invoker retries POST /mcp with approvalId -> EXECUTED & <= 6 D1 queries
      d1.resetQueryCount();
      const execRes = await app.request(
        "/mcp",
        {
          method: "POST",
          headers: { "content-type": "application/json", ...bearerHeader(invokerToken) },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "mcp_call_tool",
              arguments: { name: "vietqr.list_banks", arguments: {}, approvalId },
            },
          }),
        },
        env,
      );
      expect(execRes.status).toBe(200);
      const execJson = (await execRes.json()) as {
        result: { structuredContent: { status: string } };
      };
      expect(execJson.result.structuredContent.status).toBe("EXECUTED");
      expect(seenApiKeyHeader).toBe("vietqr_secret_token_value");
      expect(d1.getQueryCount()).toBeLessThanOrEqual(6);

      const balAfterExec = await d1
        .prepare("SELECT COALESCE(SUM(amount), 0) AS bal FROM credits WHERE tenant_id = ?")
        .bind("tenant_1")
        .first<{ bal: number }>();
      expect(balAfterExec?.bal).toBe(9);
    } finally {
      d1.close();
    }
  });

  it("supports owner-scoped Sophia ticket lifecycle over HTTP (submit, get, status, verify, reconcile, cancel)", async () => {
    const { app, d1, env } = await setupWorker();
    try {
      const exp = Math.floor(Date.now() / 1000) + 3600;
      const tenant1Token = await signCloudBearerToken(TEST_AUTH_SECRET, {
        tenantId: "tenant_1",
        clientId: "ops-1",
        scopes: ["vault:manage"],
        exp,
      });
      const tenant2Token = await signCloudBearerToken(TEST_AUTH_SECRET, {
        tenantId: "tenant_2",
        clientId: "ops-2",
        scopes: ["vault:manage"],
        exp,
      });

      const submitRes = await app.request(
        "/api/v1/sophia/tickets",
        {
          method: "POST",
          headers: { "content-type": "application/json", ...bearerHeader(tenant1Token) },
          body: JSON.stringify({
            sourceId: "sophia-http",
            eventId: "evt-http-1",
            goal: "Reconcile invoices",
          }),
        },
        env,
      );
      expect(submitRes.status).toBe(201);
      const ticket = (await submitRes.json()) as { ticketId: string; owner: string };
      expect(ticket.owner).toBe("tenant_1");

      // Owner can read ticket, status, verification evidence, reconcile, and cancel
      const getRes = await app.request(
        `/api/v1/sophia/tickets/${ticket.ticketId}`,
        { headers: bearerHeader(tenant1Token) },
        env,
      );
      expect(getRes.status).toBe(200);
      expect(await getRes.json()).toMatchObject({ ticketId: ticket.ticketId, owner: "tenant_1" });

      const statusRes = await app.request(
        `/api/v1/sophia/tickets/${ticket.ticketId}/status`,
        { headers: bearerHeader(tenant1Token) },
        env,
      );
      expect(statusRes.status).toBe(200);
      expect(await statusRes.json()).toMatchObject({
        ticketId: ticket.ticketId,
        truthStatus: "PLANNED",
      });

      const verifyRes = await app.request(
        `/api/v1/sophia/tickets/${ticket.ticketId}/verify`,
        { headers: bearerHeader(tenant1Token) },
        env,
      );
      expect(verifyRes.status).toBe(200);
      expect(await verifyRes.json()).toMatchObject({ ticketId: ticket.ticketId, runs: [] });

      const reconcileRes = await app.request(
        `/api/v1/sophia/tickets/${ticket.ticketId}/reconcile`,
        {
          method: "POST",
          headers: { "content-type": "application/json", ...bearerHeader(tenant1Token) },
          body: JSON.stringify({}),
        },
        env,
      );
      expect(reconcileRes.status).toBe(200);
      expect(await reconcileRes.json()).toMatchObject({
        ticketId: ticket.ticketId,
        action: "unchanged",
      });

      // Cross-tenant isolation: tenant_2 MUST receive 404
      const crossTenantRes = await app.request(
        `/api/v1/sophia/tickets/${ticket.ticketId}`,
        { headers: bearerHeader(tenant2Token) },
        env,
      );
      expect(crossTenantRes.status).toBe(404);

      const cancelRes = await app.request(
        `/api/v1/sophia/tickets/${ticket.ticketId}/cancel`,
        {
          method: "POST",
          headers: { "content-type": "application/json", ...bearerHeader(tenant1Token) },
          body: JSON.stringify({ reason: "no longer needed" }),
        },
        env,
      );
      expect(cancelRes.status).toBe(200);
      expect(await cancelRes.json()).toMatchObject({
        ticketId: ticket.ticketId,
        truthStatus: "CANCELLED",
      });
    } finally {
      d1.close();
    }
  });
});
