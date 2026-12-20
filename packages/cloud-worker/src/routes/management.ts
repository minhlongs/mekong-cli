import {
  SeparationOfDutiesError,
  assertApprovalDecideScope,
  assertManagementScope,
  previewOpenApiImport,
} from "@mekong/core";
import { Hono } from "hono";
import { z } from "zod";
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

function handleError(error: unknown): { status: 400 | 403 | 500; body: Record<string, unknown> } {
  if (error instanceof SeparationOfDutiesError) {
    return { status: 403, body: { error: error.code, message: error.message } };
  }
  return {
    status: 400,
    body: { error: "bad_request", message: error instanceof Error ? error.message : String(error) },
  };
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
