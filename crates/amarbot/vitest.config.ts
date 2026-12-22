import { defineConfig } from "vitest/config";

// The conversation layer's tests; the engine tests in tests/ use `bun test`.
export default defineConfig({
  test: { include: ["src/**/*.test.ts"] },
});
