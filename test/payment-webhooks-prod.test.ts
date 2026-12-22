import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { type CloudWorkerEnv, createCloudWorkerApp } from "@mekong/cloud-worker";
import { fromBase64, generateKeyBase64, hmacHex, toBase64 } from "@mekong/core";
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

const encoder = new TextEncoder();

async function setupWorker(overrides: Partial<CloudWorkerEnv> = {}) {
  const d1 = new MockD1Database();
  await d1.exec(SQL_0001);
  await d1.exec(SQL_0002);
  await d1
    .prepare("INSERT INTO tenants (id, name, api_key_hash, tier) VALUES (?, ?, ?, ?)")
    .bind("tenant_prod", "Prod Org", "hash_prod", "free")
    .run();

  const polarRawKeyB64 = generateKeyBase64();
  const env: CloudWorkerEnv = {
    DB: d1,
    ENVIRONMENT: "test",
    AUTH_SIGNING_SECRET: "test_auth_signing_secret_32_bytes_long",
    DATA_ENCRYPTION_KEYS: JSON.stringify({ k1: generateKeyBase64() }),
    DATA_ENCRYPTION_CURRENT_KEY_ID: "k1",
    POLAR_WEBHOOK_SECRET: `whsec_${polarRawKeyB64}`,
    MOMO_SECRET_KEY: "momo_prod_ipn_secret_key",
    ...overrides,
  };
  return { app: createCloudWorkerApp(), d1, env, polarRawKeyB64 };
}

async function signStandardWebhook(
  whsecSecret: string,
  webhookId: string,
  webhookTimestamp: string,
  rawBody: string,
): Promise<string> {
  const keyBytes = whsecSecret.startsWith("whsec_")
    ? fromBase64(whsecSecret.slice("whsec_".length))
    : encoder.encode(whsecSecret);
  if (!keyBytes) {
    throw new Error("Invalid test whsec_ key");
  }
  const keyBuf = new Uint8Array(new ArrayBuffer(keyBytes.byteLength));
  keyBuf.set(keyBytes);
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBuf,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    cryptoKey,
    encoder.encode(`${webhookId}.${webhookTimestamp}.${rawBody}`),
  );
  return `v1,${toBase64(new Uint8Array(sig))}`;
}

async function signMomoIpnV2(
  secret: string,
  fields: {
    accessKey: string;
    amount: number | string;
    extraData: string;
    message: string;
    orderId: string;
    orderInfo: string;
    orderType: string;
    partnerCode: string;
    payType: string;
    requestId: string;
    responseTime: number | string;
    resultCode: number | string;
    transId: number | string;
  },
): Promise<string> {
  const canonical =
    `accessKey=${fields.accessKey}` +
    `&amount=${fields.amount}` +
    `&extraData=${fields.extraData}` +
    `&message=${fields.message}` +
    `&orderId=${fields.orderId}` +
    `&orderInfo=${fields.orderInfo}` +
    `&orderType=${fields.orderType}` +
    `&partnerCode=${fields.partnerCode}` +
    `&payType=${fields.payType}` +
    `&requestId=${fields.requestId}` +
    `&responseTime=${fields.responseTime}` +
    `&resultCode=${fields.resultCode}` +
    `&transId=${fields.transId}`;
  return hmacHex(secret, canonical, "SHA-256");
}

describe("Production Payment Webhooks (Polar Standard Webhooks & MoMo IPN v2)", () => {
  it("verifies Polar Standard Webhooks whsec_ v1 signature, credits nested data.metadata payload, and deduplicates replays", async () => {
    const { app, d1, env } = await setupWorker();
    try {
      const secret = env.POLAR_WEBHOOK_SECRET ?? "";
      const webhookId = "msg_polar_001";
      const webhookTimestamp = String(Math.floor(Date.now() / 1000));
      const rawBody = JSON.stringify({
        type: "order.paid",
        data: {
          id: "polar_ord_1001",
          amount: 2900,
          currency: "USD",
          metadata: {
            tenantId: "tenant_prod",
            credits: "300",
            plan: "pro",
          },
        },
      });
      const validSig = await signStandardWebhook(secret, webhookId, webhookTimestamp, rawBody);
      // Include a rotated old signature token ahead of the valid v1 token
      const rotatedHeader = `v1,${toBase64(new Uint8Array(32))} ${validSig}`;

      const first = await app.request(
        "/api/v1/billing/webhooks/polar",
        {
          method: "POST",
          body: rawBody,
          headers: {
            "content-type": "application/json",
            "webhook-id": webhookId,
            "webhook-timestamp": webhookTimestamp,
            "webhook-signature": rotatedHeader,
          },
        },
        env,
      );
      expect(first.status).toBe(200);
      expect(await first.json()).toMatchObject({
        received: true,
        provider: "polar",
        order_id: "polar_ord_1001",
        duplicate: false,
        credits_added: 300,
      });

      // Duplicate replay must be idempotent (credits_added: 0)
      const replay = await app.request(
        "/api/v1/billing/webhooks/polar",
        {
          method: "POST",
          body: rawBody,
          headers: {
            "content-type": "application/json",
            "webhook-id": webhookId,
            "webhook-timestamp": webhookTimestamp,
            "webhook-signature": validSig,
          },
        },
        env,
      );
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({
        received: true,
        provider: "polar",
        order_id: "polar_ord_1001",
        duplicate: true,
        credits_added: 0,
      });

      const bal = await d1
        .prepare("SELECT COALESCE(SUM(amount), 0) AS total FROM credits WHERE tenant_id = ?")
        .bind("tenant_prod")
        .first<{ total: number }>();
      expect(bal?.total).toBe(300);

      const tenant = await d1
        .prepare("SELECT tier FROM tenants WHERE id = ?")
        .bind("tenant_prod")
        .first<{ tier: string }>();
      expect(tenant?.tier).toBe("pro");
    } finally {
      d1.close();
    }
  });

  it("rejects Polar Standard Webhooks with expired timestamp (401) and tampered body (401)", async () => {
    const { app, d1, env } = await setupWorker();
    try {
      const secret = env.POLAR_WEBHOOK_SECRET ?? "";
      const rawBody = JSON.stringify({
        type: "order.paid",
        data: {
          id: "polar_ord_1002",
          amount: 4900,
          currency: "USD",
          metadata: { tenantId: "tenant_prod", credits: 500, plan: "enterprise" },
        },
      });

      // Expired timestamp (older than 300s)
      const expiredTs = String(Math.floor(Date.now() / 1000) - 600);
      const expiredSig = await signStandardWebhook(secret, "msg_expired", expiredTs, rawBody);
      const expiredRes = await app.request(
        "/api/v1/billing/webhooks/polar",
        {
          method: "POST",
          body: rawBody,
          headers: {
            "content-type": "application/json",
            "webhook-id": "msg_expired",
            "webhook-timestamp": expiredTs,
            "webhook-signature": expiredSig,
          },
        },
        env,
      );
      expect(expiredRes.status).toBe(401);
      expect(await expiredRes.json()).toMatchObject({ error: "timestamp_out_of_range" });

      // Valid timestamp but tampered body
      const freshTs = String(Math.floor(Date.now() / 1000));
      const validSig = await signStandardWebhook(secret, "msg_tampered", freshTs, rawBody);
      const tamperedBody = rawBody.replace("500", "99999");
      const tamperedRes = await app.request(
        "/api/v1/billing/webhooks/polar",
        {
          method: "POST",
          body: tamperedBody,
          headers: {
            "content-type": "application/json",
            "webhook-id": "msg_tampered",
            "webhook-timestamp": freshTs,
            "webhook-signature": validSig,
          },
        },
        env,
      );
      expect(tamperedRes.status).toBe(401);
      expect(await tamperedRes.json()).toMatchObject({ error: "invalid_signature" });
    } finally {
      d1.close();
    }
  });

  it("preserves Polar signed-proxy x-polar-signature hex HMAC compatibility and fails closed when unconfigured", async () => {
    const { app, d1, env } = await setupWorker({ POLAR_WEBHOOK_SECRET: "polar_proxy_secret" });
    try {
      const payload = JSON.stringify({
        orderId: "polar_proxy_01",
        tenantId: "tenant_prod",
        credits: 100,
        amountMinor: 1000,
        currency: "USD",
      });
      const sig = await hmacHex("polar_proxy_secret", payload, "SHA-256");
      const okRes = await app.request(
        "/api/v1/billing/webhooks/polar",
        {
          method: "POST",
          body: payload,
          headers: {
            "content-type": "application/json",
            "x-polar-signature": sig,
          },
        },
        env,
      );
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toMatchObject({
        received: true,
        provider: "polar",
        order_id: "polar_proxy_01",
        credits_added: 100,
      });

      const unconfiguredRes = await app.request(
        "/api/v1/billing/webhooks/polar",
        {
          method: "POST",
          body: payload,
          headers: { "content-type": "application/json", "x-polar-signature": sig },
        },
        { ...env, POLAR_WEBHOOK_SECRET: undefined },
      );
      expect(unconfiguredRes.status).toBe(503);
    } finally {
      d1.close();
    }
  });

  it("verifies MoMo IPN v2 canonical signature, decodes base64 extraData, and rejects tampered amount or missing signatures", async () => {
    const { app, d1, env } = await setupWorker();
    try {
      const secret = env.MOMO_SECRET_KEY ?? "";
      const extraData = toBase64(
        encoder.encode(
          JSON.stringify({
            tenantId: "tenant_prod",
            credits: 250,
            plan: "enterprise",
          }),
        ),
      );
      const baseFields = {
        accessKey: "MOMO_ACCESS_KEY_01",
        amount: 499000,
        extraData,
        message: "Successful.",
        orderId: "momo_ipn_2001",
        orderInfo: "Mekong Pro Credits",
        orderType: "momo_wallet",
        partnerCode: "MOMO_PARTNER_01",
        payType: "qr",
        requestId: "req_2001",
        responseTime: 1734829200000,
        resultCode: 0,
        transId: 900123456,
      };
      const signature = await signMomoIpnV2(secret, baseFields);

      // (a) Valid MoMo IPN v2 delivery credits tenant & upgrades tier
      const okRes = await app.request(
        "/api/v1/billing/webhooks/momo",
        {
          method: "POST",
          body: JSON.stringify({ ...baseFields, signature }),
          headers: { "content-type": "application/json" },
        },
        env,
      );
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toMatchObject({
        received: true,
        provider: "momo",
        order_id: "momo_ipn_2001",
        duplicate: false,
        credits_added: 250,
      });

      // (b) Tampered amount MUST return 401
      const tamperedRes = await app.request(
        "/api/v1/billing/webhooks/momo",
        {
          method: "POST",
          body: JSON.stringify({ ...baseFields, amount: 1000, signature }),
          headers: { "content-type": "application/json" },
        },
        env,
      );
      expect(tamperedRes.status).toBe(401);
      expect(await tamperedRes.json()).toMatchObject({ error: "invalid_signature" });

      // (c) Missing both header and body signature MUST return 401
      const unsignedRes = await app.request(
        "/api/v1/billing/webhooks/momo",
        {
          method: "POST",
          body: JSON.stringify(baseFields),
          headers: { "content-type": "application/json" },
        },
        env,
      );
      expect(unsignedRes.status).toBe(401);
      expect(await unsignedRes.json()).toMatchObject({ error: "missing_signature" });

      // (d) Non-zero resultCode with valid signature is ignored without crediting
      const failedFields = { ...baseFields, orderId: "momo_ipn_2002", resultCode: 1006 };
      const failedSig = await signMomoIpnV2(secret, failedFields);
      const ignoredRes = await app.request(
        "/api/v1/billing/webhooks/momo",
        {
          method: "POST",
          body: JSON.stringify({ ...failedFields, signature: failedSig }),
          headers: { "content-type": "application/json" },
        },
        env,
      );
      expect(ignoredRes.status).toBe(200);
      expect(await ignoredRes.json()).toMatchObject({
        received: true,
        status: "ignored",
        credits_added: 0,
      });

      const bal = await d1
        .prepare("SELECT COALESCE(SUM(amount), 0) AS total FROM credits WHERE tenant_id = ?")
        .bind("tenant_prod")
        .first<{ total: number }>();
      expect(bal?.total).toBe(250);

      const tenant = await d1
        .prepare("SELECT tier FROM tenants WHERE id = ?")
        .bind("tenant_prod")
        .first<{ tier: string }>();
      expect(tenant?.tier).toBe("enterprise");
    } finally {
      d1.close();
    }
  });

  it("ignores non-order.paid Polar events and rejects unsigned MoMo IPN v2 top-level field injection", async () => {
    const { app, d1, env } = await setupWorker();
    try {
      // 1. Polar order.refunded with valid Standard Webhooks signature MUST NOT grant credits
      const polarSecret = env.POLAR_WEBHOOK_SECRET ?? "";
      const ts = String(Math.floor(Date.now() / 1000));
      const refundBody = JSON.stringify({
        type: "order.refunded",
        data: {
          id: "polar_refund_9001",
          amount: 2900,
          currency: "USD",
          metadata: { tenantId: "tenant_prod", credits: 999, plan: "enterprise" },
        },
      });
      const refundSig = await signStandardWebhook(polarSecret, "msg_refund_1", ts, refundBody);
      const refundRes = await app.request(
        "/api/v1/billing/webhooks/polar",
        {
          method: "POST",
          body: refundBody,
          headers: {
            "content-type": "application/json",
            "webhook-id": "msg_refund_1",
            "webhook-timestamp": ts,
            "webhook-signature": refundSig,
          },
        },
        env,
      );
      expect(refundRes.status).toBe(200);
      expect(await refundRes.json()).toMatchObject({
        received: true,
        status: "ignored",
        credits_added: 0,
      });

      // 2. MoMo IPN v2 with empty extraData and unsigned top-level tenantId/credits MUST be rejected (400)
      const momoSecret = env.MOMO_SECRET_KEY ?? "";
      const emptyExtraFields = {
        accessKey: "MOMO_ACCESS_KEY_01",
        amount: 499000,
        extraData: "",
        message: "Successful.",
        orderId: "momo_ipn_unsigned_1",
        orderInfo: "Mekong Credits",
        orderType: "momo_wallet",
        partnerCode: "MOMO_PARTNER_01",
        payType: "qr",
        requestId: "req_unsigned_1",
        responseTime: 1734829200000,
        resultCode: 0,
        transId: 900123999,
      };
      const emptyExtraSig = await signMomoIpnV2(momoSecret, emptyExtraFields);
      const injectedEmptyRes = await app.request(
        "/api/v1/billing/webhooks/momo",
        {
          method: "POST",
          body: JSON.stringify({
            ...emptyExtraFields,
            signature: emptyExtraSig,
            tenantId: "tenant_prod",
            credits: 99999,
            plan: "enterprise",
          }),
          headers: { "content-type": "application/json" },
        },
        env,
      );
      expect(injectedEmptyRes.status).toBe(400);

      // 3. MoMo IPN v2 with signed extraData (no plan) + injected unsigned top-level plan MUST NOT upgrade tier
      const signedExtraNoPlan = toBase64(
        encoder.encode(JSON.stringify({ tenantId: "tenant_prod", credits: 50 })),
      );
      const noPlanFields = {
        ...emptyExtraFields,
        orderId: "momo_ipn_no_plan_2",
        requestId: "req_no_plan_2",
        extraData: signedExtraNoPlan,
      };
      const noPlanSig = await signMomoIpnV2(momoSecret, noPlanFields);
      const injectedPlanRes = await app.request(
        "/api/v1/billing/webhooks/momo",
        {
          method: "POST",
          body: JSON.stringify({
            ...noPlanFields,
            signature: noPlanSig,
            plan: "enterprise",
            credits: 99999,
          }),
          headers: { "content-type": "application/json" },
        },
        env,
      );
      expect(injectedPlanRes.status).toBe(200);
      expect(await injectedPlanRes.json()).toMatchObject({
        received: true,
        credits_added: 50,
      });

      const bal = await d1
        .prepare("SELECT COALESCE(SUM(amount), 0) AS total FROM credits WHERE tenant_id = ?")
        .bind("tenant_prod")
        .first<{ total: number }>();
      expect(bal?.total).toBe(50);

      const tenant = await d1
        .prepare("SELECT tier FROM tenants WHERE id = ?")
        .bind("tenant_prod")
        .first<{ tier: string }>();
      expect(tenant?.tier).toBe("free");
    } finally {
      d1.close();
    }
  });
});
