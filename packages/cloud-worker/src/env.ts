import {
  ApiVault,
  ApprovalService,
  CompactMcpGateway,
  CredentialVault,
  type D1DatabaseLike,
  D1SqliteAdapter,
  Governance,
  type SafeFetchPolicy,
  SophiaExecutionContractV1,
  type TokenScope,
  constantTimeEqual,
  fromBase64,
  hmacHex,
  parseKeyring,
  toBase64,
} from "@mekong/core";

export interface CloudWorkerEnv {
  DB: D1DatabaseLike;
  ENVIRONMENT?: string;
  OAUTH_ISSUER?: string;
  AUTH_SIGNING_SECRET?: string;
  DATA_ENCRYPTION_KEYS?: string;
  DATA_ENCRYPTION_CURRENT_KEY_ID?: string;
  MANDATE_SECRET?: string;
  POLAR_WEBHOOK_SECRET?: string;
  MOMO_SECRET_KEY?: string;
  VNPAY_HASH_SECRET?: string;
  VIETQR_WEBHOOK_SECRET?: string;
  FETCH_POLICY?: SafeFetchPolicy;
}

export interface RequestAuth {
  readonly tenantId: string;
  readonly clientId: string;
  readonly scopes: readonly TokenScope[];
  readonly untrustedContext: boolean;
}

export interface BearerTokenClaims {
  readonly tenantId: string;
  readonly clientId: string;
  readonly scopes: readonly TokenScope[];
  readonly untrustedContext?: boolean;
  readonly exp: number;
}

const VALID_SCOPES = new Set<TokenScope>([
  "mcp:invoke",
  "vault:manage",
  "approval:decide",
  "admin",
]);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64Url(input: string): string {
  return toBase64(encoder.encode(input)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(input: string): string | null {
  const padded =
    input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  const bytes = fromBase64(padded);
  if (!bytes) return null;
  return decoder.decode(bytes);
}

export async function signCloudBearerToken(
  secret: string,
  claims: BearerTokenClaims,
): Promise<string> {
  if (!secret || secret.length < 16) {
    throw new Error("AUTH_SIGNING_SECRET must be at least 16 characters");
  }
  const payload = toBase64Url(JSON.stringify(claims));
  const sig = await hmacHex(secret, payload, "SHA-256");
  return `${payload}.${sig}`;
}

export async function verifyBearerAuth(
  headers: Headers,
  env: CloudWorkerEnv,
): Promise<
  { ok: true; auth: RequestAuth } | { ok: false; status: 401 | 503; error: string; message: string }
> {
  const secret = env.AUTH_SIGNING_SECRET?.trim();
  if (!secret || secret.length < 16) {
    return {
      ok: false,
      status: 503,
      error: "auth_not_configured",
      message: "AUTH_SIGNING_SECRET is not configured",
    };
  }

  const authHeader = headers.get("authorization")?.trim();
  if (!authHeader || !/^Bearer\s+/i.test(authHeader)) {
    return {
      ok: false,
      status: 401,
      error: "unauthorized",
      message: "Missing Authorization: Bearer token",
    };
  }

  const token = authHeader.replace(/^Bearer\s+/i, "").trim();
  const dotIdx = token.indexOf(".");
  if (dotIdx <= 0 || dotIdx === token.length - 1 || token.indexOf(".", dotIdx + 1) !== -1) {
    return { ok: false, status: 401, error: "unauthorized", message: "Malformed bearer token" };
  }

  const payloadB64 = token.slice(0, dotIdx);
  const providedSig = token.slice(dotIdx + 1);
  const expectedSig = await hmacHex(secret, payloadB64, "SHA-256");
  if (!constantTimeEqual(providedSig.toLowerCase(), expectedSig.toLowerCase())) {
    return { ok: false, status: 401, error: "unauthorized", message: "Invalid bearer signature" };
  }

  const decoded = fromBase64Url(payloadB64);
  if (!decoded) {
    return { ok: false, status: 401, error: "unauthorized", message: "Invalid bearer payload" };
  }

  let claims: Partial<BearerTokenClaims>;
  try {
    claims = JSON.parse(decoded) as Partial<BearerTokenClaims>;
  } catch {
    return { ok: false, status: 401, error: "unauthorized", message: "Invalid bearer JSON" };
  }

  if (
    typeof claims.tenantId !== "string" ||
    !claims.tenantId.trim() ||
    typeof claims.clientId !== "string" ||
    !claims.clientId.trim() ||
    !Array.isArray(claims.scopes) ||
    typeof claims.exp !== "number"
  ) {
    return { ok: false, status: 401, error: "unauthorized", message: "Incomplete bearer claims" };
  }

  if (claims.exp <= Math.floor(Date.now() / 1000)) {
    return { ok: false, status: 401, error: "token_expired", message: "Bearer token has expired" };
  }

  const scopes = claims.scopes.filter((s): s is TokenScope => VALID_SCOPES.has(s));
  if (scopes.length === 0) {
    return {
      ok: false,
      status: 401,
      error: "unauthorized",
      message: "Token carries no valid scopes",
    };
  }

  return {
    ok: true,
    auth: {
      tenantId: claims.tenantId.trim(),
      clientId: claims.clientId.trim(),
      scopes,
      untrustedContext: claims.untrustedContext === true,
    },
  };
}

export interface WorkerServices {
  readonly db: D1SqliteAdapter;
  readonly vault: ApiVault;
  readonly governance: Governance;
  readonly approvals: ApprovalService;
  readonly gateway: CompactMcpGateway;
  readonly sophia: SophiaExecutionContractV1 | null;
}

export async function createWorkerServices(env: CloudWorkerEnv): Promise<WorkerServices> {
  if (!env.DATA_ENCRYPTION_KEYS) {
    throw new Error("DATA_ENCRYPTION_KEYS is not configured");
  }
  const db = new D1SqliteAdapter(env.DB);
  const keyring = await parseKeyring(env.DATA_ENCRYPTION_KEYS, env.DATA_ENCRYPTION_CURRENT_KEY_ID);
  const credentialVault = new CredentialVault(keyring);
  const vault = new ApiVault(db, credentialVault, env.FETCH_POLICY);
  const governance = new Governance(db);
  const approvals = new ApprovalService(db);
  const gateway = new CompactMcpGateway(vault, governance, approvals);
  const sophia = env.MANDATE_SECRET
    ? new SophiaExecutionContractV1(db, {
        mandateSecret: env.MANDATE_SECRET,
        fetchPolicy: env.FETCH_POLICY,
      })
    : null;

  return { db, vault, governance, approvals, gateway, sophia };
}
