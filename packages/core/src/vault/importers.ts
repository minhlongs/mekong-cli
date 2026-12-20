import { parse as parseYaml } from "yaml";
import { canonicalJson, sha256Hex } from "./credential-vault.js";

export type RiskLevel = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";

export interface ImportedOperationDraft {
  readonly operationId: string;
  readonly name: string;
  readonly description: string;
  readonly method: string;
  readonly pathTemplate: string;
  readonly paramsSchema: Record<string, unknown>;
  readonly riskLevel: RiskLevel;
  readonly tags: readonly string[];
  readonly projectionPath?: string;
}

export interface ImportPreview {
  readonly sourceType: "openapi" | "curl";
  readonly name: string;
  readonly baseUrl: string;
  readonly credentialPlacement: "header" | "query";
  readonly credentialHeaderName: string;
  readonly tags: readonly string[];
  readonly operations: readonly ImportedOperationDraft[];
  readonly strippedSecrets: readonly string[];
  readonly digest: string;
}

const SECRET_HEADER_RE =
  /^(authorization|x-api-key|api-key|x-auth-token|cookie|access_token|secret-key|x-client-secret)$/i;
const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);

function inferRiskLevel(method: string, explicit?: unknown): RiskLevel {
  if (
    explicit === "LOW" ||
    explicit === "MEDIUM" ||
    explicit === "HIGH" ||
    explicit === "CRITICAL"
  ) {
    return explicit;
  }
  const upper = method.toUpperCase();
  if (upper === "GET" || upper === "HEAD" || upper === "OPTIONS") return "LOW";
  if (upper === "DELETE") return "HIGH";
  return "MEDIUM";
}

function sanitizeSchema(obj: unknown, stripped: string[], path = ""): unknown {
  if (obj === null || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) {
    return obj.map((item, idx) => sanitizeSchema(item, stripped, `${path}[${idx}]`));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (
      (k === "example" || k === "default") &&
      typeof v === "string" &&
      /(bearer\s+|sk_|pk_|secret|token|key_|api_key)/i.test(`${path}.${k}:${v}`)
    ) {
      stripped.push(`${path}.${k}`);
      continue;
    }
    out[k] = sanitizeSchema(v, stripped, path ? `${path}.${k}` : k);
  }
  return out;
}

export async function previewOpenApiImport(
  rawSpec: string,
  overrideName?: string,
): Promise<ImportPreview> {
  const doc = parseYaml(rawSpec) as Record<string, unknown> | null;
  if (!doc || typeof doc !== "object") {
    throw new Error("Invalid OpenAPI document");
  }

  const info = (doc.info as Record<string, unknown> | undefined) ?? {};
  const servers = (doc.servers as Array<{ url?: string }> | undefined) ?? [];
  const baseUrl = servers[0]?.url?.replace(/\/+$/, "") ?? "";
  if (!baseUrl) {
    throw new Error("OpenAPI spec must declare at least one servers[0].url");
  }

  const rawName = overrideName ?? (typeof info.title === "string" ? info.title : "api");
  const name =
    rawName
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "api";

  const strippedSecrets: string[] = [];
  const rootTags: string[] = Array.isArray(doc.tags)
    ? (doc.tags as Array<{ name?: string }>)
        .map((t) => (typeof t?.name === "string" ? t.name : ""))
        .filter(Boolean)
    : [];

  let credentialHeaderName = "Authorization";
  const components = doc.components as Record<string, unknown> | undefined;
  const securitySchemes = components?.securitySchemes as
    | Record<string, { type?: string; in?: string; name?: string }>
    | undefined;
  if (securitySchemes) {
    for (const scheme of Object.values(securitySchemes)) {
      if (scheme?.type === "apiKey" && scheme.in === "header" && scheme.name) {
        credentialHeaderName = scheme.name;
        break;
      }
    }
  }

  const paths = (doc.paths as Record<string, Record<string, unknown>> | undefined) ?? {};
  const operations: ImportedOperationDraft[] = [];

  for (const [pathTemplate, pathItem] of Object.entries(paths)) {
    if (!pathItem || typeof pathItem !== "object") continue;
    for (const [methodKey, opValue] of Object.entries(pathItem)) {
      const lowerMethod = methodKey.toLowerCase();
      if (!HTTP_METHODS.has(lowerMethod) || !opValue || typeof opValue !== "object") continue;
      const op = opValue as Record<string, unknown>;
      const operationId =
        typeof op.operationId === "string" && op.operationId.trim()
          ? op.operationId.trim()
          : `${lowerMethod}_${pathTemplate.replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_|_$/g, "")}`;

      const properties: Record<string, unknown> = {};
      const required: string[] = [];

      if (Array.isArray(op.parameters)) {
        for (const rawParam of op.parameters as Array<Record<string, unknown>>) {
          const pName = typeof rawParam.name === "string" ? rawParam.name : "";
          if (!pName) continue;
          if (rawParam.in === "header" && SECRET_HEADER_RE.test(pName)) {
            strippedSecrets.push(`parameter:${pName}`);
            continue;
          }
          properties[pName] = sanitizeSchema(
            rawParam.schema ?? { type: "string" },
            strippedSecrets,
            pName,
          );
          if (rawParam.required === true) required.push(pName);
        }
      }

      const requestBody = op.requestBody as
        | { content?: Record<string, { schema?: Record<string, unknown> }> }
        | undefined;
      const jsonSchema = requestBody?.content?.["application/json"]?.schema;
      if (jsonSchema && typeof jsonSchema === "object") {
        properties.body = sanitizeSchema(jsonSchema, strippedSecrets, "body");
      }

      const opTags = Array.isArray(op.tags)
        ? (op.tags as unknown[]).filter((t): t is string => typeof t === "string")
        : rootTags;

      operations.push({
        operationId,
        name: `${name}.${operationId}`,
        description:
          typeof op.summary === "string"
            ? op.summary
            : typeof op.description === "string"
              ? op.description
              : `${lowerMethod.toUpperCase()} ${pathTemplate}`,
        method: lowerMethod.toUpperCase(),
        pathTemplate,
        paramsSchema: {
          type: "object",
          properties,
          ...(required.length > 0 ? { required } : {}),
        },
        riskLevel: inferRiskLevel(lowerMethod, op["x-mekong-risk"]),
        tags: [...new Set([...rootTags, ...opTags])],
        projectionPath:
          typeof op["x-mekong-projection"] === "string" ? op["x-mekong-projection"] : undefined,
      });
    }
  }

  const basePreview = {
    sourceType: "openapi" as const,
    name,
    baseUrl,
    credentialPlacement: "header" as const,
    credentialHeaderName,
    tags: [...new Set(rootTags)],
    operations,
    strippedSecrets,
  };

  const digest = await sha256Hex(canonicalJson(basePreview));
  return { ...basePreview, digest };
}

function tokenizeShell(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

export async function previewCurlImport(
  curlCommand: string,
  overrideName = "curl-api",
): Promise<ImportPreview> {
  const tokens = tokenizeShell(curlCommand.replace(/\\\r?\n/g, " "));
  let method = "GET";
  let rawUrl = "";
  let credentialHeaderName = "Authorization";
  const strippedSecrets: string[] = [];
  let hasBody = false;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok === "curl") continue;
    if ((tok === "-X" || tok === "--request") && tokens[i + 1]) {
      method = tokens[++i]!.toUpperCase();
    } else if ((tok === "-H" || tok === "--header") && tokens[i + 1]) {
      const headerLine = tokens[++i]!;
      const colonIdx = headerLine.indexOf(":");
      if (colonIdx > 0) {
        const headerName = headerLine.slice(0, colonIdx).trim();
        if (SECRET_HEADER_RE.test(headerName)) {
          credentialHeaderName = headerName;
          strippedSecrets.push(`header:${headerName}`);
        }
      }
    } else if ((tok === "-d" || tok === "--data" || tok === "--data-raw") && tokens[i + 1]) {
      hasBody = true;
      if (method === "GET") method = "POST";
      const dataStr = tokens[++i]!;
      if (/(secret|token|password|api_key)/i.test(dataStr)) {
        strippedSecrets.push("body:literal_secret_stripped");
      }
    } else if (/^https?:\/\//i.test(tok)) {
      rawUrl = tok;
    }
  }

  if (!rawUrl) {
    throw new Error("cURL command does not contain an http(s) URL");
  }

  const parsedUrl = new URL(rawUrl);
  for (const [k] of parsedUrl.searchParams.entries()) {
    if (/(key|token|secret|auth)/i.test(k)) {
      strippedSecrets.push(`query:${k}`);
    }
  }

  const baseUrl = parsedUrl.origin;
  const pathTemplate = parsedUrl.pathname || "/";
  const opId = `${method.toLowerCase()}_${pathTemplate.replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_|_$/g, "") || "root"}`;

  const basePreview = {
    sourceType: "curl" as const,
    name: overrideName,
    baseUrl,
    credentialPlacement: "header" as const,
    credentialHeaderName,
    tags: ["core"],
    operations: [
      {
        operationId: opId,
        name: `${overrideName}.${opId}`,
        description: `Imported cURL ${method} ${pathTemplate}`,
        method,
        pathTemplate,
        paramsSchema: {
          type: "object",
          properties: hasBody ? { body: { type: "object" } } : {},
        },
        riskLevel: inferRiskLevel(method),
        tags: ["core"],
      },
    ],
    strippedSecrets,
  };

  const digest = await sha256Hex(canonicalJson(basePreview));
  return { ...basePreview, digest };
}
