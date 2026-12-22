import type { SqlDatabase } from "../db/sql-database.js";
import { callRemoteMcp } from "../mcp/transport.js";
import { type SafeFetchPolicy, safeFetch } from "../net/safe-fetch.js";
import {
  type CredentialVault,
  type EncryptedEnvelope,
  type StoredCredential,
  canonicalJson,
  sha256Hex,
} from "./credential-vault.js";
import type { ImportPreview, ImportedOperationDraft, RiskLevel } from "./importers.js";
import { projectResponse } from "./projection.js";

export type ConnectionKind = "mcp" | "rest";
export type OperationMode = "allow" | "ask" | "deny";

export interface VaultConnection {
  readonly id: string;
  readonly owner: string;
  readonly name: string;
  readonly kind: ConnectionKind;
  readonly baseUrl: string;
  readonly tags: readonly string[];
  readonly credentialPlacement: string;
  readonly credentialHeaderName: string;
  readonly secretRef: string | null;
}

export interface VaultOperation {
  readonly id: string;
  readonly owner: string;
  readonly connectionId: string;
  readonly connectionName: string;
  readonly connectionKind?: ConnectionKind;
  readonly operationId: string;
  readonly name: string;
  readonly description: string;
  readonly method: string;
  readonly pathTemplate: string;
  readonly paramsSchema: Record<string, unknown>;
  readonly riskLevel: RiskLevel;
  readonly mode: OperationMode;
  readonly quarantined: boolean;
  readonly fingerprint: string;
  readonly tags: readonly string[];
  readonly projectionPath: string | null;
}

export interface FingerprintInput {
  readonly method: string;
  readonly pathTemplate: string;
  readonly paramsSchema: Record<string, unknown>;
  readonly riskLevel: RiskLevel;
  readonly origin: string;
  readonly baseUrl: string;
  readonly credentialPlacement: string;
  readonly headerNames: readonly string[];
  readonly secretRef: string | null;
}

export async function computeOperationFingerprint(input: FingerprintInput): Promise<string> {
  return sha256Hex(
    canonicalJson({
      method: input.method.toUpperCase(),
      pathTemplate: input.pathTemplate,
      params: input.paramsSchema,
      risk: input.riskLevel,
      origin: input.origin,
      baseUrl: input.baseUrl,
      credentialPlacement: input.credentialPlacement,
      headerNames: [...input.headerNames].map((h) => h.toLowerCase()).sort(),
      secretRef: input.secretRef,
    }),
  );
}

export class ApiVault {
  private readonly db: SqlDatabase;
  private readonly credentialVault: CredentialVault;
  private readonly fetchPolicy: SafeFetchPolicy;

  constructor(
    db: SqlDatabase,
    credentialVault: CredentialVault,
    fetchPolicy: SafeFetchPolicy = {},
  ) {
    this.db = db;
    this.credentialVault = credentialVault;
    this.fetchPolicy = fetchPolicy;
  }

  async applyImport(
    owner: string,
    preview: ImportPreview,
    expectedDigest: string,
    kind: ConnectionKind = "rest",
  ): Promise<{ connection: VaultConnection; operations: VaultOperation[]; requarantined: number }> {
    if (preview.digest !== expectedDigest) {
      throw new Error(
        `Import digest mismatch: expected ${expectedDigest}, preview has ${preview.digest}`,
      );
    }
    return this.persistConnectionOperations(owner, {
      name: preview.name,
      kind,
      baseUrl: preview.baseUrl,
      tags: preview.tags,
      credentialPlacement: preview.credentialPlacement,
      credentialHeaderName: preview.credentialHeaderName,
      operations: preview.operations,
    });
  }

  async importMcpTools(
    owner: string,
    input: {
      name: string;
      baseUrl: string;
      tags?: readonly string[];
      tools: ReadonlyArray<{
        name: string;
        description?: string;
        inputSchema?: Record<string, unknown>;
        riskLevel?: RiskLevel;
      }>;
    },
  ): Promise<{ connection: VaultConnection; operations: VaultOperation[]; requarantined: number }> {
    const connName = input.name.trim();
    if (!connName) {
      throw new Error("MCP connection name is required");
    }
    const baseUrl = input.baseUrl.replace(/\/+$/, "");
    const parsedUrl = new URL(baseUrl);
    const pathTemplate = parsedUrl.pathname || "/";
    const tags = [...new Set(input.tags ?? [])];

    const operations: ImportedOperationDraft[] = input.tools.map((tool) => ({
      operationId: tool.name,
      name: `${connName}.${tool.name}`,
      description: tool.description ?? `MCP tool ${tool.name}`,
      method: "MCP",
      pathTemplate,
      paramsSchema: tool.inputSchema ?? { type: "object", properties: {} },
      riskLevel: tool.riskLevel ?? "HIGH",
      tags,
    }));

    return this.persistConnectionOperations(owner, {
      name: connName,
      kind: "mcp",
      baseUrl,
      tags,
      credentialPlacement: "header",
      credentialHeaderName: "Authorization",
      operations,
    });
  }

  private async persistConnectionOperations(
    owner: string,
    spec: {
      name: string;
      kind: ConnectionKind;
      baseUrl: string;
      tags: readonly string[];
      credentialPlacement: string;
      credentialHeaderName: string;
      operations: readonly ImportedOperationDraft[];
    },
  ): Promise<{ connection: VaultConnection; operations: VaultOperation[]; requarantined: number }> {
    const existing = await this.db.first<{ id: string; secret_ref: string | null }>(
      "SELECT id, secret_ref FROM vault_connections WHERE owner = ? AND name = ?",
      [owner, spec.name],
    );
    const connectionId =
      existing?.id ?? `conn_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const secretRef = existing?.secret_ref ?? `${owner}:${connectionId}`;
    const origin = new URL(spec.baseUrl).origin;

    if (existing) {
      await this.db.run(
        `UPDATE vault_connections
         SET kind = ?, base_url = ?, tags_json = ?, credential_placement = ?, credential_header_name = ?, updated_at = datetime('now')
         WHERE id = ? AND owner = ?`,
        [
          spec.kind,
          spec.baseUrl,
          JSON.stringify(spec.tags),
          spec.credentialPlacement,
          spec.credentialHeaderName,
          connectionId,
          owner,
        ],
      );
    } else {
      await this.db.run(
        `INSERT INTO vault_connections
         (id, owner, name, kind, base_url, tags_json, credential_placement, credential_header_name, secret_ref)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          connectionId,
          owner,
          spec.name,
          spec.kind,
          spec.baseUrl,
          JSON.stringify(spec.tags),
          spec.credentialPlacement,
          spec.credentialHeaderName,
          secretRef,
        ],
      );
    }

    let requarantined = 0;
    for (const op of spec.operations) {
      const fingerprint = await computeOperationFingerprint({
        method: op.method,
        pathTemplate: op.pathTemplate,
        paramsSchema: op.paramsSchema,
        riskLevel: op.riskLevel,
        origin,
        baseUrl: spec.baseUrl,
        credentialPlacement: spec.credentialPlacement,
        headerNames: [spec.credentialHeaderName],
        secretRef,
      });

      const prev = await this.db.first<{
        id: string;
        fingerprint: string;
        quarantined: number;
        mode: string;
      }>(
        "SELECT id, fingerprint, quarantined, mode FROM vault_operations WHERE owner = ? AND connection_id = ? AND operation_id = ?",
        [owner, connectionId, op.operationId],
      );

      if (prev) {
        const changed = prev.fingerprint !== fingerprint;
        if (changed) {
          requarantined++;
          await this.db.run(
            "UPDATE approvals SET status = 'expired' WHERE owner = ? AND connection_id = ? AND operation_id = ? AND status IN ('pending', 'approved')",
            [owner, connectionId, op.operationId],
          );
        }
        await this.db.run(
          `UPDATE vault_operations
           SET name = ?, description = ?, method = ?, path_template = ?, params_schema_json = ?,
               risk_level = ?, mode = ?, quarantined = ?, fingerprint = ?, tags_json = ?,
               projection_path = ?, updated_at = datetime('now')
           WHERE id = ?`,
          [
            op.name,
            op.description,
            op.method,
            op.pathTemplate,
            JSON.stringify(op.paramsSchema),
            op.riskLevel,
            changed ? "ask" : prev.mode,
            changed ? 1 : prev.quarantined,
            fingerprint,
            JSON.stringify(op.tags),
            op.projectionPath ?? null,
            prev.id,
          ],
        );
      } else {
        const opRowId = `op_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
        await this.db.run(
          `INSERT INTO vault_operations
           (id, owner, connection_id, operation_id, name, description, method, path_template, params_schema_json, risk_level, mode, quarantined, fingerprint, tags_json, projection_path)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ask', 1, ?, ?, ?)`,
          [
            opRowId,
            owner,
            connectionId,
            op.operationId,
            op.name,
            op.description,
            op.method,
            op.pathTemplate,
            JSON.stringify(op.paramsSchema),
            op.riskLevel,
            fingerprint,
            JSON.stringify(op.tags),
            op.projectionPath ?? null,
          ],
        );
      }
    }

    const connection = (await this.getConnection(owner, connectionId))!;
    const operations = await this.listOperations(owner, { connectionId, includeQuarantined: true });
    return { connection, operations, requarantined };
  }

  async retargetConnection(
    owner: string,
    connectionId: string,
    updates: { baseUrl?: string; credentialHeaderName?: string },
  ): Promise<{ requarantined: number }> {
    const conn = await this.getConnection(owner, connectionId);
    if (!conn) throw new Error(`Connection "${connectionId}" not found`);

    const nextBaseUrl = (updates.baseUrl ?? conn.baseUrl).replace(/\/+$/, "");
    const nextHeader = updates.credentialHeaderName ?? conn.credentialHeaderName;
    const origin = new URL(nextBaseUrl).origin;

    await this.db.run(
      "UPDATE vault_connections SET base_url = ?, credential_header_name = ?, updated_at = datetime('now') WHERE id = ? AND owner = ?",
      [nextBaseUrl, nextHeader, connectionId, owner],
    );

    const ops = await this.listOperations(owner, { connectionId, includeQuarantined: true });
    let requarantined = 0;
    for (const op of ops) {
      const nextFp = await computeOperationFingerprint({
        method: op.method,
        pathTemplate: op.pathTemplate,
        paramsSchema: op.paramsSchema,
        riskLevel: op.riskLevel,
        origin,
        baseUrl: nextBaseUrl,
        credentialPlacement: conn.credentialPlacement,
        headerNames: [nextHeader],
        secretRef: conn.secretRef,
      });
      if (nextFp !== op.fingerprint) {
        requarantined++;
        await this.db.batch([
          {
            sql: "UPDATE vault_operations SET quarantined = 1, mode = 'ask', fingerprint = ?, updated_at = datetime('now') WHERE id = ?",
            params: [nextFp, op.id],
          },
          {
            sql: "UPDATE approvals SET status = 'expired' WHERE owner = ? AND connection_id = ? AND operation_id = ? AND status IN ('pending', 'approved')",
            params: [owner, connectionId, op.operationId],
          },
        ]);
      }
    }
    return { requarantined };
  }

  async setCredential(
    owner: string,
    connectionId: string,
    credential: StoredCredential,
  ): Promise<EncryptedEnvelope> {
    const conn = await this.getConnection(owner, connectionId);
    if (!conn) throw new Error(`Connection "${connectionId}" not found`);
    const envelope = await this.credentialVault.encrypt(credential, { owner, connectionId });
    await this.db.run(
      `INSERT INTO vault_credentials (owner, connection_id, key_id, iv, ciphertext, updated_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(owner, connection_id) DO UPDATE SET
         key_id = excluded.key_id,
         iv = excluded.iv,
         ciphertext = excluded.ciphertext,
         updated_at = datetime('now')`,
      [owner, connectionId, envelope.keyId, envelope.iv, envelope.ciphertext],
    );
    return envelope;
  }

  async setOperationPolicy(
    owner: string,
    operationNameOrId: string,
    policy: { quarantined?: boolean; mode?: OperationMode },
  ): Promise<VaultOperation> {
    const op = await this.findOperation(owner, operationNameOrId);
    if (!op) throw new Error(`Operation "${operationNameOrId}" not found`);
    const nextQuarantined = policy.quarantined ?? op.quarantined;
    const nextMode = policy.mode ?? op.mode;
    await this.db.run(
      "UPDATE vault_operations SET quarantined = ?, mode = ?, updated_at = datetime('now') WHERE id = ?",
      [nextQuarantined ? 1 : 0, nextMode, op.id],
    );
    return (await this.findOperation(owner, op.id))!;
  }

  async listConnections(owner: string, tag?: string): Promise<VaultConnection[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      "SELECT * FROM vault_connections WHERE owner = ? ORDER BY name ASC",
      [owner],
    );
    const mapped = rows.map(mapConnection);
    if (!tag) return mapped;
    return mapped.filter((c) => c.tags.includes(tag));
  }

  async getConnection(owner: string, idOrName: string): Promise<VaultConnection | null> {
    const row = await this.db.first<Record<string, unknown>>(
      "SELECT * FROM vault_connections WHERE owner = ? AND (id = ? OR name = ?)",
      [owner, idOrName, idOrName],
    );
    return row ? mapConnection(row) : null;
  }

  async listOperations(
    owner: string,
    filter: { connectionId?: string; tag?: string; includeQuarantined?: boolean } = {},
  ): Promise<VaultOperation[]> {
    const params: Array<string | number> = [owner];
    let sql = `
      SELECT o.*, c.name AS connection_name, c.kind AS connection_kind
      FROM vault_operations o
      JOIN vault_connections c ON c.id = o.connection_id
      WHERE o.owner = ?
    `;
    if (filter.connectionId) {
      sql += " AND o.connection_id = ?";
      params.push(filter.connectionId);
    }
    if (!filter.includeQuarantined) {
      sql += " AND o.quarantined = 0";
    }
    sql += " ORDER BY o.name ASC";
    const rows = await this.db.query<Record<string, unknown>>(sql, params);
    const mapped = rows.map(mapOperation);
    if (!filter.tag) return mapped;
    return mapped.filter((o) => o.tags.includes(filter.tag!));
  }

  async findOperation(owner: string, nameOrId: string): Promise<VaultOperation | null> {
    const row = await this.db.first<Record<string, unknown>>(
      `SELECT o.*, c.name AS connection_name, c.kind AS connection_kind
       FROM vault_operations o
       JOIN vault_connections c ON c.id = o.connection_id
       WHERE o.owner = ? AND (o.id = ? OR o.name = ? OR o.operation_id = ?)`,
      [owner, nameOrId, nameOrId, nameOrId],
    );
    return row ? mapOperation(row) : null;
  }

  private async resolveCredentialHeader(
    owner: string,
    conn: VaultConnection,
  ): Promise<{ headerName: string; headerValue: string } | null> {
    const credRow = await this.db.first<{ key_id: string; iv: string; ciphertext: string }>(
      "SELECT key_id, iv, ciphertext FROM vault_credentials WHERE owner = ? AND connection_id = ?",
      [owner, conn.id],
    );
    if (!credRow) return null;
    const cred = await this.credentialVault.decrypt(
      { keyId: credRow.key_id, iv: credRow.iv, ciphertext: credRow.ciphertext },
      { owner, connectionId: conn.id },
    );
    const headerName = cred.headerName ?? conn.credentialHeaderName;
    const headerValue =
      cred.scheme === "bearer"
        ? `Bearer ${cred.value}`
        : cred.scheme === "basic"
          ? `Basic ${cred.value}`
          : cred.value;
    return { headerName, headerValue };
  }

  async executeMcpOperation(
    owner: string,
    op: VaultOperation,
    args: Record<string, unknown>,
    fetchPolicyOverride?: SafeFetchPolicy,
  ): Promise<{ status: number; data: unknown }> {
    const conn = await this.getConnection(owner, op.connectionId);
    if (!conn) throw new Error(`Connection "${op.connectionId}" not found`);
    if (conn.kind !== "mcp") {
      throw new Error(`Connection "${conn.name}" is kind "${conn.kind}", expected "mcp"`);
    }

    const headers: Record<string, string> = {};
    const resolvedCred = await this.resolveCredentialHeader(owner, conn);
    if (resolvedCred) {
      headers[resolvedCred.headerName] = resolvedCred.headerValue;
    }

    const mergedCredentialHeaders = [
      ...(this.fetchPolicy.credentialHeaders ?? []),
      ...(fetchPolicyOverride?.credentialHeaders ?? []),
      ...(resolvedCred ? [resolvedCred.headerName] : []),
    ];

    const policy: SafeFetchPolicy = {
      ...this.fetchPolicy,
      ...fetchPolicyOverride,
      credentialHeaders: mergedCredentialHeaders,
    };

    const rpcRes = await callRemoteMcp(
      conn.baseUrl,
      {
        jsonrpc: "2.0",
        id: crypto.randomUUID(),
        method: "tools/call",
        params: { name: op.operationId, arguments: args },
      },
      { headers, policy },
    );

    const rawPayload = rpcRes.error ?? rpcRes.result;
    const projected = op.projectionPath
      ? projectResponse(rawPayload, op.projectionPath)
      : rawPayload;
    return {
      status: rpcRes.error ? 502 : 200,
      data: projected,
    };
  }

  async executeRestOperation(
    owner: string,
    op: VaultOperation,
    args: Record<string, unknown>,
    fetchPolicyOverride?: SafeFetchPolicy,
  ): Promise<{ status: number; data: unknown }> {
    const conn = await this.getConnection(owner, op.connectionId);
    if (!conn) throw new Error(`Connection "${op.connectionId}" not found`);

    const headers = new Headers({
      accept: "application/json",
    });

    const resolvedCred = await this.resolveCredentialHeader(owner, conn);
    if (resolvedCred) {
      headers.set(resolvedCred.headerName, resolvedCred.headerValue);
    }
    const credHeaderName = resolvedCred?.headerName;

    let path = op.pathTemplate;
    const query = new URLSearchParams();
    for (const [k, v] of Object.entries(args)) {
      if (k === "body" || v === undefined || v === null) continue;
      if (path.includes(`{${k}}`)) {
        const strVal = String(v);
        const hasControlOrSlash =
          strVal.includes("/") ||
          strVal.includes("\\") ||
          [...strVal].some((ch) => ch.charCodeAt(0) < 32);
        if (strVal === "." || strVal === ".." || hasControlOrSlash) {
          throw new Error(`Invalid path parameter "${k}": traversal or control characters denied`);
        }
        path = path.replaceAll(`{${k}}`, encodeURIComponent(strVal));
      } else if (op.method === "GET") {
        query.set(k, String(v));
      }
    }

    if (/\{[^}]+\}/.test(path)) {
      throw new Error(`Missing required path parameter in "${op.pathTemplate}"`);
    }

    const qs = query.toString();
    const rawUrl = `${conn.baseUrl}${path.startsWith("/") ? path : `/${path}`}${qs ? `?${qs}` : ""}`;
    const baseParsed = new URL(conn.baseUrl);
    const resolved = new URL(rawUrl);
    const basePrefix = baseParsed.pathname.replace(/\/+$/, "");
    if (
      resolved.origin !== baseParsed.origin ||
      (basePrefix &&
        !resolved.pathname.startsWith(`${basePrefix}/`) &&
        resolved.pathname !== basePrefix)
    ) {
      throw new Error("Resolved operation URL escaped connection origin or base path");
    }

    let body: string | undefined;
    if (args.body !== undefined && op.method !== "GET" && op.method !== "HEAD") {
      headers.set("content-type", "application/json");
      body = JSON.stringify(args.body);
    }

    const mergedCredentialHeaders = [
      ...(this.fetchPolicy.credentialHeaders ?? []),
      ...(fetchPolicyOverride?.credentialHeaders ?? []),
      ...(credHeaderName ? [credHeaderName] : []),
    ];

    const response = await safeFetch(
      resolved.toString(),
      { method: op.method, headers, body },
      { ...this.fetchPolicy, ...fetchPolicyOverride, credentialHeaders: mergedCredentialHeaders },
    );

    const text = await response.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // keep raw text if non-JSON
    }
    const projected = op.projectionPath ? projectResponse(parsed, op.projectionPath) : parsed;
    return { status: response.status, data: projected };
  }
}

function mapConnection(row: Record<string, unknown>): VaultConnection {
  return {
    id: String(row.id),
    owner: String(row.owner),
    name: String(row.name),
    kind: (row.kind === "mcp" ? "mcp" : "rest") as ConnectionKind,
    baseUrl: String(row.base_url),
    tags: JSON.parse(String(row.tags_json ?? "[]")) as string[],
    credentialPlacement: String(row.credential_placement ?? "header"),
    credentialHeaderName: String(row.credential_header_name ?? "Authorization"),
    secretRef:
      row.secret_ref === null || row.secret_ref === undefined ? null : String(row.secret_ref),
  };
}

function mapOperation(row: Record<string, unknown>): VaultOperation {
  return {
    id: String(row.id),
    owner: String(row.owner),
    connectionId: String(row.connection_id),
    connectionName: String(row.connection_name ?? ""),
    connectionKind: (row.connection_kind === "mcp" ? "mcp" : "rest") as ConnectionKind,
    operationId: String(row.operation_id),
    name: String(row.name),
    description: String(row.description ?? ""),
    method: String(row.method),
    pathTemplate: String(row.path_template),
    paramsSchema: JSON.parse(String(row.params_schema_json ?? "{}")) as Record<string, unknown>,
    riskLevel: String(row.risk_level) as RiskLevel,
    mode: String(row.mode) as OperationMode,
    quarantined: Number(row.quarantined) !== 0,
    fingerprint: String(row.fingerprint),
    tags: JSON.parse(String(row.tags_json ?? "[]")) as string[],
    projectionPath:
      row.projection_path === null || row.projection_path === undefined
        ? null
        : String(row.projection_path),
  };
}
