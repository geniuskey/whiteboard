import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: [process.env.INTEGRATION_FILES ?? "test/integration/**/*.test.ts"],
    environment: "node",
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
