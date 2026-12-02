import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.tdlib-live.jsonc" },
      miniflare: { bindings: { TDLIB_INGEST_SECRET: "synthetic-live-runtime-test-credential" } },
    }),
  ],
  test: { include: ["test/tdlib-live.test.ts"], testTimeout: 30_000 },
});
