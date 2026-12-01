import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.tdlib-pilot.jsonc" },
      miniflare: {
        bindings: {
          PILOT_START_UNIX: String(Math.floor(Date.now() / 1000) - 90),
          TDLIB_INGEST_SECRET: "synthetic-isolated-runtime-test-credential",
        },
      },
    }),
  ],
  test: { include: ["test/tdlib-pilot-isolated.test.ts"], testTimeout: 30_000 },
});
