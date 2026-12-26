import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    setupFiles: ["./tests/llm-fixture.ts", "./tests/runner-fixture.ts"],
    include: ["scripts/*.test.{mjs,ts}", "server/**/*.test.ts", "src/**/*.test.ts", "src/**/*.test.tsx", "tests/acceptance/**/*.test.ts"],
  },
});
