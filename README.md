# Mekong CLI v7

100% open-source (MIT) TypeScript agent runtime, encrypted API Vault, compact MCP gateway, and Cloudflare Workers + D1 hosted control plane.

## Architecture & Business Model

| Package | Runtime | Purpose |
|---|---|---|
| `packages/core` (`@mekong/core`) | Portable (Node 22+ & Cloudflare Workers) | `SqlDatabase`, AES-256-GCM `CredentialVault`, SSRF-safe `safeFetch`, `Governance` + SoD `ApprovalService`, `PevRuntime`, `SophiaExecutionContractV1`, `ApiVault`, `CompactMcpGateway` |
| `packages/cli` (`mekong`) | Node 22.13+ (`node:sqlite`) | 100% offline-capable CLI (`init`, `run`/`cook`, `mcp`, `vault`, `approve`, `sophia`, `doctor`, `login`, `--version`). Zero DRM, zero cloud login required. |
| `packages/cloud-worker` (`@mekong/cloud-worker`) | Cloudflare Workers + D1 + Hono | Hosted Streamable HTTP `/mcp`, `/api/v1/*` management & approval inbox, `/api/v1/billing/*` fail-closed credits ledger (Polar / MoMo / VNPAY / VietQR). |
| `packs/` | OpenAPI 3.1 YAML | Declarative reference packs: `vietqr.openapi.yaml`, `zalo-oa.openapi.yaml`, `sophia-factory.openapi.yaml`. |

### Free Forever (MIT Local CLI) vs Hosted Control Plane (Mekong Cloud)

- **Free Forever (Self-Hosted Local CLI)**: `@mekong/cli` + `@mekong/core` run 100% locally on Node 22.13+ `node:sqlite` with BYOK, local AES-256-GCM encrypted API Vault (`$MEKONG_HOME/keyring.json`, `0600`), stdio/Streamable HTTP MCP server, and Sophia contract verification. Zero telemetry lock-in, zero DRM, zero mandatory cloud login.
- **Hosted Control Plane (Mekong Cloud)**: `@mekong/cloud-worker` on Cloudflare Workers + D1 provides multi-tenant Streamable HTTP `/mcp`, out-of-band approval inbox (`WAITING_APPROVAL`), Sophia webhook relay, and fail-closed tenant credits billing (Polar, MoMo, VNPAY, VietQR).

## Quickstart (Self-Hosted Local CLI)

Requires Node `>= 22.13.0` and `pnpm@9.15.0`.

```bash
pnpm install
pnpm build
pnpm test

# Check CLI version and local environment
node packages/cli/dist/bin.js --version
node packages/cli/dist/bin.js doctor

# Initialize local SQLite database and 0600 keyring in $MEKONG_HOME (default: ./.mekong)
node packages/cli/dist/bin.js init

# Preview an OpenAPI pack import (strips literal secrets, emits deterministic SHA-256 digest)
node packages/cli/dist/bin.js vault import packs/vietqr.openapi.yaml --name vietqr --preview

# Apply with digest, approve an operation, and retarget base URL safely (auto re-quarantines)
node packages/cli/dist/bin.js vault import packs/vietqr.openapi.yaml --name vietqr --apply <digest>
node packages/cli/dist/bin.js vault approve vietqr.list_banks
node packages/cli/dist/bin.js vault retarget vietqr --base-url https://sandbox.vietqr.io

# Serve Compact MCP locally over stdio or loopback Streamable HTTP
node packages/cli/dist/bin.js mcp serve --stdio --profile vn-bizops
node packages/cli/dist/bin.js mcp serve --http --port 8787 --profile vn-bizops

# Call a remote authenticated Streamable HTTP MCP endpoint
MEKONG_MCP_TOKEN="<bearer>" node packages/cli/dist/bin.js mcp connect https://mcp.agentkit.best/mcp \
  --profile vn-bizops --call mcp_list_servers --args '{}'
```

## CLI Command Reference (`v7.0.0`)

| Command | Usage | Notes |
|---|---|---|
| `--version`, `-v` | `mekong --version` | Prints `7.0.0` and exits `0`. |
| `init` | `mekong init` | Initializes `$MEKONG_HOME/mekong.db` and `keyring.json` (`0600`). |
| `run` / `cook` | `mekong run <goal> [--risk LOW\|MEDIUM\|HIGH\|CRITICAL] [--dry-run \| --cmd <shell> \| --op <op> [--args '<json>'] [--approval <id>]]` | Executes through the 10-stage `PevRuntime`. |
| `vault import` | `mekong vault import <openapi-or-curl> [--preview \| --name <name> --apply <digest>]` | Two-phase digest-locked import; new operations default to `quarantined: true`, `mode: ask`. |
| `vault list` | `mekong vault list [--tag <tag>]` | Lists connections and operations (including quarantined). |
| `vault set-credential` | `mekong vault set-credential <conn> <value> [--scheme bearer\|api_key\|basic\|header] [--header <name>]` | Encrypts credential with AES-256-GCM; supports `MEKONG_CREDENTIAL_VALUE` env var. |
| `vault approve` | `mekong vault approve <operation>` | Removes quarantine on a reviewed operation. |
| `vault policy` | `mekong vault policy <operation> --mode allow\|ask\|deny` | Sets execution policy mode for an operation. |
| `vault retarget` | `mekong vault retarget <conn> [--base-url <url>] [--header <name>]` | Updates destination URL/header, re-quarantines affected operations, and expires pending/approved approvals. |
| `approve` | `mekong approve <list \| decide <id> [--approve\|--deny] [--by <id>]>` | Manages out-of-band `WAITING_APPROVAL` requests with Separation of Duties. |
| `mcp serve` | `mekong mcp serve [--stdio \| --http [--port 8787]] [--profile <tag>]` | Runs Compact MCP (`< 2,000` estimated discovery tokens) with Host/Origin DNS-rebinding guards on HTTP. |
| `mcp connect` | `mekong mcp connect <https-url> [--token <bearer>] [--profile <tag>] [--call <tool> [--args '<json>']]` | Calls remote MCP (`tools/list` by default, or `tools/call` with `--call`); reads `MEKONG_MCP_TOKEN` fallback; enforces `safeFetch` SSRF blocks. |
| `sophia` | `mekong sophia <submit <goal> [--source <id>] [--event <id>] \| status <id> \| verify <id>>` | Runs `SophiaExecutionContractV1` ticket lifecycle and verification evidence. |
| `doctor` | `mekong doctor` | Verifies Node 22+ `node:sqlite`, Web Crypto, local store, and MCP token budget. |
| `login` | `mekong login [--endpoint <url>] [--token <token>]` | Optional Mekong Cloud control plane link (`MEKONG_CLOUD_TOKEN` fallback). |

## Cloudflare Workers & D1 Deployment Runbook

### 1. Apply D1 Migrations

Migrations live in `packages/cloud-worker/migrations/` (`0001_init_raas_schema.sql` and `0002_v7_vault_and_payments.sql`):

```bash
# Local D1 dry-run
npx wrangler d1 migrations apply mekong-db --local --config packages/cloud-worker/wrangler.toml

# Production remote D1
npx wrangler d1 migrations apply mekong-db --remote --config packages/cloud-worker/wrangler.toml
```

### 2. Provision Wrangler Secrets (Never Commit Values)

Set all required secrets with `wrangler secret put --config packages/cloud-worker/wrangler.toml`:

- `AUTH_SIGNING_SECRET` — HMAC-SHA256 signing key (`>= 16` chars, recommended 32+ random bytes) for Cloud Bearer tokens.
- `DATA_ENCRYPTION_KEYS` — JSON keyring `{"k1":"<base64-32-bytes>"}` for AES-256-GCM `CredentialVault`.
- `DATA_ENCRYPTION_CURRENT_KEY_ID` — Active key ID in `DATA_ENCRYPTION_KEYS` (e.g. `k1`).
- `MANDATE_SECRET` — HMAC-SHA256 key for `SophiaExecutionContractV1` `ImmutableMandate` verification.
- `POLAR_WEBHOOK_SECRET` — Polar webhook HMAC secret (fail-closed `503` if unset).
- `MOMO_SECRET_KEY` — MoMo IPN HMAC secret (fail-closed `503` if unset).
- `VNPAY_HASH_SECRET` — VNPAY IPN HMAC secret (fail-closed `503` if unset).
- `VIETQR_WEBHOOK_SECRET` — VietQR webhook HMAC secret (fail-closed `503` if unset).

### 3. Secret Rotation

1. **Keyring (`DATA_ENCRYPTION_KEYS`)**: Add the new key ID (`{"k1":"<old>","k2":"<new>"}`) via `wrangler secret put DATA_ENCRYPTION_KEYS`, then set `DATA_ENCRYPTION_CURRENT_KEY_ID` to `k2`. Existing envelopes encrypted under `k1` continue to decrypt until re-encrypted; remove `k1` only after all rows are rotated.
2. **Auth & Webhook Secrets**: Rotate `AUTH_SIGNING_SECRET`, `MANDATE_SECRET`, or payment provider secrets via `wrangler secret put <NAME> --config packages/cloud-worker/wrangler.toml` during a planned maintenance window and reissue active short-lived bearer tokens.

### 4. Deploy Worker

```bash
pnpm build:worker
npx wrangler deploy --config packages/cloud-worker/wrangler.toml
```

## 6-Tier Handover Verification Checklist

Run all 6 tiers from a clean checkout before release or handover:

1. **Tier 1 — Build (`tsc -b`)**: `pnpm build` exits `0` and produces executable `packages/cli/dist/bin.js`.
2. **Tier 2 — Strict Typecheck**: `pnpm typecheck` exits `0` across all 3 packages and `test/` with zero `: any`.
3. **Tier 3 — Lint & Format (Biome)**: `pnpm lint` exits `0` (`noExplicitAny: error`).
4. **Tier 4 — Conformance, Architecture Gates & CLI E2E**: `pnpm test` exits `0`, verifying tracked files `<= 95`, zero LLM SDKs/`node:fs` in `@mekong/core`, Compact MCP `tools/list` `< 2,000` estimated tokens, governed `/mcp` D1 query budget `<= 6`, fail-closed payment webhooks, and `test/cli-e2e.test.ts` (version, vault retarget re-quarantine, SSRF block, remote MCP auth/call).
5. **Tier 5 — Cloudflare Worker Bundle Dry-Run**: `pnpm build:worker` exits `0` with zero Node-only import errors.
6. **Tier 6 — Live CLI Smoke**: Run `node packages/cli/dist/bin.js --version` (`7.0.0`) and `node packages/cli/dist/bin.js doctor` (`nodeSqliteAvailable: true`, `webCryptoAvailable: true`, `drmEnabled: false`, `mcpDiscoveryEstimatedTokens < 2000`).

## License

MIT License (`LICENSE`). Patterns adapted from `bestagentkits/agentkit-mcp` carry Apache-2.0 attribution in `third_party/agentkit-mcp/`.
