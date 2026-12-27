import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.tdlib-live.jsonc" },
      miniflare: {
        bindings: { TDLIB_INGEST_SECRET: "synthetic-live-runtime-test-credential" },
        workers: [
          {
            name: "wos-rewards-service-staging",
            compatibilityDate: "2026-08-28",
            modules: true,
            script: `import { WorkerEntrypoint } from "cloudflare:workers";
              export class TelegramStaging extends WorkerEntrypoint {
                async acceptTelegram(event, after) {
                  return Object.keys(event).length === 4 && event.chat_id === "-1002321668147"
                    && Date.parse(event.published_at) > Date.parse(after) ? "accepted" : "rejected";
                }
              }`,
          },
        ],
      },
    }),
  ],
  test: { include: ["test/tdlib-live.test.ts"], testTimeout: 30_000 },
});
