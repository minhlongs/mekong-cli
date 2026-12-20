export {
  D1SqliteAdapter,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
} from "./db/d1-sqlite-adapter.js";
export { CORE_MIGRATIONS } from "./db/migrations.js";
export { NodeSqliteAdapter } from "./db/node-sqlite-adapter.js";
export {
  runMigrations,
  type SqlDatabase,
  type SqlMigration,
  type SqlRunResult,
  type SqlStatement,
  type SqlValue,
} from "./db/sql-database.js";

export { isBlockedHostname, isBlockedIp, isBlockedIpv4, isBlockedIpv6 } from "./net/ip.js";
export {
  assertSafeDestination,
  NON_CREDENTIAL_HEADERS,
  SafeFetchError,
  safeFetch,
  type SafeFetchErrorCode,
  type SafeFetchPolicy,
} from "./net/safe-fetch.js";

export {
  canonicalJson,
  constantTimeEqual,
  CredentialError,
  CredentialVault,
  fromBase64,
  generateKeyBase64,
  hmacHex,
  parseKeyring,
  sha256Hex,
  toBase64,
  toHex,
  type CredentialBinding,
  type CredentialErrorCode,
  type EncryptedEnvelope,
  type Keyring,
  type StoredCredential,
} from "./vault/credential-vault.js";
export {
  previewCurlImport,
  previewOpenApiImport,
  type ImportedOperationDraft,
  type ImportPreview,
  type RiskLevel,
} from "./vault/importers.js";
export { projectResponse } from "./vault/projection.js";
export {
  ApiVault,
  computeOperationFingerprint,
  type ConnectionKind,
  type FingerprintInput,
  type OperationMode,
  type VaultConnection,
  type VaultOperation,
} from "./vault/api-vault.js";

export {
  assertApprovalDecideScope,
  assertManagementScope,
  classifyRisk,
  Governance,
  SeparationOfDutiesError,
  type ActionClass,
  type GovernanceDecision,
  type GovernanceEvaluationInput,
  type TokenScope,
} from "./governance/governance.js";
export {
  ApprovalService,
  computeArgsDigest,
  type ApprovalRecord,
  type ApprovalStatus,
} from "./governance/approval-service.js";

export {
  CANONICAL_STAGES,
  EXECUTION_TRUTH_STATUSES,
  MAX_REPAIR_ATTEMPTS,
  PevRuntime,
  type ExecutionTruthStatus,
  type PevRunInput,
  type PevRunResult,
  type PevStage,
  type PevStepResult,
} from "./runtime/pev-runtime.js";
export {
  createSophiaOutcomeEnvelope,
  MandateIntegrityError,
  SOPHIA_CONTRACT_OPERATIONS,
  SOPHIA_CONTRACT_VERSION,
  SophiaContractValidationError,
  SophiaExecutionContractV1,
  type BusinessOutcome,
  type CostStatus,
  type DeliveryOutcome,
  type ExecutionOutcome,
  type ImmutableMandate,
  type SophiaCostUsage,
  type SophiaOutcomeEnvelope,
  type SophiaTaskSubmissionRequest,
  type SophiaTicketAssignment,
  type VerificationOutcome,
} from "./runtime/sophia-contract.js";

export { bm25Search, type Bm25Hit, type SearchableDocument } from "./mcp/bm25.js";
export {
  COMPACT_META_TOOLS,
  CompactMcpGateway,
  type McpCallerContext,
  type McpToolDescriptor,
} from "./mcp/gateway.js";
export {
  callRemoteMcp,
  handleMcpJsonRpc,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from "./mcp/transport.js";
