import { existsSync, readFileSync } from "node:fs";
import { type OperationMode, previewCurlImport, previewOpenApiImport } from "@mekong/core";
import { openLocalContext } from "./context.js";
import { CliFlagError, getBooleanFlag, getStringFlag, parseFlags } from "./flags.js";

const VALID_SCHEMES = new Set(["bearer", "api_key", "basic", "header"]);

export async function handleVaultCommand(args: readonly string[]): Promise<number> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h") {
    console.log(
      "Usage: mekong vault <import|list|set-credential|approve|policy|retarget> [options]",
    );
    return 0;
  }

  const rest = args.slice(1);

  if (sub === "import") {
    let parsed: ReturnType<typeof parseFlags>;
    try {
      parsed = parseFlags(rest, {
        boolean: ["--preview"],
        string: ["--name", "--apply"],
      });
    } catch (err) {
      console.error(err instanceof CliFlagError ? err.message : String(err));
      return 1;
    }

    const target = parsed.positionals[0];
    if (!target) {
      console.error("Error: specify an OpenAPI file path or cURL command");
      return 1;
    }
    const nameOverride = getStringFlag(parsed, "--name");
    const applyDigest = getStringFlag(parsed, "--apply");
    const isPreviewOnly = getBooleanFlag(parsed, "--preview") || !applyDigest;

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
      let parsed: ReturnType<typeof parseFlags>;
      try {
        parsed = parseFlags(rest, { string: ["--tag"] });
      } catch (err) {
        console.error(err instanceof CliFlagError ? err.message : String(err));
        return 1;
      }
      const tag = getStringFlag(parsed, "--tag");
      const connections = await ctx.vault.listConnections(ctx.owner, tag);
      const operations = await ctx.vault.listOperations(ctx.owner, {
        tag,
        includeQuarantined: true,
      });
      console.log(JSON.stringify({ connections, operations }, null, 2));
      return 0;
    }

    if (sub === "set-credential") {
      let parsed: ReturnType<typeof parseFlags>;
      try {
        parsed = parseFlags(rest, { string: ["--scheme", "--header"] });
      } catch (err) {
        console.error(err instanceof CliFlagError ? err.message : String(err));
        return 1;
      }
      const connName = parsed.positionals[0];
      const value = parsed.positionals[1] ?? process.env.MEKONG_CREDENTIAL_VALUE;
      if (!connName || !value) {
        console.error(
          "Usage: mekong vault set-credential <connection> <value> [--scheme bearer|api_key|basic|header] [--header <name>]",
        );
        return 1;
      }
      const rawScheme = getStringFlag(parsed, "--scheme") ?? "bearer";
      if (!VALID_SCHEMES.has(rawScheme)) {
        console.error(`Invalid --scheme value: ${rawScheme}`);
        return 1;
      }
      const conn = await ctx.vault.getConnection(ctx.owner, connName);
      if (!conn) {
        console.error(`Connection "${connName}" not found`);
        return 1;
      }
      const scheme = rawScheme as "bearer" | "api_key" | "basic" | "header";
      const headerName = getStringFlag(parsed, "--header");
      const env = await ctx.vault.setCredential(ctx.owner, conn.id, {
        scheme,
        value,
        headerName,
      });
      console.log(JSON.stringify({ ok: true, connection: conn.name, keyId: env.keyId }, null, 2));
      return 0;
    }

    if (sub === "approve") {
      let parsed: ReturnType<typeof parseFlags>;
      try {
        parsed = parseFlags(rest, {});
      } catch (err) {
        console.error(err instanceof CliFlagError ? err.message : String(err));
        return 1;
      }
      const opName = parsed.positionals[0];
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
      let parsed: ReturnType<typeof parseFlags>;
      try {
        parsed = parseFlags(rest, { string: ["--mode"] });
      } catch (err) {
        console.error(err instanceof CliFlagError ? err.message : String(err));
        return 1;
      }
      const opName = parsed.positionals[0];
      const mode = getStringFlag(parsed, "--mode") as OperationMode | undefined;
      if (!opName || !mode || !["allow", "ask", "deny"].includes(mode)) {
        console.error("Usage: mekong vault policy <operation> --mode allow|ask|deny");
        return 1;
      }
      const op = await ctx.vault.setOperationPolicy(ctx.owner, opName, { mode });
      console.log(JSON.stringify({ ok: true, operation: op.name, mode: op.mode }, null, 2));
      return 0;
    }

    if (sub === "retarget") {
      let parsed: ReturnType<typeof parseFlags>;
      try {
        parsed = parseFlags(rest, { string: ["--base-url", "--header"] });
      } catch (err) {
        console.error(err instanceof CliFlagError ? err.message : String(err));
        return 1;
      }
      const connName = parsed.positionals[0];
      const rawBaseUrl = getStringFlag(parsed, "--base-url");
      const rawHeader = getStringFlag(parsed, "--header");
      if (rawBaseUrl !== undefined && rawBaseUrl.trim() === "") {
        console.error("Invalid --base-url value: cannot be empty");
        return 1;
      }
      if (rawHeader !== undefined && rawHeader.trim() === "") {
        console.error("Invalid --header value: cannot be empty");
        return 1;
      }
      const baseUrl = rawBaseUrl?.trim();
      const credentialHeaderName = rawHeader?.trim();
      if (!connName || (!baseUrl && !credentialHeaderName)) {
        console.error(
          "Usage: mekong vault retarget <connection> [--base-url <url>] [--header <headerName>]",
        );
        return 1;
      }
      const conn = await ctx.vault.getConnection(ctx.owner, connName);
      if (!conn) {
        console.error(`Connection "${connName}" not found`);
        return 1;
      }
      const res = await ctx.vault.retargetConnection(ctx.owner, conn.id, {
        baseUrl,
        credentialHeaderName,
      });
      console.log(
        JSON.stringify(
          { ok: true, connection: conn.name, requarantined: res.requarantined },
          null,
          2,
        ),
      );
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
  if (sub === "--help" || sub === "-h") {
    console.log(
      "Usage: mekong approve <list | decide <approvalId> [--approve|--deny] [--by <id>]>",
    );
    return 0;
  }
  const rest = args.slice(1);
  const ctx = await openLocalContext();
  try {
    if (sub === "list") {
      let parsed: ReturnType<typeof parseFlags>;
      try {
        parsed = parseFlags(rest, {});
      } catch (err) {
        console.error(err instanceof CliFlagError ? err.message : String(err));
        return 1;
      }
      void parsed;
      const items = await ctx.approvals.listApprovals(ctx.owner, "pending");
      console.log(JSON.stringify({ pending: items }, null, 2));
      return 0;
    }

    if (sub === "decide") {
      let parsed: ReturnType<typeof parseFlags>;
      try {
        parsed = parseFlags(rest, {
          boolean: ["--approve", "--deny"],
          string: ["--by"],
        });
      } catch (err) {
        console.error(err instanceof CliFlagError ? err.message : String(err));
        return 1;
      }
      const hasApprove = getBooleanFlag(parsed, "--approve");
      const hasDeny = getBooleanFlag(parsed, "--deny");
      if (hasApprove && hasDeny) {
        console.error("Cannot combine --approve and --deny");
        return 1;
      }
      const approvalId = parsed.positionals[0];
      const decision = hasDeny ? "denied" : "approved";
      const decider = getStringFlag(parsed, "--by") ?? "human-cli";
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
