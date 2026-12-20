import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { COMPACT_META_TOOLS } from "@mekong/core";
import { openLocalContext, resolveHomeDir } from "./context.js";

function readFlag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx >= 0 && args[idx + 1] && !args[idx + 1]!.startsWith("--")) {
    return args[idx + 1];
  }
  return undefined;
}

export async function handleInitCommand(): Promise<number> {
  const ctx = await openLocalContext();
  await ctx.close();
  console.log(
    JSON.stringify(
      {
        ok: true,
        homeDir: ctx.homeDir,
        dbPath: ctx.dbPath,
        mode: "offline-local-sqlite",
        drm: false,
      },
      null,
      2,
    ),
  );
  return 0;
}

export async function handleRunCommand(args: readonly string[]): Promise<number> {
  const simulated = args.includes("--dry-run") || args.includes("--simulated");
  const riskLevel = readFlag(args, "--risk") ?? "LOW";
  const goal = args
    .filter((a) => !a.startsWith("--"))
    .join(" ")
    .trim();
  if (!goal) {
    console.error("Usage: mekong run <goal> [--risk LOW|MEDIUM|HIGH] [--dry-run]");
    return 1;
  }

  const ctx = await openLocalContext();
  try {
    const result = await ctx.pev.run({ goal, riskLevel, simulated });
    console.log(JSON.stringify(result, null, 2));
    return result.truthStatus === "VERIFIED_SUCCESS" || result.truthStatus === "SIMULATED" ? 0 : 1;
  } finally {
    await ctx.close();
  }
}

export async function handleSophiaCommand(args: readonly string[]): Promise<number> {
  const sub = args[0];
  if (!sub) {
    console.error("Usage: mekong sophia <submit|status|verify> ...");
    return 1;
  }

  const ctx = await openLocalContext();
  try {
    if (sub === "submit") {
      const goal = args
        .slice(1)
        .filter((a) => !a.startsWith("--"))
        .join(" ")
        .trim();
      const sourceId = readFlag(args, "--source") ?? "cli";
      const eventId = readFlag(args, "--event") ?? `evt_${Date.now()}`;
      if (!goal) {
        console.error("Usage: mekong sophia submit <goal> [--source <id>] [--event <id>]");
        return 1;
      }
      const ticket = await ctx.sophia.submit_task({ sourceId, eventId, goal });
      console.log(JSON.stringify(ticket, null, 2));
      return 0;
    }

    if (sub === "status") {
      const ticketId = args[1];
      if (!ticketId) {
        console.error("Usage: mekong sophia status <ticketId>");
        return 1;
      }
      const status = await ctx.sophia.get_status(ticketId);
      console.log(JSON.stringify(status, null, 2));
      return 0;
    }

    if (sub === "verify") {
      const ticketId = args[1];
      if (!ticketId) {
        console.error("Usage: mekong sophia verify <ticketId>");
        return 1;
      }
      const evidence = await ctx.sophia.get_verification_evidence(ticketId);
      console.log(JSON.stringify(evidence, null, 2));
      return 0;
    }

    console.error(`Unknown sophia subcommand: ${sub}`);
    return 1;
  } finally {
    await ctx.close();
  }
}

export async function handleDoctorCommand(): Promise<number> {
  let nodeSqliteAvailable = false;
  try {
    await import("node:sqlite");
    nodeSqliteAvailable = true;
  } catch {
    nodeSqliteAvailable = false;
  }

  const estimatedMcpTokens = Math.ceil(JSON.stringify(COMPACT_META_TOOLS).length / 4);
  const homeDir = resolveHomeDir();

  console.log(
    JSON.stringify(
      {
        version: "7.0.0",
        node: process.version,
        nodeSqliteAvailable,
        webCryptoAvailable: typeof crypto?.subtle !== "undefined",
        homeDir,
        homeInitialized: existsSync(join(homeDir, "mekong.db")),
        mcpMetaToolCount: COMPACT_META_TOOLS.length,
        mcpDiscoveryEstimatedTokens: estimatedMcpTokens,
        cloudLoginRequired: false,
        drmEnabled: false,
      },
      null,
      2,
    ),
  );
  return nodeSqliteAvailable ? 0 : 1;
}

export async function handleLoginCommand(args: readonly string[]): Promise<number> {
  const endpoint = readFlag(args, "--endpoint") ?? "https://cloud.mekong.dev";
  const token = readFlag(args, "--token") ?? process.env.MEKONG_CLOUD_TOKEN;
  if (!token) {
    console.log(
      JSON.stringify(
        {
          note: "Cloud login is optional; Mekong CLI runs 100% offline without login.",
          usage: "mekong login --endpoint <url> --token <token>",
        },
        null,
        2,
      ),
    );
    return 0;
  }
  const homeDir = resolveHomeDir();
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(
    join(homeDir, "cloud.json"),
    `${JSON.stringify({ endpoint, configuredAt: new Date().toISOString() }, null, 2)}\n`,
    { mode: 0o600 },
  );
  console.log(JSON.stringify({ ok: true, endpoint, note: "Token stored out-of-band" }, null, 2));
  return 0;
}
