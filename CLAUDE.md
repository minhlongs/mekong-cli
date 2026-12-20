# CLAUDE.md

Mekong CLI v7 — 100% open-source (MIT + Apache-2.0 `third_party/` notices) TypeScript monorepo.

## Commands

Run from repo root (Node 22.13+ and `pnpm@9.15`):
- `pnpm install`
- `pnpm build` — compiles `packages/core`, `packages/cli`, and `packages/cloud-worker` via `tsc -b`
- `pnpm typecheck` — strict TypeScript check across all 3 packages and `test/`
- `pnpm lint` — Biome lint & format check (`noExplicitAny: error`)
- `pnpm test` — Vitest conformance suite (NodeSqliteAdapter + D1 mock) + `test/architecture-gates.test.ts`

## Architecture

Three packages, one portable TypeScript kernel, hard tracked file ceiling `<= 95`:
- `packages/core` (`@mekong/core`) — environment-neutral kernel (`SqlDatabase`, `CredentialVault`, `safeFetch`, `Governance`, `ApprovalService`, `PevRuntime`, `SophiaExecutionContractV1`, `ApiVault`, `CompactMcpGateway`). Zero vendor LLM SDKs; zero Node FS globals.
- `packages/cli` (`mekong`) — offline-first Node 22+ CLI (`init`, `run`/`cook`, `mcp`, `vault`, `approve`, `sophia`, `doctor`, `login`) on `node:sqlite`. Zero DRM, zero cloud login required.
- `packages/cloud-worker` (`@mekong/cloud-worker`) — Hono + Cloudflare Workers + D1 hosted control plane (`/healthz`, `/.well-known/oauth-protected-resource/mcp`, `/mcp`, `/api/v1/*`, `/api/v1/billing/*`).
- `packs/` — 3 declarative OpenAPI 3.1 packs (`vietqr`, `zalo-oa`, `sophia-factory`).

## Enforced CI Invariants (`test/architecture-gates.test.ts`)

- Tracked files `<= 95` (`git ls-files`)
- Zero `: any`, zero fallback secret literals, zero LLM vendor SDKs or `node:fs` in `@mekong/core`
- Compact MCP `tools/list` `< 2,000` estimated tokens (`chars / 4 < 2000`)
- D1 query budget `<= 6` queries per governed tool call
- Fail-closed payment webhooks (`401` missing/bad signature, `503` unconfigured secret, `UNIQUE(provider, external_order_id)` replay protection)
