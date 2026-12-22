import { lookup } from "node:dns/promises";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ApiVault,
  ApprovalService,
  CORE_MIGRATIONS,
  CompactMcpGateway,
  CredentialVault,
  Governance,
  PevRuntime,
  type SafeFetchPolicy,
  SophiaExecutionContractV1,
  generateKeyBase64,
  parseKeyring,
  runMigrations,
} from "@mekong/core";
import { NodeSqliteAdapter } from "@mekong/core/node-sqlite";

export const NODE_SAFE_FETCH_POLICY: SafeFetchPolicy = {
  dnsResolver: async (hostname) => {
    const records = await lookup(hostname, { all: true });
    return records.map((r) => r.address);
  },
};

export interface LocalCliContext {
  readonly homeDir: string;
  readonly dbPath: string;
  readonly owner: string;
  readonly db: NodeSqliteAdapter;
  readonly vault: ApiVault;
  readonly governance: Governance;
  readonly approvals: ApprovalService;
  readonly gateway: CompactMcpGateway;
  readonly pev: PevRuntime;
  readonly sophia: SophiaExecutionContractV1;
  close(): Promise<void>;
}

export function resolveHomeDir(): string {
  return process.env.MEKONG_HOME ?? join(process.cwd(), ".mekong");
}

function loadOrCreateLocalKeyringJson(homeDir: string): {
  keyringRaw: string;
  currentKeyId?: string;
  mandateSecret: string;
} {
  mkdirSync(homeDir, { recursive: true });
  const keyFile = join(homeDir, "keyring.json");

  let persistedMandateSecret: string | undefined;
  let persistedKeys: Record<string, string> | undefined;
  let persistedCurrentKeyId: string | undefined;

  if (existsSync(keyFile)) {
    const parsed = JSON.parse(readFileSync(keyFile, "utf8")) as {
      keys: Record<string, string>;
      currentKeyId: string;
      mandateSecret: string;
    };
    persistedKeys = parsed.keys;
    persistedCurrentKeyId = parsed.currentKeyId;
    persistedMandateSecret = parsed.mandateSecret;
  }

  if (process.env.DATA_ENCRYPTION_KEYS) {
    const mandateSecret =
      process.env.MEKONG_MANDATE_SECRET ??
      persistedMandateSecret ??
      (() => {
        const fresh = Buffer.from(generateKeyBase64(), "base64").toString("hex");
        writeFileSync(
          keyFile,
          `${JSON.stringify(
            {
              currentKeyId: persistedCurrentKeyId ?? "env",
              keys: persistedKeys ?? {},
              mandateSecret: fresh,
            },
            null,
            2,
          )}\n`,
          { mode: 0o600 },
        );
        return fresh;
      })();
    return {
      keyringRaw: process.env.DATA_ENCRYPTION_KEYS,
      currentKeyId: process.env.DATA_ENCRYPTION_CURRENT_KEY_ID,
      mandateSecret,
    };
  }

  if (persistedKeys && persistedCurrentKeyId && persistedMandateSecret) {
    return {
      keyringRaw: JSON.stringify(persistedKeys),
      currentKeyId: persistedCurrentKeyId,
      mandateSecret: persistedMandateSecret,
    };
  }

  const keyId = "local-v1";
  const generated = {
    currentKeyId: keyId,
    keys: { [keyId]: generateKeyBase64() },
    mandateSecret: Buffer.from(generateKeyBase64(), "base64").toString("hex"),
  };
  writeFileSync(keyFile, `${JSON.stringify(generated, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(keyFile, 0o600);
  } catch {
    // non-POSIX filesystem
  }
  return {
    keyringRaw: JSON.stringify(generated.keys),
    currentKeyId: generated.currentKeyId,
    mandateSecret: generated.mandateSecret,
  };
}

export async function openLocalContext(): Promise<LocalCliContext> {
  const homeDir = resolveHomeDir();
  mkdirSync(homeDir, { recursive: true });
  const dbPath = join(homeDir, "mekong.db");
  const owner = process.env.MEKONG_OWNER ?? "local";

  const db = await NodeSqliteAdapter.open(dbPath);
  await runMigrations(db, CORE_MIGRATIONS);

  const { keyringRaw, currentKeyId, mandateSecret } = loadOrCreateLocalKeyringJson(homeDir);
  const keyring = await parseKeyring(keyringRaw, currentKeyId);
  const credentialVault = new CredentialVault(keyring);
  const vault = new ApiVault(db, credentialVault, NODE_SAFE_FETCH_POLICY);
  const governance = new Governance(db);
  const approvals = new ApprovalService(db);
  const gateway = new CompactMcpGateway(vault, governance, approvals);
  const pev = new PevRuntime(governance);
  const sophia = new SophiaExecutionContractV1(db, {
    mandateSecret,
    fetchPolicy: NODE_SAFE_FETCH_POLICY,
  });

  return {
    homeDir,
    dbPath,
    owner,
    db,
    vault,
    governance,
    approvals,
    gateway,
    pev,
    sophia,
    close: () => db.close(),
  };
}
