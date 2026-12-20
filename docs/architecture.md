# Mekong CLI v7 Architecture

## Design Principles

1. **One language, three packages, hard file ceiling (`<= 95`)**: TypeScript 5.9 (`strict`, `noUncheckedIndexedAccess`) across `@mekong/core`, `@mekong/cli`, and `@mekong/cloud-worker`, enforced by `test/architecture-gates.test.ts`.
2. **Portable kernel**: `@mekong/core` relies exclusively on Web Crypto (`crypto.subtle`), standard `fetch`/`ReadableStream`, and the `SqlDatabase` port implemented by both `NodeSqliteAdapter` (`node:sqlite`) and `D1SqliteAdapter` (`D1Database`).
3. **Zero DRM & zero Multi-Kit**: Replaced with one standard MCP surface (stdio + Streamable HTTP), lightweight capability tags/profiles (`core`, `sophia`, `vn-bizops`), and declarative 1-file OpenAPI 3.1 packs (`packs/*.openapi.yaml`).

## Security & Contract Boundaries

- **CredentialVault**: Keyring (`DATA_ENCRYPTION_KEYS` JSON `{ keyId: base64_32B }`) with AES-256-GCM and AAD `["mekong-v7/credential/v1", owner, connectionId]` (and `["mekong-v7/sealed-data/v1", purpose, owner, connectionId]` for sealed payloads). Agents never read or write credentials over MCP (`credential_not_accepted`).
- **safeFetch**: Hop-by-hop redirect validation (`maxRedirects <= 3`), blocks IPv4/IPv6 private, loopback, link-local (`169.254.169.254`), CGNAT (`100.64.0.0/10`), RFC2606/local suffixes, enforces streaming byte caps on `ReadableStream`, and refuses cross-origin redirects whenever any header outside the 12 non-credential protocol headers is present.
- **Governance & ApprovalService**: Single fail-closed risk classifier (`LOW|MEDIUM -> SAFE`, `HIGH -> REVIEW_REQUIRED`, `CRITICAL|unknown -> FORBIDDEN`), `untrustedContext` LOW-only cap, and single-use approvals bound to canonical JSON SHA-256 `argsDigest`, destination `fingerprint`, expiration, and atomic `requester_client_id != decided_by_client_id` SQL checks.
- **SophiaExecutionContractV1 (`mekong.sophia.execution_contract.v1`)**: 10 canonical operations, 4 independent outcome axes (`executionOutcome`, `verificationOutcome`, `deliveryOutcome`, `businessOutcome`), strict `verifiedSuccessClaimPermitted` invariant, HMAC-SHA256 `ImmutableMandate` verified on read, `(sourceId, eventId)` deduplication, and SSRF-safe transactional outbox.
- **Cloud Worker Billing (`packages/cloud-worker`)**: Preserves v6 D1 `0001_init_raas_schema.sql` (`tenants`, `credits`, `missions`) and adds `0002_v7_vault_and_payments.sql` (`payment_events` with `UNIQUE(provider, external_order_id)`). Payment webhooks (Polar, MoMo, VNPAY, VietQR) fail closed (`503` unconfigured secret, `401` missing/invalid constant-time HMAC) and credit atomically in a single D1 batch.
