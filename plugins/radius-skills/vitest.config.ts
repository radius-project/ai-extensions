import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.mjs", "test/**/*.test.ts"],
    exclude: ["test/artifact/**"],
    environment: "node",
    testTimeout: 15_000
  }
});
