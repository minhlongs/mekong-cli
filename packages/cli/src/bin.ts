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

const HELP = `Mekong CLI v7.0.0 (MIT Open-Source — Offline-First)

Commands:
  init                           Initialize local node:sqlite store & keyring
  run | cook <goal>              Execute a goal through the 10-stage PevRuntime
  mcp <serve|connect>            Run or connect to Compact MCP (stdio / Streamable HTTP)
  vault <import|list|...>        Manage local encrypted API Vault & OpenAPI/cURL packs
  approve <list|decide>          Review and decide pending WAITING_APPROVAL requests
  sophia <submit|status|verify>  Run SophiaExecutionContractV1 ticket operations
  doctor                         Verify Node 22+ node:sqlite, Web Crypto & MCP budget
  login                          Optional Mekong Cloud control plane link
`;

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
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
