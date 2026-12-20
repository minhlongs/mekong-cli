import {
  MandateIntegrityError,
  SeparationOfDutiesError,
  SophiaContractValidationError,
  assertApprovalDecideScope,
  assertManagementScope,
  previewOpenApiImport,
} from "@mekong/core";
import { Hono } from "hono";
import { ZodError, z } from "zod";
import { type CloudWorkerEnv, createWorkerServices, verifyBearerAuth } from "../env.js";

export const managementRoutes = new Hono<{ Bindings: CloudWorkerEnv }>();

const importApplySchema = z.object({
  spec: z.string().min(1),
  name: z.string().optional(),
  digest: z.string().min(16),
});

const setCredentialSchema = z.object({
  scheme: z.enum(["bearer", "api_key", "basic", "header"]),
  value: z.string().min(1),
  headerName: z.string().optional(),
});

const patchOperationPolicySchema = z
  .object({
    quarantined: z.boolean().optional(),
    mode: z.enum(["allow", "ask", "deny"]).optional(),
  })
  .refine((v) => v.quarantined !== undefined || v.mode !== undefined, {
    message: "At least one of quarantined or mode is required",
  });

const decideApprovalSchema = z.object({
  decision: z.enum(["approved", "denied"]),
  reason: z.string().optional(),
});

const sophiaSubmitSchema = z.object({
  sourceId: z.string().min(1),
  eventId: z.string().min(1),
  goal: z.string().min(1),
  requester: z.string().optional(),
  callbackUrl: z.string().url().optional(),
  simulatedRun: z.boolean().optional(),
});

const sophiaCancelSchema = z.object({
  reason: z.string().optional(),
});

const sophiaReconcileSchema = z.object({
  nowIso: z.string().datetime().optional(),
});

function handleError(error: unknown): {
  status: 400 | 403 | 404 | 500 | 503;
  body: Record<string, unknown>;
} {
  if (error instanceof SeparationOfDutiesError) {
    return { status: 403, body: { error: error.code, message: error.message } };
  }
  if (error instanceof MandateIntegrityError) {
    return {
      status: 500,
      body: { error: "mandate_integrity_error", message: "Ticket mandate integrity check failed" },
    };
  }
  if (error instanceof ZodError) {
    return {
      status: 400,
      body: { error: "validation_error", message: error.issues[0]?.message ?? "Invalid payload" },
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/DATA_ENCRYPTION_KEYS is not configured/i.test(message)) {
    return {
      status: 503,
      body: { error: "service_unavailable", message: "Service misconfigured" },
    };
  }
  if (
    (error instanceof SophiaContractValidationError ||
      /^(Operation|Connection|Approval)\s+".+"\s+not found$/i.test(message)) &&
    /not found/i.test(message)
  ) {
    return { status: 404, body: { error: "not_found", message } };
  }
  return {
    status: 400,
    body: { error: "bad_request", message },
  };
}

async function readOptionalJson(req: Request): Promise<unknown> {
  const text = await req.text();
  if (!text.trim()) return {};
  return JSON.parse(text) as unknown;
}

managementRoutes.post("/vault/import/preview", async (c) => {
  const verified = await verifyBearerAuth(c.req.raw.headers, c.env);
  if (!verified.ok)
    return c.json({ error: verified.error, message: verified.message }, verified.status);
  try {
    assertManagementScope(verified.auth.scopes);
    const body = (await c.req.json()) as { spec?: string; name?: string };
    if (!body.spec) return c.json({ error: "missing_spec" }, 400);
    const preview = await previewOpenApiImport(body.spec, body.name);
    return c.json(preview);
  } catch (err) {
    const mapped = handleError(err);
    return c.json(mapped.body, mapped.status);
  }
});

managementRoutes.post("/vault/import/apply", async (c) => {
  const verified = await verifyBearerAuth(c.req.raw.headers, c.env);
  if (!verified.ok)
    return c.json({ error: verified.error, message: verified.message }, verified.status);
  try {
    assertManagementScope(verified.auth.scopes);
    const parsed = importApplySchema.parse(await c.req.json());
    const services = await createWorkerServices(c.env);
    const preview = await previewOpenApiImport(parsed.spec, parsed.name);
    const result = await services.vault.applyImport(verified.auth.tenantId, preview, parsed.digest);
    return c.json(result, 201);
  } catch (err) {
    const mapped = handleError(err);
    return c.json(mapped.body, mapped.status);
  }
});

managementRoutes.get("/vault/connections", async (c) => {
  const verified = await verifyBearerAuth(c.req.raw.headers, c.env);
  if (!verified.ok)
    return c.json({ error: verified.error, message: verified.message }, verified.status);
  try {
    assertManagementScope(verified.auth.scopes);
    const tag = c.req.query("tag") || undefined;
    const services = await createWorkerServices(c.env);
    const connections = await services.vault.listConnections(verified.auth.tenantId, tag);
    const operations = await services.vault.listOperations(verified.auth.tenantId, {
      tag,
      includeQuarantined: true,
    });
    return c.json({ connections, operations });
  } catch (err) {
    const mapped = handleError(err);
    return c.json(mapped.body, mapped.status);
  }
});

managementRoutes.patch("/vault/operations/:name", async (c) => {
  const verified = await verifyBearerAuth(c.req.raw.headers, c.env);
  if (!verified.ok)
    return c.json({ error: verified.error, message: verified.message }, verified.status);
  try {
    assertManagementScope(verified.auth.scopes);
    const parsed = patchOperationPolicySchema.parse(await c.req.json());
    const services = await createWorkerServices(c.env);
    const operation = await services.vault.setOperationPolicy(
      verified.auth.tenantId,
      c.req.param("name"),
      parsed,
    );
    return c.json(operation);
  } catch (err) {
    const mapped = handleError(err);
    return c.json(mapped.body, mapped.status);
  }
});

managementRoutes.post("/vault/connections/:id/credential", async (c) => {
  const verified = await verifyBearerAuth(c.req.raw.headers, c.env);
  if (!verified.ok)
    return c.json({ error: verified.error, message: verified.message }, verified.status);
  try {
    assertManagementScope(verified.auth.scopes);
    const parsed = setCredentialSchema.parse(await c.req.json());
    const services = await createWorkerServices(c.env);
    const env = await services.vault.setCredential(
      verified.auth.tenantId,
      c.req.param("id"),
      parsed,
    );
    return c.json({ ok: true, keyId: env.keyId });
  } catch (err) {
    const mapped = handleError(err);
    return c.json(mapped.body, mapped.status);
  }
});

managementRoutes.get("/approvals", async (c) => {
  const verified = await verifyBearerAuth(c.req.raw.headers, c.env);
  if (!verified.ok)
    return c.json({ error: verified.error, message: verified.message }, verified.status);
  try {
    assertApprovalDecideScope(verified.auth.scopes);
    const services = await createWorkerServices(c.env);
    const approvals = await services.approvals.listApprovals(verified.auth.tenantId, "pending");
    return c.json({ approvals });
  } catch (err) {
    const mapped = handleError(err);
    return c.json(mapped.body, mapped.status);
  }
});

managementRoutes.post("/approvals/:id/decide", async (c) => {
  const verified = await verifyBearerAuth(c.req.raw.headers, c.env);
  if (!verified.ok)
    return c.json({ error: verified.error, message: verified.message }, verified.status);
  try {
    assertApprovalDecideScope(verified.auth.scopes);
    const parsed = decideApprovalSchema.parse(await c.req.json());
    const services = await createWorkerServices(c.env);
    const updated = await services.approvals.decideApproval({
      owner: verified.auth.tenantId,
      approvalId: c.req.param("id"),
      decidedByClientId: verified.auth.clientId,
      decision: parsed.decision,
      reason: parsed.reason,
    });
    return c.json(updated);
  } catch (err) {
    const mapped = handleError(err);
    return c.json(mapped.body, mapped.status);
  }
});

managementRoutes.post("/sophia/tickets", async (c) => {
  const verified = await verifyBearerAuth(c.req.raw.headers, c.env);
  if (!verified.ok)
    return c.json({ error: verified.error, message: verified.message }, verified.status);
  try {
    assertManagementScope(verified.auth.scopes);
    const parsed = sophiaSubmitSchema.parse(await c.req.json());
    const services = await createWorkerServices(c.env);
    if (!services.sophia) {
      return c.json(
        { error: "service_unavailable", message: "MANDATE_SECRET not configured" },
        503,
      );
    }
    const ticket = await services.sophia.submit_task({
      ...parsed,
      owner: verified.auth.tenantId,
    });
    return c.json(ticket, ticket.deduplicated ? 200 : 201);
  } catch (err) {
    const mapped = handleError(err);
    return c.json(mapped.body, mapped.status);
  }
});

managementRoutes.get("/sophia/tickets/:id", async (c) => {
  const verified = await verifyBearerAuth(c.req.raw.headers, c.env);
  if (!verified.ok)
    return c.json({ error: verified.error, message: verified.message }, verified.status);
  try {
    assertManagementScope(verified.auth.scopes);
    const services = await createWorkerServices(c.env);
    if (!services.sophia) {
      return c.json(
        { error: "service_unavailable", message: "MANDATE_SECRET not configured" },
        503,
      );
    }
    const ticket = await services.sophia.get_ticket(c.req.param("id"), verified.auth.tenantId);
    return c.json(ticket);
  } catch (err) {
    const mapped = handleError(err);
    return c.json(mapped.body, mapped.status);
  }
});

managementRoutes.get("/sophia/tickets/:id/status", async (c) => {
  const verified = await verifyBearerAuth(c.req.raw.headers, c.env);
  if (!verified.ok)
    return c.json({ error: verified.error, message: verified.message }, verified.status);
  try {
    assertManagementScope(verified.auth.scopes);
    const services = await createWorkerServices(c.env);
    if (!services.sophia) {
      return c.json(
        { error: "service_unavailable", message: "MANDATE_SECRET not configured" },
        503,
      );
    }
    const status = await services.sophia.get_status(c.req.param("id"), verified.auth.tenantId);
    return c.json(status);
  } catch (err) {
    const mapped = handleError(err);
    return c.json(mapped.body, mapped.status);
  }
});

managementRoutes.get("/sophia/tickets/:id/verify", async (c) => {
  const verified = await verifyBearerAuth(c.req.raw.headers, c.env);
  if (!verified.ok)
    return c.json({ error: verified.error, message: verified.message }, verified.status);
  try {
    assertManagementScope(verified.auth.scopes);
    const services = await createWorkerServices(c.env);
    if (!services.sophia) {
      return c.json(
        { error: "service_unavailable", message: "MANDATE_SECRET not configured" },
        503,
      );
    }
    const evidence = await services.sophia.get_verification_evidence(
      c.req.param("id"),
      verified.auth.tenantId,
    );
    return c.json(evidence);
  } catch (err) {
    const mapped = handleError(err);
    return c.json(mapped.body, mapped.status);
  }
});

managementRoutes.post("/sophia/tickets/:id/cancel", async (c) => {
  const verified = await verifyBearerAuth(c.req.raw.headers, c.env);
  if (!verified.ok)
    return c.json({ error: verified.error, message: verified.message }, verified.status);
  try {
    assertManagementScope(verified.auth.scopes);
    const parsed = sophiaCancelSchema.parse(await readOptionalJson(c.req.raw));
    const services = await createWorkerServices(c.env);
    if (!services.sophia) {
      return c.json(
        { error: "service_unavailable", message: "MANDATE_SECRET not configured" },
        503,
      );
    }
    const cancelled = await services.sophia.request_cancel(
      c.req.param("id"),
      parsed.reason ?? "operator_cancelled",
      verified.auth.tenantId,
    );
    return c.json(cancelled);
  } catch (err) {
    const mapped = handleError(err);
    return c.json(mapped.body, mapped.status);
  }
});

managementRoutes.post("/sophia/tickets/:id/reconcile", async (c) => {
  const verified = await verifyBearerAuth(c.req.raw.headers, c.env);
  if (!verified.ok)
    return c.json({ error: verified.error, message: verified.message }, verified.status);
  try {
    assertManagementScope(verified.auth.scopes);
    const parsed = sophiaReconcileSchema.parse(await readOptionalJson(c.req.raw));
    const services = await createWorkerServices(c.env);
    if (!services.sophia) {
      return c.json(
        { error: "service_unavailable", message: "MANDATE_SECRET not configured" },
        503,
      );
    }
    const nowIso =
      c.env.ENVIRONMENT === "test" && parsed.nowIso ? parsed.nowIso : new Date().toISOString();
    const reconciled = await services.sophia.resume_reconcile(
      c.req.param("id"),
      nowIso,
      verified.auth.tenantId,
    );
    return c.json(reconciled);
  } catch (err) {
    const mapped = handleError(err);
    return c.json(mapped.body, mapped.status);
  }
});
