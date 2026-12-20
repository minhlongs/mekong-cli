import { existsSync, readFileSync } from "node:fs";
import { type OperationMode, previewCurlImport, previewOpenApiImport } from "@mekong/core";
import { openLocalContext } from "./context.js";

function readFlag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx >= 0 && args[idx + 1] && !args[idx + 1]!.startsWith("--")) {
    return args[idx + 1];
  }
  return undefined;
}

export async function handleVaultCommand(args: readonly string[]): Promise<number> {
  const sub = args[0];
  if (!sub || sub === "--help") {
    console.log("Usage: mekong vault <import|list|set-credential|approve|policy> [options]");
    return 0;
  }

  if (sub === "import") {
    const target = args[1];
    if (!target) {
      console.error("Error: specify an OpenAPI file path or cURL command");
      return 1;
    }
    const nameOverride = readFlag(args, "--name");
    const applyDigest = readFlag(args, "--apply");
    const isPreviewOnly = args.includes("--preview") || !applyDigest;

    const preview = existsSync(target)
      ? await previewOpenApiImport(readFileSync(target, "utf8"), nameOverride)
      : await previewCurlImport(target, nameOverride ?? "curl-api");

    if (isPreviewOnly) {
      console.log(
        JSON.stringify(
          {
            mode: "preview",
            name: preview.name,
            baseUrl: preview.baseUrl,
            tags: preview.tags,
            operations: preview.operations.map((o) => ({
              name: o.name,
              method: o.method,
              path: o.pathTemplate,
              riskLevel: o.riskLevel,
            })),
            strippedSecrets: preview.strippedSecrets,
            digest: preview.digest,
          },
          null,
          2,
        ),
      );
      return 0;
    }

    const ctx = await openLocalContext();
    try {
      const result = await ctx.vault.applyImport(ctx.owner, preview, applyDigest!);
      console.log(
        JSON.stringify(
          {
            mode: "applied",
            connection: result.connection.name,
            operationsCount: result.operations.length,
            quarantinedByDefault: true,
            requarantined: result.requarantined,
          },
          null,
          2,
        ),
      );
      return 0;
    } finally {
      await ctx.close();
    }
  }

  const ctx = await openLocalContext();
  try {
    if (sub === "list") {
      const tag = readFlag(args, "--tag");
      const connections = await ctx.vault.listConnections(ctx.owner, tag);
      const operations = await ctx.vault.listOperations(ctx.owner, {
        tag,
        includeQuarantined: true,
      });
      console.log(JSON.stringify({ connections, operations }, null, 2));
      return 0;
    }

    if (sub === "set-credential") {
      const connName = args[1];
      const value = args[2] ?? process.env.MEKONG_CREDENTIAL_VALUE;
      if (!connName || !value) {
        console.error(
          "Usage: mekong vault set-credential <connection> <value> [--scheme bearer|api_key|header]",
        );
        return 1;
      }
      const conn = await ctx.vault.getConnection(ctx.owner, connName);
      if (!conn) {
        console.error(`Connection "${connName}" not found`);
        return 1;
      }
      const scheme = (readFlag(args, "--scheme") ?? "bearer") as
        | "bearer"
        | "api_key"
        | "basic"
        | "header";
      const headerName = readFlag(args, "--header");
      const env = await ctx.vault.setCredential(ctx.owner, conn.id, {
        scheme,
        value,
        headerName,
      });
      console.log(JSON.stringify({ ok: true, connection: conn.name, keyId: env.keyId }, null, 2));
      return 0;
    }

    if (sub === "approve") {
      const opName = args[1];
      if (!opName) {
        console.error("Usage: mekong vault approve <operation>");
        return 1;
      }
      const op = await ctx.vault.setOperationPolicy(ctx.owner, opName, { quarantined: false });
      console.log(
        JSON.stringify(
          { ok: true, operation: op.name, quarantined: op.quarantined, mode: op.mode },
          null,
          2,
        ),
      );
      return 0;
    }

    if (sub === "policy") {
      const opName = args[1];
      const mode = readFlag(args, "--mode") as OperationMode | undefined;
      if (!opName || !mode || !["allow", "ask", "deny"].includes(mode)) {
        console.error("Usage: mekong vault policy <operation> --mode allow|ask|deny");
        return 1;
      }
      const op = await ctx.vault.setOperationPolicy(ctx.owner, opName, { mode });
      console.log(JSON.stringify({ ok: true, operation: op.name, mode: op.mode }, null, 2));
      return 0;
    }

    console.error(`Unknown vault subcommand: ${sub}`);
    return 1;
  } finally {
    await ctx.close();
  }
}

export async function handleApproveCommand(args: readonly string[]): Promise<number> {
  const sub = args[0] ?? "list";
  const ctx = await openLocalContext();
  try {
    if (sub === "list") {
      const items = await ctx.approvals.listApprovals(ctx.owner, "pending");
      console.log(JSON.stringify({ pending: items }, null, 2));
      return 0;
    }

    if (sub === "decide") {
      const approvalId = args[1];
      const decision = args.includes("--deny") ? "denied" : "approved";
      const decider = readFlag(args, "--by") ?? "human-cli";
      if (!approvalId) {
        console.error("Usage: mekong approve decide <approvalId> [--approve|--deny] [--by <id>]");
        return 1;
      }
      const updated = await ctx.approvals.decideApproval({
        owner: ctx.owner,
        approvalId,
        decidedByClientId: decider,
        decision,
      });
      console.log(JSON.stringify(updated, null, 2));
      return 0;
    }

    console.error(`Unknown approve subcommand: ${sub}`);
    return 1;
  } finally {
    await ctx.close();
  }
}
