import { env } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ConfigurationError, loadConfig } from "../src/config";
import worker from "../src/index";
import { seedCodes, seedPlayer, uniqueId } from "./support/fixtures";

const channel = "-1001234567890";
const testBearer = "synthetic-local-tdlib-test-credential";
const bindings = {
  ...env,
  TDLIB_SOURCE_ENABLED: "true",
  TDLIB_CHANNEL_ID: channel,
  TDLIB_INGEST_SECRET: testBearer,
};

function event() {
  return {
    chat_id: channel,
    message_id: ((BigInt(uniqueId()) % BigInt(Number.MAX_SAFE_INTEGER)) + 1n).toString(),
    code: `TDLIB_${uniqueId()}`,
    published_at: new Date().toISOString(),
  };
}
function post(body: unknown, secret = testBearer, runtime: Env = bindings) {
  return worker.fetch(
    new Request("https://synthetic.invalid/tdlib-code", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify(body),
    }),
    runtime,
    createExecutionContext(),
  );
}
async function countOperations(code: string) {
  return env.STAGING_DB.prepare(
    "SELECT COUNT(*) AS n FROM operations WHERE trigger_ref=?1 AND trigger_kind='discovered_code'",
  )
    .bind(code)
    .first<number>("n");
}

describe("TDLib staging push intake", () => {
  it("disables the route by default and requires independent authentication", async () => {
    const data = event();
    expect((await post(data, testBearer, env)).status).toBe(404);
    expect((await post(data, env.INGESTION_SHARED_SECRET)).status).toBe(401);
    expect((await post({ ...data, chat_id: "-1009876543210" })).status).toBe(403);
    expect(await countOperations(data.code)).toBe(0);
  });

  it.each([
    { ENVIRONMENT: "production" },
    { PROVIDER_MODE: "live" },
    { DISCORD_DELIVERY_ENABLED: true },
    { TDLIB_CHANNEL_ID: "-01" },
    { TDLIB_SOURCE_ENABLED: "on" },
    { TDLIB_INGEST_SECRET: "short" },
    { INGESTION_SHARED_SECRET: testBearer },
    { DISCORD_BOT_TOKEN: testBearer },
    { TELEGRAM_SOURCE_ENABLED: true },
    { RSS_SOURCE_ENABLED: true },
    { COMMUNITY_JSON_SOURCE_ENABLED: true },
  ])("rejects incompatible activation settings (%o)", (overrides) => {
    expect(() => loadConfig({ ...bindings, ...overrides })).toThrow(ConfigurationError);
  });

  it("accepts only the minimal fresh event and bounded IDs", async () => {
    const data = event();
    for (const invalid of [
      { ...data, message_id: 123 },
      { ...data, message_id: "9007199254740992" },
      { ...data, message_id: "9223372036854775808" },
      { ...data, chat_id: channel.slice(1) },
      { ...data, code: "A B" },
      { ...data, published_at: new Date(Date.now() - 49 * 3600_000).toISOString() },
      { ...data, published_at: new Date(Date.now() + 65_000).toISOString() },
      { ...data, text: "irrelevant" },
      { ...data, extra: "x".repeat(1200) },
    ])
      expect((await post(invalid)).status).toBe(400);
    expect(await countOperations(data.code)).toBe(0);
    expect((await post({ ...data, message_id: String(Number.MAX_SAFE_INTEGER) })).status).toBe(202);
  });

  it("keeps D1 receipt IDs canonical and within TDLib's int53 range", async () => {
    const data = event();
    const insert = env.STAGING_DB.prepare(`INSERT INTO tdlib_code_events
      (event_id,chat_id,message_id,code,published_at,accepted_at,acceptance_id,status)
      VALUES ('tdlib:' || ?1 || ':' || ?2,?1,?2,?3,?4,?4,'fixture','pending')`);
    for (const [chatId, messageId] of [
      [channel, "9007199254740992"],
      [channel, "01"],
      ["-9007199254740992", "1"],
    ] as const) {
      await expect(
        insert.bind(chatId, messageId, data.code, data.published_at).run(),
      ).rejects.toThrow(/CHECK constraint/);
    }
  });

  it("freezes the player snapshot once across retries, post edits and repeated codes", async () => {
    const data = event();
    const player = uniqueId();
    await seedPlayer(env.STAGING_DB, player);
    const responses = await Promise.all([post(data), post(data)]);
    expect(responses.map((r) => r.status)).toEqual([202, 202]);
    expect(
      await Promise.all(responses.map(async (r) => (await r.json<{ status: string }>()).status)),
    ).toEqual(expect.arrayContaining(["accepted", "duplicate"]));
    const edit = { ...data, code: `EDIT_${uniqueId()}` };
    expect(await (await post(edit)).json()).toEqual({ status: "duplicate" });
    expect(await (await post({ ...event(), code: data.code })).json()).toEqual({
      status: "duplicate",
    });
    expect(await countOperations(data.code)).toBe(1);
    expect(await countOperations(edit.code)).toBe(0);
    const record = await env.STAGING_DB.prepare(
      "SELECT code,status,operation_id FROM tdlib_code_events WHERE chat_id=?1 AND message_id=?2",
    )
      .bind(data.chat_id, data.message_id)
      .first<{ code: string; status: string; operation_id: string }>();
    expect(record).toMatchObject({ code: data.code, status: "accepted" });
    expect(
      await env.STAGING_DB.prepare(
        "SELECT player_id FROM operation_players_snapshot WHERE operation_id=?1 AND player_id=?2",
      )
        .bind(record!.operation_id, player)
        .first("player_id"),
    ).toBe(player);
  });

  it("records a previously known code without creating a distribution or accepting an edit", async () => {
    const data = event();
    await seedCodes(env.STAGING_DB, [data.code]);
    expect(await (await post(data)).json()).toEqual({ status: "duplicate" });
    expect(await (await post({ ...data, code: event().code })).json()).toEqual({
      status: "duplicate",
    });
    expect(await countOperations(data.code)).toBe(0);
  });

  it("rolls the new receipt back on batch failure and accepts a retry", async () => {
    const data = event();
    const db = env.STAGING_DB;
    await db.exec(
      `CREATE TRIGGER fail_tdlib_batch BEFORE INSERT ON operations WHEN NEW.trigger_ref='${data.code}' BEGIN SELECT RAISE(ABORT,'test_abort'); END;`,
    );
    try {
      expect((await post(data)).status).toBe(503);
      expect(
        await db.prepare("SELECT 1 FROM tdlib_code_events WHERE code=?1").bind(data.code).first(),
      ).toBeNull();
      expect(
        await db.prepare("SELECT 1 FROM gift_codes WHERE code=?1").bind(data.code).first(),
      ).toBeNull();
    } finally {
      await db.exec("DROP TRIGGER fail_tdlib_batch");
    }
    expect(await (await post(data)).json()).toEqual({ status: "accepted" });
  });
});
