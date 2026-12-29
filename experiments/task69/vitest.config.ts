import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { environment: "node", include: ["experiments/task{69,72}/*.test.ts"] },
});
