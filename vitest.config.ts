import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@mekong/core": resolve(__dirname, "packages/core/src/index.ts"),
      "@mekong/cloud-worker": resolve(__dirname, "packages/cloud-worker/src/index.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    testTimeout: 15000,
  },
});
