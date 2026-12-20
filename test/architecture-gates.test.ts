import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { COMPACT_META_TOOLS, previewOpenApiImport } from "@mekong/core";
import { describe, expect, it } from "vitest";

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (entry === "dist" || entry === "node_modules") continue;
      out.push(...walkTsFiles(full));
    } else if (entry.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

describe("Self-Defending Architecture Gates (v7)", () => {
  it("enforces hard tracked file ceiling <= 95 files", () => {
    const raw = execFileSync("git", ["ls-files"], { encoding: "utf8" });
    const files = raw
      .split("\n")
      .map((f) => f.trim())
      .filter(Boolean);
    expect(files.length).toBeLessThanOrEqual(95);
  });

  it("forbids vendor LLM SDKs and node:fs inside packages/core/src/", () => {
    const coreFiles = walkTsFiles(resolve("packages/core/src"));
    expect(coreFiles.length).toBeGreaterThan(0);

    const forbidden = [
      /from\s+["']@anthropic-ai\//,
      /from\s+["']anthropic["']/,
      /from\s+["']openai["']/,
      /from\s+["']node:fs["']/,
      /from\s+["']fs["']/,
    ];

    for (const file of coreFiles) {
      const content = readFileSync(file, "utf8");
      for (const pattern of forbidden) {
        expect(pattern.test(content), `Forbidden import ${pattern} found in ${file}`).toBe(false);
      }
    }
  });

  it("forbids fallback secret literals and explicit : any across packages/", () => {
    const allPkgFiles = walkTsFiles(resolve("packages"));
    const forbiddenLiterals = [
      "fallback-secret",
      "local-approval-hmac-key",
      "_LOCAL_FALLBACK_HMAC_KEY",
    ];
    for (const file of allPkgFiles) {
      const content = readFileSync(file, "utf8");
      for (const literal of forbiddenLiterals) {
        expect(content.includes(literal), `Forbidden secret literal "${literal}" in ${file}`).toBe(
          false,
        );
      }
      expect(/:\s*any\b/.test(content), `Forbidden ": any" type in ${file}`).toBe(false);
    }
  });

  it("keeps compact MCP tools/list strictly < 2,000 estimated tokens", () => {
    const json = JSON.stringify({ tools: COMPACT_META_TOOLS });
    const estimatedTokens = json.length / 4;
    expect(estimatedTokens).toBeLessThan(2000);
  });

  it("keeps MIT LICENSE, Apache-2.0 third_party notices, and 3 valid OpenAPI packs intact", async () => {
    expect(existsSync(resolve("LICENSE"))).toBe(true);
    expect(existsSync(resolve("third_party/agentkit-mcp/LICENSE-APACHE-2.0"))).toBe(true);
    expect(existsSync(resolve("third_party/agentkit-mcp/NOTICE"))).toBe(true);

    const packs = [
      "packs/vietqr.openapi.yaml",
      "packs/zalo-oa.openapi.yaml",
      "packs/sophia-factory.openapi.yaml",
    ];
    for (const p of packs) {
      const preview = await previewOpenApiImport(readFileSync(resolve(p), "utf8"));
      expect(preview.operations.length).toBeGreaterThanOrEqual(2);
      expect(preview.digest).toHaveLength(64);
    }
  });
});
