import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/artifact/**/*.test.mjs"],
    environment: "node",
    testTimeout: 30_000
  }
});
