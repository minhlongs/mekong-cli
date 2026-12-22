import { type JsonRpcRequest, handleMcpJsonRpc } from "@mekong/core";
import { Hono } from "hono";
import { type CloudWorkerEnv, createWorkerServices, verifyBearerAuth } from "../env.js";

export const mcpRoutes = new Hono<{ Bindings: CloudWorkerEnv }>();

mcpRoutes.post("/", async (c) => {
  const verified = await verifyBearerAuth(c.req.raw.headers, c.env);
  if (!verified.ok) {
    return c.json({ error: verified.error, message: verified.message }, verified.status);
  }
  const { auth } = verified;
  if (!auth.scopes.includes("mcp:invoke") && !auth.scopes.includes("admin")) {
    return c.json({ error: "unauthorized", message: "Missing mcp:invoke scope" }, 401);
  }

  let body: JsonRpcRequest;
  try {
    body = (await c.req.json()) as JsonRpcRequest;
  } catch {
    return c.json(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } },
      400,
    );
  }

  let services: Awaited<ReturnType<typeof createWorkerServices>>;
  try {
    services = await createWorkerServices(c.env);
  } catch (err) {
    return c.json(
      {
        error: "service_unavailable",
        message: err instanceof Error ? err.message : "Misconfigured",
      },
      503,
    );
  }

  // Atomic conditional credit reservation before executing tools/call (prevents TOCTOU overdraft)
  const isToolCall = body.method === "tools/call";
  const toolReason = `mcp:${String((body.params as { name?: string } | undefined)?.name ?? "tool")}`;
  if (isToolCall) {
    const reserved = await services.db.run(
      `INSERT INTO credits (tenant_id, amount, reason)
       SELECT ?, -1, ?
       WHERE (SELECT COALESCE(SUM(amount), 0) FROM credits WHERE tenant_id = ?) >= 1`,
      [auth.tenantId, toolReason, auth.tenantId],
    );
    if (reserved.changes !== 1) {
      return c.json({ error: "payment_required", message: "Insufficient credits" }, 402);
    }
  }

  const profile = c.req.header("x-mekong-profile") ?? undefined;
  let rpcRes: Awaited<ReturnType<typeof handleMcpJsonRpc>>;
  try {
    rpcRes = await handleMcpJsonRpc(services.gateway, body, {
      owner: auth.tenantId,
      clientId: auth.clientId,
      profile,
      untrustedContext: auth.untrustedContext,
    });
  } catch (err) {
    if (isToolCall) {
      await services.db.run("INSERT INTO credits (tenant_id, amount, reason) VALUES (?, 1, ?)", [
        auth.tenantId,
        `refund:${toolReason}`,
      ]);
    }
    throw err;
  }

  if (isToolCall) {
    const structured = (rpcRes.result as { structuredContent?: { status?: string } } | undefined)
      ?.structuredContent;
    if (rpcRes.error || structured?.status !== "EXECUTED") {
      await services.db.run("INSERT INTO credits (tenant_id, amount, reason) VALUES (?, 1, ?)", [
        auth.tenantId,
        `refund:${toolReason}`,
      ]);
    }
  }

  return c.json(rpcRes, 200);
});
