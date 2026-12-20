# Mekong CLI v7

100% open-source (MIT) TypeScript agent runtime, encrypted API Vault, compact MCP gateway, and Cloudflare Workers + D1 hosted control plane.

## Architecture

| Package | Runtime | Purpose |
|---|---|---|
| `packages/core` (`@mekong/core`) | Portable (Node 22+ & CF Workers) | `SqlDatabase`, AES-256-GCM `CredentialVault`, SSRF-safe `safeFetch`, `Governance` + SoD `ApprovalService`, `PevRuntime`, `SophiaExecutionContractV1`, `ApiVault`, `CompactMcpGateway` |
| `packages/cli` (`mekong`) | Node 22.13+ (`node:sqlite`) | 100% offline-capable CLI (`init`, `run`/`cook`, `mcp`, `vault`, `approve`, `sophia`, `doctor`, `login`). Zero DRM, zero cloud login required. |
| `packages/cloud-worker` (`@mekong/cloud-worker`) | Cloudflare Workers + D1 + Hono | Hosted Streamable HTTP `/mcp`, `/api/v1/*` management & approval inbox, `/api/v1/billing/*` fail-closed credits ledger (Polar / MoMo / VNPAY / VietQR). |
| `packs/` | OpenAPI 3.1 YAML | Declarative reference packs: `vietqr.openapi.yaml`, `zalo-oa.openapi.yaml`, `sophia-factory.openapi.yaml`. |

## Quickstart (Self-Hosted Local CLI)

```bash
pnpm install
pnpm build
pnpm test

# Inspect local environment
node packages/cli/dist/bin.js doctor

# Preview an OpenAPI pack import (strips literal secrets, produces deterministic SHA-256 digest)
node packages/cli/dist/bin.js vault import packs/vietqr.openapi.yaml --preview

# Apply with digest, bind credential locally, approve operations, and serve MCP over stdio or HTTP
node packages/cli/dist/bin.js vault import packs/vietqr.openapi.yaml --name vietqr --apply <digest>
node packages/cli/dist/bin.js mcp serve --stdio --profile vn-bizops
```

## Self-Host vs Mekong Cloud

- **Free Forever (Local CLI)**: `@mekong/cli` + `@mekong/core` on local `node:sqlite` with BYOK, local encrypted API Vault, stdio/HTTP MCP server, and Sophia contract verification.
- **Hosted Control Plane (Mekong Cloud)**: `@mekong/cloud-worker` on Cloudflare Workers + D1 adds hosted Streamable HTTP `/mcp`, out-of-band approval inbox (`WAITING_APPROVAL`), Sophia webhook relay, and fail-closed tenant credits billing.

## License

MIT License (`LICENSE`). Patterns adapted from `bestagentkits/agentkit-mcp` carry Apache-2.0 attribution in `third_party/agentkit-mcp/`.
