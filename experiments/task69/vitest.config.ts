import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { environment: "node", include: ["experiments/task69/*.test.ts"] },
});
