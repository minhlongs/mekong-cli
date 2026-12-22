#!/usr/bin/env node
import { handleMcpCommand } from "./commands-mcp.js";
import {
  handleDoctorCommand,
  handleInitCommand,
  handleLoginCommand,
  handleRunCommand,
  handleSophiaCommand,
} from "./commands-runtime.js";
import { handleApproveCommand, handleVaultCommand } from "./commands-vault.js";

const VERSION = "7.0.0";

const HELP = `Mekong CLI v${VERSION} (MIT Open-Source — Offline-First)

Options:
  -v, --version                  Print CLI version (${VERSION})
  -h, --help                     Show this help message

Commands:
  init                           Initialize local node:sqlite store & keyring
  run | cook <goal>              Execute a goal through the 10-stage PevRuntime
  mcp serve                      Run local Compact MCP (--stdio | --http [--port 8787] [--profile <tag>])
  mcp connect <url>              Call remote MCP [--token <bearer>] [--profile <tag>] [--call <tool> [--args '<json>']]
  vault <subcommand>             Manage local API Vault (import, list, set-credential, approve, policy, retarget)
  approve <list|decide>          Review and decide pending WAITING_APPROVAL requests
  sophia <submit|status|verify>  Run SophiaExecutionContractV1 ticket operations
  doctor                         Verify Node 22+ node:sqlite, Web Crypto & MCP budget
  login                          Optional Mekong Cloud control plane link
`;

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "--version" || command === "-v") {
    console.log(VERSION);
    process.exitCode = 0;
    return;
  }
  if (!command || command === "--help" || command === "-h") {
    console.log(HELP);
    process.exitCode = 0;
    return;
  }

  let code = 0;
  switch (command) {
    case "init":
      code = await handleInitCommand();
      break;
    case "run":
    case "cook":
      code = await handleRunCommand(rest);
      break;
    case "mcp":
      code = await handleMcpCommand(rest);
      break;
    case "vault":
      code = await handleVaultCommand(rest);
      break;
    case "approve":
      code = await handleApproveCommand(rest);
      break;
    case "sophia":
      code = await handleSophiaCommand(rest);
      break;
    case "doctor":
      code = await handleDoctorCommand();
      break;
    case "login":
      code = await handleLoginCommand(rest);
      break;
    default:
      console.error(`Unknown command: ${command}\n\n${HELP}`);
      code = 1;
  }
  process.exitCode = code;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
