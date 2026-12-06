/**
 * @openclaw/cli-adapter — Discovers AI CLI providers available in PATH.
 * Exported as `discoverClis()` for use by @mekongcli/cli-core.
 */

import { execSync } from 'child_process';

export interface CliProvider {
  name: string;
  binary: string;
  path?: string;
  version?: string;
}

const KNOWN_CLI_BINARIES: Record<string, string> = {
  claude: 'claude',
  gemini: 'gemini',
  qwen: 'qwen',
  blackbox: 'blackbox',
};

function getVersion(binary: string): string | undefined {
  try {
    return execSync(`${binary} --version`, { encoding: 'utf8', timeout: 2000 }).trim();
  } catch {
    return undefined;
  }
}

export function discoverClis(): CliProvider[] {
  const providers: CliProvider[] = [];

  for (const [name, binary] of Object.entries(KNOWN_CLI_BINARIES)) {
    try {
      const version = getVersion(binary);
      providers.push({ name, binary, path: binary, version });
    } catch {
      // Binary not found in PATH — skip silently
    }
  }

  return providers;
}
