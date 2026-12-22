# Mekong CLI v7 Architecture & Operations Runbook

## Design Principles

1. **One language, three packages, hard file ceiling (`<= 95`)**: TypeScript 5.9 (`strict`, `noUncheckedIndexedAccess`) across `@mekong/core`, `@mekong/cli`, and `@mekong/cloud-worker`, enforced by `test/architecture-gates.test.ts`.
2. **Portable kernel**: `@mekong/core` relies exclusively on Web Crypto (`crypto.subtle`), standard `fetch`/`ReadableStream`, and the `SqlDatabase` port implemented by both `NodeSqliteAdapter` (`node:sqlite`) and `D1SqliteAdapter` (`D1Database`). Zero vendor LLM SDKs and zero `node:fs` imports are permitted inside `packages/core/src/`.
3. **Zero DRM & zero Multi-Kit**: Replaced with one standard MCP surface (stdio + Streamable HTTP), lightweight capability tags/profiles (`core`, `sophia`, `vn-bizops`), and declarative 1-file OpenAPI 3.1 packs (`packs/*.openapi.yaml`).

## Dual-Distribution Business Architecture

| Layer | Distribution | State & Runtime | Monetization / License |
|---|---|---|---|
| `@mekong/core` + `@mekong/cli` | 100% Open-Source CLI | Local `node:sqlite` + `$MEKONG_HOME/keyring.json` (`0600`) | MIT License, free forever, offline-first, BYOK, zero cloud login required. |
| `@mekong/cloud-worker` | Hosted Control Plane | Cloudflare Workers + D1 (`mekong-db`) + KV (`RATE_LIMIT_KV`) | Hosted multi-tenant `/mcp`, out-of-band approval inbox, Sophia webhook relay, and credits billing (Polar / MoMo / VNPAY / VietQR). |

## Security & Contract Boundaries

- **CredentialVault**: Keyring (`DATA_ENCRYPTION_KEYS` JSON `{ keyId: base64_32B }`) with AES-256-GCM and AAD `["mekong-v7/credential/v1", owner, connectionId]` (and `["mekong-v7/sealed-data/v1", purpose, owner, connectionId]` for sealed payloads). Agents never read or write credentials over MCP (`credential_not_accepted`).
- **safeFetch**: Hop-by-hop redirect validation (`maxRedirects <= 3`), blocks IPv4/IPv6 private, loopback, link-local (`169.254.169.254`), CGNAT (`100.64.0.0/10`), RFC2606/local suffixes, enforces streaming byte caps on `ReadableStream`, and refuses cross-origin redirects whenever any header outside the 12 non-credential protocol headers is present.
- **Destination Retargeting & Fingerprints**: Every imported operation carries a SHA-256 fingerprint over `(method, pathTemplate, paramsSchema, riskLevel, origin, baseUrl, credentialPlacement, headerNames, secretRef)`. Calling `ApiVault.retargetConnection` (exposed via `mekong vault retarget <conn> --base-url <url> [--header <name>]`) recomputes fingerprints, automatically re-quarantines any changed operation (`quarantined = 1`, `mode = 'ask'`), and atomically expires pending/approved approvals.
- **Governance & ApprovalService**: Single fail-closed risk classifier (`LOW|MEDIUM -> SAFE`, `HIGH -> REVIEW_REQUIRED`, `CRITICAL|unknown -> FORBIDDEN`), `untrustedContext` LOW-only cap, and single-use approvals bound to canonical JSON SHA-256 `argsDigest`, destination `fingerprint`, expiration, and atomic `requester_client_id != decided_by_client_id` SQL checks.
- **Compact MCP Surface**: `tools/list` stays strictly `< 2,000` estimated tokens (`chars / 4 < 2000`). `mekong mcp serve --http` validates `Host` and `Origin` against loopback (`127.0.0.1`, `localhost`, `[::1]`) and enforces a 1 MiB body cap. `mekong mcp connect <url>` supports `--token` (or `MEKONG_MCP_TOKEN`), `--profile` (`x-mekong-profile`), `--call <tool>`, and `--args '<json>'` through `NODE_SAFE_FETCH_POLICY` without ever echoing tokens.
- **SophiaExecutionContractV1 (`mekong.sophia.execution_contract.v1`)**: 10 canonical operations, 4 independent outcome axes (`executionOutcome`, `verificationOutcome`, `deliveryOutcome`, `businessOutcome`), strict `verifiedSuccessClaimPermitted` invariant, HMAC-SHA256 `ImmutableMandate` verified on read, `(sourceId, eventId)` deduplication, and SSRF-safe transactional outbox.
- **Cloud Worker Billing (`packages/cloud-worker`)**: Preserves v6 D1 `0001_init_raas_schema.sql` (`tenants`, `credits`, `missions`) and adds `0002_v7_vault_and_payments.sql` (`payment_events` with `UNIQUE(provider, external_order_id)`). Payment webhooks (Polar, MoMo, VNPAY, VietQR) fail closed (`503` unconfigured secret, `401` missing/invalid constant-time HMAC) and credit atomically in a single D1 batch. Governed `/mcp` `tools/call` executes in `<= 6` D1 queries.

## Cloudflare D1 & Secret Operations

### Migrations

```bash
npx wrangler d1 migrations apply mekong-db --local --config packages/cloud-worker/wrangler.toml
npx wrangler d1 migrations apply mekong-db --remote --config packages/cloud-worker/wrangler.toml
```

### Required Production Secrets (`wrangler secret put`)

| Secret | Purpose | Failure Mode if Unset |
|---|---|---|
| `AUTH_SIGNING_SECRET` | HMAC-SHA256 signing & verification of Cloud Bearer tokens | Fail-closed `503 auth_not_configured` |
| `DATA_ENCRYPTION_KEYS` | JSON map `{ keyId: base64_32B }` for AES-256-GCM vault | Throws on worker service init |
| `DATA_ENCRYPTION_CURRENT_KEY_ID` | Active encryption key ID in `DATA_ENCRYPTION_KEYS` | Defaults to first key if omitted; set explicitly for rotation |
| `MANDATE_SECRET` | HMAC-SHA256 key for `SophiaExecutionContractV1` mandates | Sophia routes disabled (`null` service) |
| `POLAR_WEBHOOK_SECRET` | Polar billing webhook signature verification | Fail-closed `503` |
| `MOMO_SECRET_KEY` | MoMo IPN signature verification | Fail-closed `503` |
| `VNPAY_HASH_SECRET` | VNPAY IPN signature verification | Fail-closed `503` |
| `VIETQR_WEBHOOK_SECRET` | VietQR webhook signature verification | Fail-closed `503` |

### Key Rotation Procedure

1. Generate a new 32-byte base64 key (`node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"`).
2. Update `DATA_ENCRYPTION_KEYS` to include both the previous key ID and the new key ID (`{"k1":"...","k2":"..."}`).
3. Update `DATA_ENCRYPTION_CURRENT_KEY_ID` to `k2` so all new writes encrypt with `k2` while reads transparently decrypt `k1` and `k2`.
4. Re-encrypt stored credentials under `k2`, then remove `k1` from `DATA_ENCRYPTION_KEYS`.

## 6-Tier Handover Verification Matrix

| Tier | Command | Pass Criteria |
|---|---|---|
| 1. Build | `pnpm build` | Exits `0`; `packages/cli/dist/bin.js` built and `chmod 0755`. |
| 2. Typecheck | `pnpm typecheck` | Exits `0` across `core`, `cli`, `cloud-worker`, and `test/`. |
| 3. Lint | `pnpm lint` | Biome exits `0` (`noExplicitAny: error`). |
| 4. Automated Tests & Gates | `pnpm test` | All Vitest suites pass: core conformance, billing fail-closed, `architecture-gates.test.ts` (`<= 95` tracked files, `< 2,000` MCP tokens, `<= 6` D1 queries), and `cli-e2e.test.ts`. |
| 5. Worker Bundle | `pnpm build:worker` | Wrangler dry-run bundle exits `0` with zero Node-only imports in Worker graph. |
| 6. CLI Smoke | `node packages/cli/dist/bin.js --version && node packages/cli/dist/bin.js doctor` | Prints `7.0.0`, `nodeSqliteAvailable: true`, `webCryptoAvailable: true`, `drmEnabled: false`. |
