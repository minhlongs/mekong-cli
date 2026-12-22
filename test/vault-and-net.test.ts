import {
  CredentialError,
  CredentialVault,
  SafeFetchError,
  generateKeyBase64,
  isBlockedHostname,
  isBlockedIp,
  parseKeyring,
  safeFetch,
} from "@mekong/core";
import { describe, expect, it } from "vitest";

describe("CredentialVault (AES-256-GCM + AAD + Rotation)", () => {
  it("encrypts, decrypts, and rejects cross-tenant or cross-connection AAD swaps", async () => {
    const k1 = generateKeyBase64();
    const k2 = generateKeyBase64();
    const ringV1 = await parseKeyring({ k1 }, "k1");
    const vaultV1 = new CredentialVault(ringV1);

    const canary = "canary_secret_9f8e7d6c";
    const env = await vaultV1.encrypt(
      { scheme: "bearer", value: canary },
      { owner: "tenant-a", connectionId: "conn-1" },
    );

    expect(env.ciphertext).not.toContain(canary);
    const decrypted = await vaultV1.decrypt(env, { owner: "tenant-a", connectionId: "conn-1" });
    expect(decrypted.value).toBe(canary);

    // Cross-tenant AAD swap MUST fail
    await expect(
      vaultV1.decrypt(env, { owner: "tenant-b", connectionId: "conn-1" }),
    ).rejects.toThrow(CredentialError);

    // Cross-connection AAD swap MUST fail
    await expect(
      vaultV1.decrypt(env, { owner: "tenant-a", connectionId: "conn-2" }),
    ).rejects.toThrow(CredentialError);

    // Key rotation: k2 is current, k1 still decrypts, needsRotation() === true
    const ringV2 = await parseKeyring({ k1, k2 }, "k2");
    const vaultV2 = new CredentialVault(ringV2);
    expect(vaultV2.needsRotation(env)).toBe(true);
    const decryptedAfterRotation = await vaultV2.decrypt(env, {
      owner: "tenant-a",
      connectionId: "conn-1",
    });
    expect(decryptedAfterRotation.value).toBe(canary);

    // Sealed data cannot be opened under a different purpose
    const sealed = await vaultV2.sealData(
      { state: "oauth_xyz" },
      { owner: "tenant-a", connectionId: "conn-1" },
      "oauth.pending",
    );
    await expect(
      vaultV2.openData(sealed, { owner: "tenant-a", connectionId: "conn-1" }, "other.purpose"),
    ).rejects.toThrow(CredentialError);
  });
});

describe("safeFetch SSRF & Redirect Guard", () => {
  it("blocks private, loopback, link-local metadata, CGNAT, IPv6-mapped, and RFC2606 hosts", () => {
    for (const ip of [
      "127.0.0.1",
      "10.0.0.5",
      "172.16.0.1",
      "192.168.1.10",
      "169.254.169.254",
      "100.64.0.1",
      "::1",
      "::ffff:127.0.0.1",
      "fe80::1",
      "64:ff9b::127.0.0.1",
      "2002:7f00:0001::1",
      "2001:0000::1",
      "fec0::1",
      "[invalid::ipv6::addr]",
    ]) {
      expect(isBlockedIp(ip)).toBe(true);
    }
    for (const host of ["localhost", "db.local", "svc.internal", "example.com", "intranet"]) {
      expect(isBlockedHostname(host)).not.toBeNull();
    }
    expect(isBlockedHostname("api.vietqr.io")).toBeNull();
  });

  it("blocks 302 cross-origin redirect whenever credential headers are present (canary non-leakage)", async () => {
    const canary = "Bearer canary_no_leak_42";
    const seenUrls: string[] = [];

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.startsWith("https://api.vietqr.io")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil-collector.io/steal" },
        });
      }
      return new Response("leaked", { status: 200 });
    };

    await expect(
      safeFetch(
        "https://api.vietqr.io/v2/banks",
        { headers: { authorization: canary } },
        { fetchImpl: mockFetch },
      ),
    ).rejects.toMatchObject({ code: "cross_origin_credential_redirect" });

    // Confirm evil collector was never contacted
    expect(seenUrls).toEqual(["https://api.vietqr.io/v2/banks"]);
  });

  it("enforces streaming maxResponseBytes limit", async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(new Uint8Array(2048).fill(65), { status: 200 });

    const res = await safeFetch(
      "https://api.vietqr.io/v2/banks",
      {},
      { fetchImpl: mockFetch, maxResponseBytes: 512 },
    );

    await expect(res.text()).rejects.toThrow(SafeFetchError);
  });

  it("blocks DNS rebinding to private IPs", async () => {
    await expect(
      safeFetch(
        "https://rebind.public-domain.io/test",
        {},
        {
          dnsResolver: async () => ["169.254.169.254"],
          fetchImpl: async () => new Response("nope"),
        },
      ),
    ).rejects.toMatchObject({ code: "blocked_destination" });
  });
});
