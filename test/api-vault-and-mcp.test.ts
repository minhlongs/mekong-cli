import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  ApiVault,
  ApprovalService,
  CompactMcpGateway,
  CredentialVault,
  Governance,
  generateKeyBase64,
  handleMcpJsonRpc,
  parseKeyring,
  previewCurlImport,
  previewOpenApiImport,
} from "@mekong/core";
import { describe, expect, it } from "vitest";
import { DUAL_ADAPTER_FACTORIES } from "./helpers/d1-mock.js";

const VIETQR_PACK = readFileSync(resolve("packs/vietqr.openapi.yaml"), "utf8");

for (const factory of DUAL_ADAPTER_FACTORIES) {
  describe(`ApiVault & CompactMcpGateway [${factory.name}]`, () => {
    it("imports packs with digest, strips cURL secrets, re-quarantines on retarget, and executes via MCP", async () => {
      const { db, cleanup } = await factory.create();
      try {
        const keyring = await parseKeyring({ k1: generateKeyBase64() }, "k1");
        const credVault = new CredentialVault(keyring);
        const canary = "canary_vietqr_key_999";

        const mockFetch: typeof fetch = async (_url, init) => {
          const headers = new Headers(init?.headers);
          expect(headers.get("x-api-key")).toBe(canary);
          return new Response(
            JSON.stringify({
              code: "00",
              data: [{ shortName: "VCB" }, { shortName: "TCB" }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        };

        const vault = new ApiVault(db, credVault, { fetchImpl: mockFetch });
        const gov = new Governance(db);
        const approvals = new ApprovalService(db);
        const gateway = new CompactMcpGateway(vault, gov, approvals);

        // cURL secret stripping
        const curlPreview = await previewCurlImport(
          `curl -X POST https://api.vietqr.io/v2/generate -H "Authorization: Bearer sk_live_secret123" -d '{"amount":1000}'`,
          "curl-test",
        );
        expect(curlPreview.strippedSecrets).toContain("header:Authorization");

        // OpenAPI preview -> apply
        const preview = await previewOpenApiImport(VIETQR_PACK, "vietqr");
        await expect(vault.applyImport("owner1", preview, "wrong_digest")).rejects.toThrow(
          /digest mismatch/i,
        );
        const applied = await vault.applyImport("owner1", preview, preview.digest);
        expect(applied.connection.name).toBe("vietqr");

        // Operations start quarantined by default
        expect(await vault.listOperations("owner1", { includeQuarantined: false })).toHaveLength(0);

        // Bind credential out-of-band and approve list_banks
        await vault.setCredential("owner1", applied.connection.id, {
          scheme: "api_key",
          value: canary,
        });
        await vault.setOperationPolicy("owner1", "vietqr.list_banks", {
          quarantined: false,
          mode: "allow",
        });

        // MCP tools/list stays strictly < 2,000 estimated tokens
        const listRes = await handleMcpJsonRpc(
          gateway,
          { jsonrpc: "2.0", id: 1, method: "tools/list" },
          { owner: "owner1", clientId: "agent-1", profile: "vn-bizops" },
        );
        const serialized = JSON.stringify(listRes.result);
        expect(serialized.length / 4).toBeLessThan(2000);

        // MCP rejects raw credentials in tool arguments
        const badCredRes = await handleMcpJsonRpc(
          gateway,
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "mcp_call_tool",
              arguments: { name: "vietqr.list_banks", api_key: "x" },
            },
          },
          { owner: "owner1", clientId: "agent-1" },
        );
        expect(badCredRes.error?.data).toMatchObject({ code: "credential_not_accepted" });

        // BM25 search + execute with projection
        const searchRes = await handleMcpJsonRpc(
          gateway,
          {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "mcp_search_tools", arguments: { query: "vietqr banks" } },
          },
          { owner: "owner1", clientId: "agent-1", profile: "vn-bizops" },
        );
        const searchData = (
          searchRes.result as { structuredContent: { tools: Array<{ name: string }> } }
        ).structuredContent;
        expect(searchData.tools[0]?.name).toBe("vietqr.list_banks");

        const callRes = await handleMcpJsonRpc(
          gateway,
          {
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: {
              name: "mcp_call_tool",
              arguments: { name: "vietqr.list_banks", arguments: {} },
            },
          },
          { owner: "owner1", clientId: "agent-1" },
        );
        expect(JSON.stringify(callRes)).not.toContain(canary);
        expect(
          (callRes.result as { structuredContent: { status: string; data: unknown } })
            .structuredContent,
        ).toEqual({
          status: "EXECUTED",
          httpStatus: 200,
          data: ["VCB", "TCB"],
        });

        // Retargeting destination auto-re-quarantines and voids approvals
        const retarget = await vault.retargetConnection("owner1", applied.connection.id, {
          baseUrl: "https://other.vietqr.io",
        });
        expect(retarget.requarantined).toBeGreaterThan(0);
        expect(await vault.listOperations("owner1", { includeQuarantined: false })).toHaveLength(0);
      } finally {
        await cleanup();
      }
    });
  });
}
