import { Hono } from "hono";
import type { CloudWorkerEnv } from "./env.js";
import { billingRoutes } from "./routes/billing.js";
import { managementRoutes } from "./routes/management.js";
import { mcpRoutes } from "./routes/mcp.js";

export { signCloudBearerToken, type BearerTokenClaims, type CloudWorkerEnv } from "./env.js";

export function createCloudWorkerApp(): Hono<{ Bindings: CloudWorkerEnv }> {
  const app = new Hono<{ Bindings: CloudWorkerEnv }>();

  app.get("/healthz", (c) =>
    c.json({
      ok: true,
      service: "mekong-cloud-worker",
      version: "7.0.0",
      environment: c.env.ENVIRONMENT ?? "development",
    }),
  );

  app.get("/.well-known/oauth-protected-resource/mcp", (c) => {
    const issuer = c.env.OAUTH_ISSUER ?? "https://cloud.mekong.dev";
    return c.json({
      resource: `${issuer}/mcp`,
      authorization_servers: [issuer],
      scopes_supported: ["mcp:invoke", "vault:manage", "approval:decide", "admin"],
      bearer_methods_supported: ["header"],
    });
  });

  app.route("/mcp", mcpRoutes);
  app.route("/api/v1", managementRoutes);
  app.route("/api/v1/billing", billingRoutes);

  return app;
}

const app = createCloudWorkerApp();
export default app;
