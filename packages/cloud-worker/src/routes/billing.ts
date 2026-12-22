import { D1SqliteAdapter, constantTimeEqual, fromBase64, hmacHex, toBase64 } from "@mekong/core";
import { Hono } from "hono";
import { z } from "zod";
import { type CloudWorkerEnv, verifyBearerAuth } from "../env.js";

export const billingRoutes = new Hono<{ Bindings: CloudWorkerEnv }>();

type PaymentProvider = "polar" | "momo" | "vnpay" | "vietqr";

const STANDARD_WEBHOOK_TOLERANCE_SEC = 300;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const PLAN_TIER_MAP: Readonly<Record<string, "pro" | "enterprise">> = {
  starter: "pro",
  pro: "pro",
  enterprise: "enterprise",
};

const jsonWebhookPayloadSchema = z.object({
  orderId: z.string().min(1),
  tenantId: z.string().min(1),
  credits: z.number().int().positive(),
  amountMinor: z.number().int().nonnegative().default(0),
  currency: z.string().default("VND"),
  plan: z.string().optional(),
  resultCode: z.number().int().optional(),
});

const polarNestedEnvelopeSchema = z.object({
  type: z.string().min(1),
  data: z.unknown(),
});

const polarPaidOrderEventSchema = z.object({
  type: z.literal("order.paid"),
  data: z.object({
    id: z.string().min(1),
    amount: z.number().int().nonnegative().optional(),
    currency: z.string().min(1).optional(),
    metadata: z.object({
      tenantId: z.string().min(1),
      credits: z.union([z.number(), z.string()]),
      plan: z.string().optional(),
    }),
  }),
});

const momoIpnV2Schema = z.object({
  accessKey: z.string(),
  amount: z.union([z.number(), z.string()]),
  extraData: z.string(),
  message: z.string(),
  orderId: z.string().min(1),
  orderInfo: z.string(),
  orderType: z.string(),
  partnerCode: z.string(),
  payType: z.string(),
  requestId: z.string(),
  responseTime: z.union([z.number(), z.string()]),
  resultCode: z.union([z.number(), z.string()]),
  transId: z.union([z.number(), z.string()]),
  signature: z.string().min(1),
});

const extraDataSchema = z.object({
  tenantId: z.string().min(1).optional(),
  credits: z.union([z.number(), z.string()]).optional(),
  plan: z.string().optional(),
  currency: z.string().min(1).optional(),
});

function decodeBase64Flexible(input: string): Uint8Array<ArrayBuffer> | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  return fromBase64(padded);
}

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  out.set(bytes);
  return out;
}

async function hmacSha256Base64(
  keyBytes: Uint8Array<ArrayBuffer>,
  payload: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  return toBase64(new Uint8Array(sig));
}

function parsePositiveInt(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function parseNonNegativeInt(value: unknown): number {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
  }
  return 0;
}

interface NormalizedCreditOrder {
  readonly orderId: string;
  readonly tenantId: string;
  readonly credits: number;
  readonly amountMinor: number;
  readonly currency: string;
  readonly plan?: string;
}

type PolarParseResult =
  | { readonly ignored: true }
  | { readonly ignored: false; readonly order: NormalizedCreditOrder };

function parsePolarOrderPayload(rawBody: string): PolarParseResult {
  const json: unknown = JSON.parse(rawBody);
  if (typeof json === "object" && json !== null && "data" in json) {
    const envelope = polarNestedEnvelopeSchema.parse(json);
    if (envelope.type !== "order.paid") {
      return { ignored: true };
    }
    const nested = polarPaidOrderEventSchema.parse(json);
    const credits = parsePositiveInt(nested.data.metadata.credits);
    if (credits === null) {
      throw new Error("Invalid data.metadata.credits: expected positive integer");
    }
    return {
      ignored: false,
      order: {
        orderId: nested.data.id,
        tenantId: nested.data.metadata.tenantId,
        credits,
        amountMinor: nested.data.amount ?? 0,
        currency: nested.data.currency ?? "USD",
        plan: nested.data.metadata.plan,
      },
    };
  }
  const flat = jsonWebhookPayloadSchema.parse(json);
  return {
    ignored: false,
    order: {
      orderId: flat.orderId,
      tenantId: flat.tenantId,
      credits: flat.credits,
      amountMinor: flat.amountMinor,
      currency: flat.currency,
      plan: flat.plan,
    },
  };
}

async function creditIdempotently(
  db: D1SqliteAdapter,
  input: {
    provider: PaymentProvider;
    externalOrderId: string;
    tenantId: string;
    credits: number;
    amountMinor: number;
    currency: string;
    plan?: string;
  },
): Promise<{ duplicate: boolean; creditsAdded: number }> {
  const statements = [
    {
      sql: `INSERT INTO payment_events
            (provider, external_order_id, tenant_id, credits_added, amount_minor, currency)
            VALUES (?, ?, ?, ?, ?, ?)`,
      params: [
        input.provider,
        input.externalOrderId,
        input.tenantId,
        input.credits,
        input.amountMinor,
        input.currency,
      ],
    },
    {
      sql: "INSERT INTO credits (tenant_id, amount, reason) VALUES (?, ?, ?)",
      params: [input.tenantId, input.credits, `${input.provider}: order ${input.externalOrderId}`],
    },
  ];

  const upgradedTier = input.plan ? PLAN_TIER_MAP[input.plan] : undefined;
  if (upgradedTier) {
    // Monotonic tier upgrade only: free -> pro -> enterprise (never downgrade)
    statements.push({
      sql: "UPDATE tenants SET tier = ? WHERE id = ? AND (tier = 'free' OR (tier = 'pro' AND ? = 'enterprise'))",
      params: [upgradedTier, input.tenantId, upgradedTier],
    });
  }

  try {
    await db.batch(statements);
    return { duplicate: false, creditsAdded: input.credits };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/unique/i.test(msg)) {
      return { duplicate: true, creditsAdded: 0 };
    }
    throw error;
  }
}

billingRoutes.get("/balance", async (c) => {
  const verified = await verifyBearerAuth(c.req.raw.headers, c.env);
  if (!verified.ok) {
    return c.json({ error: verified.error, message: verified.message }, verified.status);
  }
  const db = new D1SqliteAdapter(c.env.DB);
  const row = await db.first<{ balance: number }>(
    "SELECT COALESCE(SUM(amount), 0) AS balance FROM credits WHERE tenant_id = ?",
    [verified.auth.tenantId],
  );
  return c.json({ tenantId: verified.auth.tenantId, balance: Number(row?.balance ?? 0) });
});

async function handleSignedJsonWebhook(
  c: {
    env: CloudWorkerEnv;
    req: { header(name: string): string | undefined; text(): Promise<string> };
    json(data: unknown, status?: 200 | 400 | 401 | 503): Response;
  },
  provider: "polar" | "momo" | "vietqr",
  secret: string | undefined,
  signatureHeaderNames: readonly string[],
): Promise<Response> {
  if (!secret || !secret.trim()) {
    return c.json(
      { error: "webhook_not_configured", message: `${provider} webhook secret is not configured` },
      503,
    );
  }

  let signature: string | undefined;
  for (const h of signatureHeaderNames) {
    const val = c.req.header(h)?.trim();
    if (val) {
      signature = val.replace(/^sha256=/i, "");
      break;
    }
  }

  if (!signature) {
    return c.json(
      { error: "missing_signature", message: `Missing ${provider} HMAC signature header` },
      401,
    );
  }

  const rawBody = await c.req.text();
  const expected = await hmacHex(secret, rawBody, "SHA-256");
  if (!constantTimeEqual(signature.toLowerCase(), expected.toLowerCase())) {
    return c.json(
      { error: "invalid_signature", message: `Invalid ${provider} HMAC signature` },
      401,
    );
  }

  let parsed: z.infer<typeof jsonWebhookPayloadSchema>;
  try {
    parsed = jsonWebhookPayloadSchema.parse(JSON.parse(rawBody));
  } catch (err) {
    return c.json(
      {
        error: "validation_error",
        message: err instanceof Error ? err.message : "Invalid payload",
      },
      400,
    );
  }

  if (provider === "momo" && parsed.resultCode !== undefined && parsed.resultCode !== 0) {
    return c.json({ received: true, status: "ignored", credits_added: 0 }, 200);
  }

  const db = new D1SqliteAdapter(c.env.DB);
  const outcome = await creditIdempotently(db, {
    provider,
    externalOrderId: parsed.orderId,
    tenantId: parsed.tenantId,
    credits: parsed.credits,
    amountMinor: parsed.amountMinor,
    currency: parsed.currency,
    plan: parsed.plan,
  });

  return c.json(
    {
      received: true,
      provider,
      order_id: parsed.orderId,
      duplicate: outcome.duplicate,
      credits_added: outcome.creditsAdded,
    },
    200,
  );
}

billingRoutes.post("/webhooks/momo", async (c) => {
  const secret = c.env.MOMO_SECRET_KEY?.trim();
  if (!secret) {
    return c.json(
      { error: "webhook_not_configured", message: "momo webhook secret is not configured" },
      503,
    );
  }

  const hasProxyHeader = Boolean(
    c.req.header("x-momo-signature")?.trim() || c.req.header("x-signature")?.trim(),
  );
  if (hasProxyHeader) {
    return handleSignedJsonWebhook(c, "momo", secret, ["x-momo-signature", "x-signature"]);
  }

  const rawBody = await c.req.text();
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawBody);
  } catch {
    return c.json(
      { error: "missing_signature", message: "Missing momo HMAC signature header" },
      401,
    );
  }

  if (
    typeof rawJson !== "object" ||
    rawJson === null ||
    Array.isArray(rawJson) ||
    typeof (rawJson as Record<string, unknown>).signature !== "string" ||
    ((rawJson as Record<string, unknown>).signature as string).trim().length === 0
  ) {
    return c.json(
      {
        error: "missing_signature",
        message: "Missing momo HMAC signature header or body.signature",
      },
      401,
    );
  }

  const parsedIpn = momoIpnV2Schema.safeParse(rawJson);
  if (!parsedIpn.success) {
    return c.json({ error: "validation_error", message: parsedIpn.error.message }, 400);
  }

  const ipn = parsedIpn.data;
  const canonical =
    `accessKey=${ipn.accessKey}` +
    `&amount=${ipn.amount}` +
    `&extraData=${ipn.extraData}` +
    `&message=${ipn.message}` +
    `&orderId=${ipn.orderId}` +
    `&orderInfo=${ipn.orderInfo}` +
    `&orderType=${ipn.orderType}` +
    `&partnerCode=${ipn.partnerCode}` +
    `&payType=${ipn.payType}` +
    `&requestId=${ipn.requestId}` +
    `&responseTime=${ipn.responseTime}` +
    `&resultCode=${ipn.resultCode}` +
    `&transId=${ipn.transId}`;

  const expected = await hmacHex(secret, canonical, "SHA-256");
  if (!constantTimeEqual(ipn.signature.trim().toLowerCase(), expected.toLowerCase())) {
    return c.json(
      { error: "invalid_signature", message: "Invalid momo IPN v2 HMAC signature" },
      401,
    );
  }

  const isPaidResult =
    typeof ipn.resultCode === "number"
      ? ipn.resultCode === 0
      : /^\d+$/.test(ipn.resultCode.trim()) && Number.parseInt(ipn.resultCode.trim(), 10) === 0;
  if (!isPaidResult) {
    return c.json({ received: true, status: "ignored", credits_added: 0 }, 200);
  }

  if (ipn.extraData.trim().length === 0) {
    return c.json(
      {
        error: "validation_error",
        message: "Missing HMAC-authenticated extraData in MoMo IPN v2 payload",
      },
      400,
    );
  }

  const extraBytes = decodeBase64Flexible(ipn.extraData);
  if (!extraBytes) {
    return c.json(
      { error: "validation_error", message: "Invalid base64 encoding in MoMo extraData" },
      400,
    );
  }

  let extra: z.infer<typeof extraDataSchema>;
  try {
    extra = extraDataSchema.parse(JSON.parse(decoder.decode(extraBytes)));
  } catch (err) {
    return c.json(
      {
        error: "validation_error",
        message: err instanceof Error ? err.message : "Invalid JSON in MoMo extraData",
      },
      400,
    );
  }

  // Read credit/plan metadata exclusively from HMAC-authenticated extraData
  const tenantId = extra.tenantId;
  const credits = parsePositiveInt(extra.credits);
  const plan = extra.plan;
  const currency = extra.currency ?? "VND";
  const amountMinor = parseNonNegativeInt(ipn.amount);

  if (!tenantId || credits === null) {
    return c.json(
      {
        error: "validation_error",
        message: "Missing valid tenantId or positive integer credits in MoMo extraData",
      },
      400,
    );
  }

  const db = new D1SqliteAdapter(c.env.DB);
  const outcome = await creditIdempotently(db, {
    provider: "momo",
    externalOrderId: ipn.orderId,
    tenantId,
    credits,
    amountMinor,
    currency,
    plan,
  });

  return c.json(
    {
      received: true,
      provider: "momo",
      order_id: ipn.orderId,
      duplicate: outcome.duplicate,
      credits_added: outcome.creditsAdded,
    },
    200,
  );
});

billingRoutes.post("/webhooks/polar", async (c) => {
  const secret = c.env.POLAR_WEBHOOK_SECRET?.trim();
  if (!secret) {
    return c.json(
      { error: "webhook_not_configured", message: "polar webhook secret is not configured" },
      503,
    );
  }

  const webhookId = c.req.header("webhook-id")?.trim();
  const webhookTimestamp = c.req.header("webhook-timestamp")?.trim();
  const webhookSignature = c.req.header("webhook-signature")?.trim();
  const proxySignature = c.req.header("x-polar-signature")?.trim();

  const rawBody = await c.req.text();

  if (webhookId && webhookTimestamp && webhookSignature) {
    if (!/^\d+$/.test(webhookTimestamp)) {
      return c.json(
        { error: "timestamp_out_of_range", message: "Invalid Polar webhook-timestamp header" },
        401,
      );
    }
    const tsSec = Number.parseInt(webhookTimestamp, 10);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(tsSec) || Math.abs(nowSec - tsSec) > STANDARD_WEBHOOK_TOLERANCE_SEC) {
      return c.json(
        {
          error: "timestamp_out_of_range",
          message: "Polar webhook-timestamp is outside +-300s tolerance window",
        },
        401,
      );
    }

    let keyBytes: Uint8Array<ArrayBuffer>;
    if (secret.startsWith("whsec_")) {
      const decoded = decodeBase64Flexible(secret.slice("whsec_".length));
      if (!decoded || decoded.byteLength === 0) {
        return c.json(
          { error: "webhook_not_configured", message: "Invalid Polar whsec_ webhook secret" },
          503,
        );
      }
      keyBytes = decoded;
    } else {
      keyBytes = toArrayBufferView(encoder.encode(secret));
    }

    const expectedB64 = await hmacSha256Base64(
      keyBytes,
      `${webhookId}.${webhookTimestamp}.${rawBody}`,
    );
    const tokens = webhookSignature.split(/\s+/).filter(Boolean);
    let matched = false;
    for (const token of tokens) {
      if (token.startsWith("v1,") && constantTimeEqual(token.slice(3), expectedB64)) {
        matched = true;
      }
    }
    if (!matched) {
      return c.json(
        { error: "invalid_signature", message: "Invalid polar Standard Webhooks signature" },
        401,
      );
    }
  } else if (webhookId || webhookTimestamp) {
    return c.json(
      { error: "missing_signature", message: "Incomplete Polar Standard Webhooks headers" },
      401,
    );
  } else {
    const rawSig = (proxySignature || webhookSignature)?.replace(/^sha256=/i, "");
    if (!rawSig) {
      return c.json(
        { error: "missing_signature", message: "Missing polar HMAC signature header" },
        401,
      );
    }
    const expected = await hmacHex(secret, rawBody, "SHA-256");
    if (!constantTimeEqual(rawSig.toLowerCase(), expected.toLowerCase())) {
      return c.json({ error: "invalid_signature", message: "Invalid polar HMAC signature" }, 401);
    }
  }

  let parsed: PolarParseResult;
  try {
    parsed = parsePolarOrderPayload(rawBody);
  } catch (err) {
    return c.json(
      {
        error: "validation_error",
        message: err instanceof Error ? err.message : "Invalid Polar payload",
      },
      400,
    );
  }

  if (parsed.ignored) {
    return c.json({ received: true, status: "ignored", credits_added: 0 }, 200);
  }

  const { order } = parsed;

  const db = new D1SqliteAdapter(c.env.DB);
  const outcome = await creditIdempotently(db, {
    provider: "polar",
    externalOrderId: order.orderId,
    tenantId: order.tenantId,
    credits: order.credits,
    amountMinor: order.amountMinor,
    currency: order.currency,
    plan: order.plan,
  });

  return c.json(
    {
      received: true,
      provider: "polar",
      order_id: order.orderId,
      duplicate: outcome.duplicate,
      credits_added: outcome.creditsAdded,
    },
    200,
  );
});

billingRoutes.post("/webhooks/vietqr", (c) =>
  handleSignedJsonWebhook(c, "vietqr", c.env.VIETQR_WEBHOOK_SECRET, [
    "x-vietqr-signature",
    "x-signature",
  ]),
);

billingRoutes.get("/webhooks/vnpay", async (c) => {
  const hashSecret = c.env.VNPAY_HASH_SECRET;
  if (!hashSecret || !hashSecret.trim()) {
    return c.json(
      { error: "webhook_not_configured", message: "VNPAY_HASH_SECRET is not configured" },
      503,
    );
  }

  const params = c.req.query();
  const secureHash = params.vnp_SecureHash?.replace(/^SHA512=/i, "").trim();
  if (!secureHash) {
    return c.json({ error: "missing_signature", message: "Missing vnp_SecureHash" }, 401);
  }

  // VNPAY IPN v2.1.0: ASCII codepoint sort + form-URL-encoded values
  const sortedQuery = Object.entries(params)
    .filter(([k]) => k !== "vnp_SecureHash" && k !== "vnp_SecureHashType")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v ?? "").replace(/%20/g, "+")}`)
    .join("&");

  const expected = await hmacHex(hashSecret, sortedQuery, "SHA-512");
  if (!constantTimeEqual(secureHash.toLowerCase(), expected.toLowerCase())) {
    return c.json({ error: "invalid_signature", message: "Invalid VNPAY signature" }, 401);
  }

  if (params.vnp_ResponseCode !== "00") {
    return c.json({ received: true, status: "ignored", credits_added: 0 }, 200);
  }

  const txnRef = params.vnp_TxnRef?.trim();
  const orderInfo = params.vnp_OrderInfo?.trim() ?? "";
  const [tenantId, rawCredits, plan] = orderInfo.split("|");
  const validCredits = rawCredits !== undefined && /^\d+$/.test(rawCredits);
  const credits = validCredits ? Number.parseInt(rawCredits, 10) : 0;
  if (!txnRef || !tenantId || !validCredits || credits <= 0) {
    return c.json(
      {
        error: "validation_error",
        message: "Expected vnp_TxnRef and vnp_OrderInfo=tenantId|credits|plan",
      },
      400,
    );
  }

  const db = new D1SqliteAdapter(c.env.DB);
  const outcome = await creditIdempotently(db, {
    provider: "vnpay",
    externalOrderId: txnRef,
    tenantId,
    credits,
    amountMinor: Number.parseInt(params.vnp_Amount ?? "0", 10) || 0,
    currency: "VND",
    plan: plan || undefined,
  });

  return c.json(
    {
      received: true,
      provider: "vnpay",
      order_id: txnRef,
      duplicate: outcome.duplicate,
      credits_added: outcome.creditsAdded,
    },
    200,
  );
});
