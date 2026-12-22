import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { COMPACT_META_TOOLS, type PevStepResult } from "@mekong/core";
import { openLocalContext, resolveHomeDir } from "./context.js";
import { CliFlagError, getBooleanFlag, getStringFlag, parseFlags } from "./flags.js";

const VALID_RISK_LEVELS = new Set(["LOW", "MEDIUM", "HIGH", "CRITICAL"]);
const MAX_CMD_OUTPUT_BYTES = 1024 * 1024;

function runShellCommand(command: string): Promise<PevStepResult> {
  return new Promise((resolve) => {
    const child = spawn(command, { shell: true, stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const append = (d: Buffer) => {
      if (totalBytes >= MAX_CMD_OUTPUT_BYTES) return;
      const remaining = MAX_CMD_OUTPUT_BYTES - totalBytes;
      chunks.push(d.byteLength <= remaining ? d : d.subarray(0, remaining));
      totalBytes += Math.min(d.byteLength, remaining);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.on("error", (err) => {
      resolve({ ok: false, exitCode: 1, output: err.message });
    });
    child.on("close", (code) => {
      const exitCode = code ?? 1;
      const output = Buffer.concat(chunks).toString("utf8").trim();
      resolve({ ok: exitCode === 0, exitCode, output });
    });
  });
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
  let parsed: ReturnType<typeof parseFlags>;
  try {
    parsed = parseFlags(args, {
      boolean: ["--dry-run", "--simulated", "--help", "-h"],
      string: ["--risk", "--op", "--args", "--approval", "--cmd"],
    });
  } catch (err) {
    console.error(err instanceof CliFlagError ? err.message : String(err));
    return 1;
  }

  if (getBooleanFlag(parsed, "--help") || getBooleanFlag(parsed, "-h")) {
    console.log(
      "Usage: mekong run <goal> [--risk LOW|MEDIUM|HIGH|CRITICAL] [--dry-run|--simulated | --cmd <shell> | --op <operation> [--args '<json>'] [--approval <id>]]",
    );
    return 0;
  }

  const riskLevel = (getStringFlag(parsed, "--risk") ?? "LOW").toUpperCase();
  if (!VALID_RISK_LEVELS.has(riskLevel)) {
    console.error(`Invalid --risk value: ${riskLevel} (expected LOW|MEDIUM|HIGH|CRITICAL)`);
    return 1;
  }

  const opName = getStringFlag(parsed, "--op");
  const cmd = getStringFlag(parsed, "--cmd");
  const rawOpArgs = getStringFlag(parsed, "--args");
  const approvalId = getStringFlag(parsed, "--approval");
  const explicitSimulated =
    getBooleanFlag(parsed, "--dry-run") || getBooleanFlag(parsed, "--simulated");

  if (opName && cmd) {
    console.error("Cannot combine --op and --cmd in the same run");
    return 1;
  }

  let opArgs: Record<string, unknown> = {};
  if (rawOpArgs !== undefined) {
    try {
      const decoded = JSON.parse(rawOpArgs) as unknown;
      if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
        console.error("Invalid --args value: expected a JSON object");
        return 1;
      }
      opArgs = decoded as Record<string, unknown>;
    } catch (err) {
      console.error(`Invalid --args JSON: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  const goal = parsed.positionals.join(" ").trim();
  if (!goal) {
    console.error(
      "Usage: mekong run <goal> [--risk LOW|MEDIUM|HIGH|CRITICAL] [--dry-run | --cmd <shell> | --op <operation>]",
    );
    return 1;
  }

  const simulated = explicitSimulated || (!opName && !cmd);

  const ctx = await openLocalContext();
  try {
    const execute = simulated
      ? undefined
      : cmd
        ? async () => runShellCommand(cmd)
        : async (): Promise<PevStepResult> => {
            const payload: Record<string, unknown> = {
              name: opName!,
              arguments: opArgs,
            };
            if (approvalId) payload.approvalId = approvalId;
            const callResult = (await ctx.gateway.callTool("mcp_call_tool", payload, {
              owner: ctx.owner,
              clientId: "cli-agent",
            })) as { status?: string; httpStatus?: number };
            const output = JSON.stringify(callResult);
            if (callResult?.status === "WAITING_APPROVAL") {
              return { ok: false, exitCode: 1, output, terminalStatus: "WAITING_APPROVAL" };
            }
            if (callResult?.status === "DENIED" || callResult?.status === "BLOCKED") {
              return { ok: false, exitCode: 1, output, terminalStatus: "BLOCKED" };
            }
            const httpOk =
              callResult?.httpStatus === undefined ||
              (callResult.httpStatus >= 200 && callResult.httpStatus < 300);
            const ok = callResult?.status === "EXECUTED" && httpOk;
            return {
              ok,
              exitCode: ok ? 0 : 1,
              output,
            };
          };

    const result = await ctx.pev.run({ goal, riskLevel, simulated, execute });
    console.log(JSON.stringify(result, null, 2));
    return result.truthStatus === "VERIFIED_SUCCESS" || result.truthStatus === "SIMULATED" ? 0 : 1;
  } finally {
    await ctx.close();
  }
}

export async function handleSophiaCommand(args: readonly string[]): Promise<number> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h") {
    console.error("Usage: mekong sophia <submit|status|verify> ...");
    return sub ? 0 : 1;
  }

  const ctx = await openLocalContext();
  try {
    if (sub === "submit") {
      let parsed: ReturnType<typeof parseFlags>;
      try {
        parsed = parseFlags(args.slice(1), { string: ["--source", "--event"] });
      } catch (err) {
        console.error(err instanceof CliFlagError ? err.message : String(err));
        return 1;
      }
      const goal = parsed.positionals.join(" ").trim();
      const sourceId = getStringFlag(parsed, "--source") ?? "cli";
      const eventId = getStringFlag(parsed, "--event") ?? `evt_${Date.now()}`;
      if (!goal) {
        console.error("Usage: mekong sophia submit <goal> [--source <id>] [--event <id>]");
        return 1;
      }
      const ticket = await ctx.sophia.submit_task({ sourceId, eventId, goal });
      console.log(JSON.stringify(ticket, null, 2));
      return 0;
    }

    if (sub === "status") {
      let parsed: ReturnType<typeof parseFlags>;
      try {
        parsed = parseFlags(args.slice(1), {});
      } catch (err) {
        console.error(err instanceof CliFlagError ? err.message : String(err));
        return 1;
      }
      const ticketId = parsed.positionals[0];
      if (!ticketId) {
        console.error("Usage: mekong sophia status <ticketId>");
        return 1;
      }
      const status = await ctx.sophia.get_status(ticketId);
      console.log(JSON.stringify(status, null, 2));
      return 0;
    }

    if (sub === "verify") {
      let parsed: ReturnType<typeof parseFlags>;
      try {
        parsed = parseFlags(args.slice(1), {});
      } catch (err) {
        console.error(err instanceof CliFlagError ? err.message : String(err));
        return 1;
      }
      const ticketId = parsed.positionals[0];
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
  let parsed: ReturnType<typeof parseFlags>;
  try {
    parsed = parseFlags(args, { string: ["--endpoint", "--token"] });
  } catch (err) {
    console.error(err instanceof CliFlagError ? err.message : String(err));
    return 1;
  }

  const endpoint = getStringFlag(parsed, "--endpoint") ?? "https://cloud.mekong.dev";
  const token = getStringFlag(parsed, "--token") ?? process.env.MEKONG_CLOUD_TOKEN;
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
