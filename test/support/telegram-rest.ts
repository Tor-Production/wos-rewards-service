import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, vi } from "vitest";
import { telegramChannel } from "../../src/discovery/telegram-bridge";
import { createRestSigner } from "../../src/telegram-rest/provider";
import { createTelegramRestService } from "../../src/telegram-rest/service";
import { FIXTURE_NOW, RecordingQueue, seedPlayer, testConfig } from "./fixtures";

const registry = env.STAGING_DB;
const ledger = env.PHASE4_DB;
const start = FIXTURE_NOW.getTime();
const after = FIXTURE_NOW.toISOString().replace(".000Z", "Z");
const post = {
  chat_id: telegramChannel,
  message_id: "501",
  code: "MiXeD_21",
  published_at: new Date(start + 1000).toISOString(),
};
const first = "123456789",
  second = "987654321";
const success = { code: 0, msg: "SUCCESS", err_code: 20000, data: [] };
const received = { code: 1, msg: "RECEIVED", err_code: 40008 };
const delivery = (body: unknown) => ({ body, ack: vi.fn(), retry: vi.fn() });
const diagnostics = async () =>
  (await ledger.prepare("SELECT * FROM rest_attempt_diagnostics ORDER BY reserved_ms").all())
    .results;

async function grant(id: string, state: string, name: string) {
  await seedPlayer(registry, id, state, name);
  await ledger
    .prepare("INSERT INTO rest_grants(player_id,state) VALUES(?1,?2)")
    .bind(id, state)
    .run();
}
async function resetRestFixture() {
  // reset() clears active Miniflare instances. Reopen both local databases
  // first, including the registry that can go idle during a stalled response.
  await Promise.all([registry.prepare("SELECT 1").first(), ledger.prepare("SELECT 1").first()]);
  await reset();
  await applyD1Migrations(registry, env.TEST_MIGRATIONS);
  await applyD1Migrations(ledger, [...env.TEST_MIGRATIONS, ...env.TEST_REST_MIGRATIONS]);
  await grant(first, "123", "One @everyone");
  await grant(second, "234", "Two");
  await seedPlayer(registry, "111", "345", "Unapproved");
}

async function setup(limit = 4, providerTimeoutSeconds?: number) {
  let t = start + 2000;
  const now = () => new Date(t);
  await ledger
    .prepare("INSERT INTO rest_window(singleton,starts_at,ends_ms,max_requests) VALUES(1,?1,?2,?3)")
    .bind(after, start + 3600000, limit)
    .run();
  const distribution = new RecordingQueue();
  const messages: { content: string; allowed_mentions: unknown; nonce: string }[] = [];
  const discord = vi.fn(async (request: Request) => {
    messages.push(await request.json());
    return Response.json({ id: "123456789" });
  });
  const send = vi.fn(async (_: Request) => Response.json(success));
  // Exercise the actual provider after D1 admission, without network access.
  const client = { sign: vi.fn(createRestSigner("synthetic-test-only")), send };
  const config = testConfig({
    discordDeliveryEnabled: true,
    ...(providerTimeoutSeconds && { providerTimeoutSeconds }),
  });
  const input = { config, registry, ledger, after, distribution, now, client, discord };
  const service = await createTelegramRestService(input);
  async function ready() {
    expect(await service.acceptTelegram(post, after)).toBe("accepted");
    await service.scheduled();
    expect(distribution.bodies).toHaveLength(1);
    return distribution.bodies[0]!;
  }
  return {
    input,
    service,
    send,
    discord,
    distribution,
    messages,
    ready,
    advance: (ms = 60000) => {
      t += ms;
    },
  };
}

export {
  after,
  delivery,
  diagnostics,
  first,
  grant,
  ledger,
  post,
  received,
  registry,
  resetRestFixture,
  second,
  setup,
  start,
  success,
};
