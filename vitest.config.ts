import { defineConfig } from "vitest/config";
// Unit tests only. Integration tests: vitest.integration.config.ts (needs a running Worker).
export default defineConfig({ test: { include: ["test/*.test.ts"], environment: "node" } });
