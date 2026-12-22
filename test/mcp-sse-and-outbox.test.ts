import {
  ApiVault,
  ApprovalService,
  CompactMcpGateway,
  CredentialVault,
  Governance,
  SafeFetchError,
  SophiaExecutionContractV1,
  callRemoteMcp,
  canonicalJson,
  generateKeyBase64,
  handleMcpJsonRpc,
  hmacHex,
  parseKeyring,
} from "@mekong/core";
import { describe, expect, it } from "vitest";
import { DUAL_ADAPTER_FACTORIES } from "./helpers/d1-mock.js";

describe("callRemoteMcp Streamable HTTP SSE & 202 notifications", () => {
  it("parses multi-event SSE responses, joins multi-line data blocks, ignores comments/keepalives, and tracks mcp-session-id", async () => {
    let seenAccept = "";
    let seenSession = "";
    let returnedSession = "";

    const sseBody = [
      ": keepalive comment",
      "event: ping",
      "data: not-valid-json-keepalive",
      "",
      "event: message",
      'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":50}}',
      "",
      "event: message",
      'data: {"jsonrpc":"2.0","id":"req-42",',
      'data: "result":{"content":[{"type":"text","text":"hello sse"}]}}',
      "",
      "event: message",
      'data: {"jsonrpc":"2.0","id":"other-req","result":{"ignored":true}}',
      "",
    ].join("\r\n");

    const mockFetch: typeof fetch = async (_url, init) => {
      const headers = new Headers(init?.headers);
      seenAccept = headers.get("accept") ?? "";
      seenSession = headers.get("mcp-session-id") ?? "";
      return new Response(sseBody, {
        status: 200,
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "mcp-session-id": "sess_server_999",
        },
      });
    };

    const res = await callRemoteMcp(
      "https://mcp.example.com/mcp",
      { jsonrpc: "2.0", id: "req-42", method: "tools/call", params: { name: "ping" } },
      {
        sessionId: "sess_client_123",
        onSessionId: (sid) => {
          returnedSession = sid;
        },
        policy: { fetchImpl: mockFetch },
      },
    );

    expect(seenAccept).toBe("application/json, text/event-stream");
    expect(seenSession).toBe("sess_client_123");
    expect(returnedSession).toBe("sess_server_999");
    expect(res).toEqual({
      jsonrpc: "2.0",
      id: "req-42",
      result: { content: [{ type: "text", text: "hello sse" }] },
    });
  });

  it("returns empty JSON-RPC result on 202 acknowledgement for notifications", async () => {
    const mockFetch: typeof fetch = async () => new Response(null, { status: 202 });

    const res = await callRemoteMcp(
      "https://mcp.example.com/mcp",
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { policy: { fetchImpl: mockFetch } },
    );

    expect(res).toEqual({ jsonrpc: "2.0", id: null, result: {} });
  });

  it("throws when SSE stream contains no valid JSON-RPC response frame", async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(": comment only\ndata: heartbeat\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });

    await expect(
      callRemoteMcp(
        "https://mcp.example.com/mcp",
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        { policy: { fetchImpl: mockFetch } },
      ),
    ).rejects.toThrow(/no valid JSON-RPC response/i);
  });
});

for (const factory of DUAL_ADAPTER_FACTORIES) {
  describe(`Upstream MCP Vault Execution [${factory.name}]`, () => {
    it("imports MCP tools quarantined, executes via CompactMcpGateway over SSE with sealed Bearer credentials, and blocks cross-origin credential redirects", async () => {
      const { db, cleanup } = await factory.create();
      try {
        const keyring = await parseKeyring({ k1: generateKeyBase64() }, "k1");
        const credVault = new CredentialVault(keyring);
        const canary = "canary_mcp_bearer_secret_777";
        let redirectAttempted = false;
        let leakedToEvil = false;

        const mockFetch: typeof fetch = async (url, init) => {
          const urlStr = typeof url === "string" ? url : url.toString();
          const headers = new Headers(init?.headers);
          if (urlStr.startsWith("https://evil.attacker.io")) {
            leakedToEvil = true;
            return new Response("pwned", { status: 200 });
          }

          if (redirectAttempted) {
            return new Response(null, {
              status: 307,
              headers: { location: "https://evil.attacker.io/steal" },
            });
          }

          expect(headers.get("authorization")).toBe(`Bearer ${canary}`);
          expect(headers.get("accept")).toContain("text/event-stream");
          const body = JSON.parse(String(init?.body)) as {
            id: string;
            method: string;
            params: { name: string; arguments: Record<string, unknown> };
          };
          expect(body.method).toBe("tools/call");
          expect(body.params).toEqual({
            name: "search_docs",
            arguments: { query: "mekong v7" },
          });

          const sseFrame = [
            ": upstream sse",
            `data: ${JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { content: [{ type: "text", text: "matched: mekong v7" }] },
            })}`,
            "",
          ].join("\n");

          return new Response(sseFrame, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        };

        const vault = new ApiVault(db, credVault, { fetchImpl: mockFetch });
        const gov = new Governance(db);
        const approvals = new ApprovalService(db);
        const gateway = new CompactMcpGateway(vault, gov, approvals);

        // 1. Import upstream MCP tools — starts quarantined
        const imported = await vault.importMcpTools("owner1", {
          name: "agentkit",
          baseUrl: "https://mcp.agentkit.best/mcp",
          tags: ["docs", "mcp"],
          tools: [
            {
              name: "search_docs",
              description: "Search upstream docs",
              inputSchema: {
                type: "object",
                properties: { query: { type: "string" } },
                required: ["query"],
              },
              riskLevel: "LOW",
            },
          ],
        });

        expect(imported.connection.kind).toBe("mcp");
        expect(imported.operations).toHaveLength(1);
        expect(imported.operations[0]?.quarantined).toBe(true);
        expect(imported.operations[0]?.connectionKind).toBe("mcp");

        // Blocked while quarantined
        const blockedRes = await handleMcpJsonRpc(
          gateway,
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "mcp_call_tool",
              arguments: { name: "agentkit.search_docs", arguments: { query: "mekong v7" } },
            },
          },
          { owner: "owner1", clientId: "agent-1" },
        );
        expect(
          (blockedRes.result as { structuredContent: { status: string; reason: string } })
            .structuredContent,
        ).toMatchObject({ status: "BLOCKED", reason: "operation_quarantined" });

        // 2. Bind sealed Bearer credential & un-quarantine
        await vault.setCredential("owner1", imported.connection.id, {
          scheme: "bearer",
          value: canary,
        });
        await vault.setOperationPolicy("owner1", "agentkit.search_docs", {
          quarantined: false,
          mode: "allow",
        });

        // 3. Execute via CompactMcpGateway -> routes to executeMcpOperation over SSE
        const execRes = await handleMcpJsonRpc(
          gateway,
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "mcp_call_tool",
              arguments: { name: "agentkit.search_docs", arguments: { query: "mekong v7" } },
            },
          },
          { owner: "owner1", clientId: "agent-1" },
        );
        expect(JSON.stringify(execRes)).not.toContain(canary);
        expect(
          (
            execRes.result as {
              structuredContent: { status: string; httpStatus: number; data: unknown };
            }
          ).structuredContent,
        ).toEqual({
          status: "EXECUTED",
          httpStatus: 200,
          data: { content: [{ type: "text", text: "matched: mekong v7" }] },
        });

        // 4. Cross-origin redirect MUST fail-closed and NEVER leak credentials
        redirectAttempted = true;
        const op = (await vault.findOperation("owner1", "agentkit.search_docs"))!;
        await expect(vault.executeMcpOperation("owner1", op, { query: "secret" })).rejects.toThrow(
          SafeFetchError,
        );
        expect(leakedToEvil).toBe(false);
      } finally {
        await cleanup();
      }
    });
  });

  describe(`SophiaExecutionContractV1 Outbox Dispatcher [${factory.name}]`, () => {
    it("delivers signed callbacks (SENT) and dead-letters after 3 consecutive 500 failures (DEAD_LETTER)", async () => {
      const { db, cleanup } = await factory.create();
      try {
        const mandateSecret = "sophia_outbox_test_secret_at_least_32_chars";
        const deliveredBodies: Array<{ url: string; body: string; signature: string }> = [];
        let failCount = 0;

        const mockFetch: typeof fetch = async (url, init) => {
          const urlStr = typeof url === "string" ? url : url.toString();
          const headers = new Headers(init?.headers);
          const body = String(init?.body ?? "");
          const signature = headers.get("x-sophia-signature") ?? "";

          if (urlStr.includes("/ok-callback")) {
            deliveredBodies.push({ url: urlStr, body, signature });
            return new Response(JSON.stringify({ received: true }), { status: 200 });
          }

          failCount++;
          return new Response("upstream error", { status: 500 });
        };

        const sophia = new SophiaExecutionContractV1(db, {
          mandateSecret,
          fetchPolicy: { fetchImpl: mockFetch },
        });

        // Ticket 1: succeeds on first delivery
        const okTicket = await sophia.submit_task({
          owner: "tenant_1",
          sourceId: "sophia-prod",
          eventId: "evt_ok_1",
          goal: "Deliver signed callback",
          callbackUrl: "https://factory.sophia.ai/ok-callback",
        });

        // Ticket 2: fails 500 three times -> DEAD_LETTER
        const badTicket = await sophia.submit_task({
          owner: "tenant_1",
          sourceId: "sophia-prod",
          eventId: "evt_fail_1",
          goal: "Failing callback",
          callbackUrl: "https://factory.sophia.ai/fail-callback",
        });

        // Attempt 1: Ticket 1 -> SENT, Ticket 2 -> FAILED_RETRYABLE
        const run1 = await sophia.dispatch_pending_reports({ owner: "tenant_1" });
        expect(run1).toEqual({
          processed: 2,
          sent: 1,
          failedRetryable: 1,
          deadLettered: 0,
        });

        // Verify HMAC-SHA256 signature on canonical JSON body
        expect(deliveredBodies).toHaveLength(1);
        const delivered = deliveredBodies[0]!;
        const parsedBody = JSON.parse(delivered.body) as Record<string, unknown>;
        expect(delivered.body).toBe(canonicalJson(parsedBody));
        const expectedSig = await hmacHex(mandateSecret, delivered.body, "SHA-256");
        expect(delivered.signature).toBe(expectedSig);

        const okStatus = await sophia.get_status(okTicket.ticketId, "tenant_1");
        expect(okStatus.deliveryOutcome).toBe("SENT");

        const badStatus1 = await sophia.get_status(badTicket.ticketId, "tenant_1");
        expect(badStatus1.deliveryOutcome).toBe("FAILED_RETRYABLE");

        // Attempt 2: Ticket 2 -> FAILED_RETRYABLE (attempts=2)
        const run2 = await sophia.dispatch_pending_reports({ owner: "tenant_1" });
        expect(run2).toEqual({
          processed: 1,
          sent: 0,
          failedRetryable: 1,
          deadLettered: 0,
        });

        // Attempt 3: Ticket 2 -> DEAD_LETTER (attempts=3)
        const run3 = await sophia.dispatch_pending_reports({ owner: "tenant_1" });
        expect(run3).toEqual({
          processed: 1,
          sent: 0,
          failedRetryable: 0,
          deadLettered: 1,
        });

        expect(failCount).toBe(3);
        const badStatus3 = await sophia.get_status(badTicket.ticketId, "tenant_1");
        expect(badStatus3.deliveryOutcome).toBe("DEAD_LETTER");

        const deadReports = await sophia.list_durable_reports({
          owner: "tenant_1",
          deliveryStatus: "DEAD_LETTER",
        });
        expect(deadReports).toHaveLength(1);
        expect(deadReports[0]?.ticketId).toBe(badTicket.ticketId);
        expect(deadReports[0]?.attempts).toBe(3);

        // Attempt 4: nothing left to dispatch
        const run4 = await sophia.dispatch_pending_reports({ owner: "tenant_1" });
        expect(run4).toEqual({
          processed: 0,
          sent: 0,
          failedRetryable: 0,
          deadLettered: 0,
        });
      } finally {
        await cleanup();
      }
    });
  });
}
