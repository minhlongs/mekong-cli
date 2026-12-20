import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: [
      {
        find: "@mekong/core/node-sqlite",
        replacement: resolve(__dirname, "packages/core/src/db/node-sqlite-adapter.ts"),
      },
      {
        find: "@mekong/core",
        replacement: resolve(__dirname, "packages/core/src/index.ts"),
      },
      {
        find: "@mekong/cloud-worker",
        replacement: resolve(__dirname, "packages/cloud-worker/src/index.ts"),
      },
    ],
  },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    testTimeout: 15000,
  },
});
