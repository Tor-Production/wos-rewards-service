import { env } from "cloudflare:workers";
import { beforeEach, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config";
import { TELEGRAM_SOURCE } from "../src/discovery/telegram";
import { runTelegramSource } from "../src/discovery/telegram-runtime";
import { deterministicUuid } from "../src/ingest/identity";
import { countD1, seedOperation } from "./support/fixtures";

const db = env.STAGING_DB;
const receivedAt = "2026-11-29T15:00:00.000Z";
const now = new Date(receivedAt);
const config = loadConfig({ ...env, TELEGRAM_SOURCE_ENABLED: true });

beforeEach(async () => {
  await db.batch(
    [
      "operation_players_snapshot",
      "telegram_post_observations",
      "telegram_source_state",
      "operations",
      "gift_codes",
      "players",
    ].map((table) => db.prepare(`DELETE FROM ${table}`)),
  );
});

async function pending(code: string) {
  await db
    .prepare(
      `INSERT INTO telegram_source_state
     (source_id,next_fetch_at,initialized,baseline_at,high_water_post_id,snapshot_token,snapshot_at,pending_snapshot_json)
     VALUES(?1,?2,1,'2026-11-29T10:00:00.000Z',100,'frozen-snapshot',?2,?3)`,
    )
    .bind(
      TELEGRAM_SOURCE,
      receivedAt,
      JSON.stringify([{ postId: 101, code, sourcePublishedAt: "2026-11-29T14:00:00.000Z" }]),
    )
    .run();
}

function tick(database: D1Database) {
  return runTelegramSource(
    database,
    config,
    now,
    vi.fn(() => {
      throw new Error("unexpected network");
    }),
    () => now,
  );
}
function progress() {
  return db.prepare("SELECT high_water_post_id, snapshot_token FROM telegram_source_state").first();
}

it("rolls the entire post back above the player cap and retries the same snapshot at 2,000", async () => {
  await pending("SyntheticCap");
  await db
    .prepare(
      `INSERT INTO players(player_id,state,created_at,updated_at)
     SELECT CAST(value AS TEXT),'7',?1,?1 FROM json_each(?2)`,
    )
    .bind(receivedAt, JSON.stringify(Array.from({ length: 2001 }, (_, i) => i + 1)))
    .run();
  const failed = countD1(db);
  await expect(tick(failed.db)).rejects.toThrow(/ck_operations_expected_count_nonneg/);
  expect(failed.stats.statements).toBeLessThanOrEqual(12);
  expect(await progress()).toEqual({ high_water_post_id: 100, snapshot_token: "frozen-snapshot" });
  for (const table of [
    "telegram_post_observations",
    "gift_codes",
    "operations",
    "operation_players_snapshot",
  ])
    expect(await db.prepare(`SELECT COUNT(*) n FROM ${table}`).first("n")).toBe(0);

  await db.prepare("DELETE FROM players WHERE player_id='2001'").run();
  const retried = countD1(db);
  await tick(retried.db);
  expect(retried.stats.statements).toBeLessThanOrEqual(12);
  expect(await db.prepare("SELECT expected_count FROM operations").first("expected_count")).toBe(
    2000,
  );
  expect(await db.prepare("SELECT COUNT(*) n FROM operation_players_snapshot").first("n")).toBe(
    2000,
  );
  expect(await progress()).toEqual({ high_water_post_id: 101, snapshot_token: "frozen-snapshot" });
});

it("rolls back JSON reactivation when a later statement fails, then restores it without redistributing", async () => {
  const code = "SyntheticWithdrawn";
  await pending(code);
  const operationId = await deterministicUuid(`distribution:${code}`);
  await seedOperation(db, operationId, { type: "code_distribution_run", triggerRef: code });
  await db
    .prepare(
      "INSERT INTO gift_codes(code,status,discovered_at,source,first_seen_event_id) VALUES (?1,'disabled',?2,'community-json-wosc-staging','json-first')",
    )
    .bind(code, receivedAt)
    .run();
  await db
    .prepare(
      `CREATE TRIGGER fail_telegram_cursor BEFORE UPDATE OF high_water_post_id ON telegram_source_state
     BEGIN SELECT RAISE(ABORT,'synthetic_cursor_failure'); END`,
    )
    .run();
  try {
    await expect(tick(db)).rejects.toThrow(/synthetic_cursor_failure/);
    expect(await progress()).toEqual({
      high_water_post_id: 100,
      snapshot_token: "frozen-snapshot",
    });
    expect(
      await db.prepare("SELECT status FROM gift_codes WHERE code=?").bind(code).first("status"),
    ).toBe("disabled");
    expect(await db.prepare("SELECT COUNT(*) n FROM telegram_post_observations").first("n")).toBe(
      0,
    );
  } finally {
    await db.prepare("DROP TRIGGER fail_telegram_cursor").run();
  }
  await tick(db);
  expect(await db.prepare("SELECT post_id,code FROM telegram_post_observations").first()).toEqual({
    post_id: 101,
    code,
  });
  expect(
    await db.prepare("SELECT status,source,first_seen_event_id FROM gift_codes").first(),
  ).toEqual({
    status: "active",
    source: "community-json-wosc-staging",
    first_seen_event_id: "json-first",
  });
  expect((await db.prepare("SELECT operation_id FROM operations").all()).results).toEqual([
    { operation_id: operationId },
  ]);
});
