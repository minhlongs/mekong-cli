import { D1SqliteAdapter, constantTimeEqual, hmacHex } from "@mekong/core";
import { Hono } from "hono";
import { z } from "zod";
import { type CloudWorkerEnv, verifyBearerAuth } from "../env.js";

export const billingRoutes = new Hono<{ Bindings: CloudWorkerEnv }>();

type PaymentProvider = "polar" | "momo" | "vnpay" | "vietqr";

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

billingRoutes.post("/webhooks/momo", (c) =>
  handleSignedJsonWebhook(c, "momo", c.env.MOMO_SECRET_KEY, ["x-momo-signature", "x-signature"]),
);

billingRoutes.post("/webhooks/polar", (c) =>
  handleSignedJsonWebhook(c, "polar", c.env.POLAR_WEBHOOK_SECRET, [
    "webhook-signature",
    "x-polar-signature",
  ]),
);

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
