import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config";
import { runCommunityJsonSource } from "../src/discovery/community-json-runtime";
import { runTelegramSource } from "../src/discovery/telegram-runtime";
import { queueWork, scheduledWork } from "../src/runtime/handlers";
import { RecordingQueue, seedPlayer } from "./support/fixtures";
import { telegramFeed, type SyntheticTelegramPost } from "./support/telegram";

const db = env.STAGING_DB;
const start = Date.parse("2026-11-29T10:00:00Z");
const at = (minute: number) => new Date(start + minute * 60_000);
const runtime = { ...env, TELEGRAM_SOURCE_ENABLED: true, DISCORD_DELIVERY_ENABLED: false };
const config = () => loadConfig(runtime);
type Posts = readonly SyntheticTelegramPost[];

function post(postId: number, code: string, publishedMinute: number) {
  return { postId, code, pubDate: at(publishedMinute).toUTCString() };
}
function response(posts: Posts) {
  return new Response(telegramFeed(posts), { headers: { "Content-Type": "application/xml" } });
}
function tick(minute: number, fetcher: typeof fetch) {
  return runTelegramSource(db, config(), at(minute), fetcher, () => at(minute));
}
async function snapshot(minute: number, posts: Posts) {
  const fetcher = vi.fn(async () => response(posts));
  // Allow a fetch, one scheduled reconciliation per post, and finalization.
  for (let i = 0; i <= posts.length + 1; i++) await tick(minute + i, fetcher);
  expect(fetcher).toHaveBeenCalledOnce();
}
function state() {
  return db.prepare("SELECT * FROM telegram_source_state").first<Record<string, unknown>>();
}
function operations() {
  return db.prepare("SELECT type,trigger_ref FROM operations ORDER BY trigger_ref").all();
}
function gift(code: string) {
  return db.prepare("SELECT status,source FROM gift_codes WHERE code=?").bind(code).first();
}
async function jsonSnapshot(minute: number, entries: { code: string; status: string }[]) {
  const json = {
    maintainedBy: "synthetic fixture",
    source: "synthetic fixture",
    updatedAt: at(minute).toISOString(),
    codes: entries.map((entry) => ({ ...entry, firstSeenAt: at(-60).toISOString() })),
  };
  const cfg = loadConfig({ ...env, COMMUNITY_JSON_SOURCE_ENABLED: true });
  for (let i = 0; i <= entries.length + 1; i++) {
    const now = at(minute + i);
    await runCommunityJsonSource(
      db,
      cfg,
      now,
      async () => Response.json(json),
      () => now,
    );
  }
}

beforeEach(async () => {
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  await db.batch(
    [
      "terminal_receipts",
      "terminal_observations",
      "operation_late_results",
      "summary_item_snapshot",
      "summary_chunk_layout",
      "discord_output_deliveries",
      "outbox_jobs",
      "operation_items",
      "operation_players_snapshot",
      "telegram_post_observations",
      "telegram_source_state",
      "community_json_code_observations",
      "community_json_source_state",
      "redemptions",
      "operations",
      "gift_codes",
      "players",
      "scheduler_progress",
      "dispatch_control",
    ].map((table) => db.prepare(`DELETE FROM ${table}`)),
  );
});
afterEach(() => vi.restoreAllMocks());

describe("Telegram feed polling and durable distribution", () => {
  it("does no database or network work by default", async () => {
    const unusedDb = { prepare: vi.fn() };
    const fetcher = vi.fn(async () => response([]));
    await runTelegramSource(unusedDb as unknown as D1Database, loadConfig(env), at(0), fetcher);
    expect(unusedDb.prepare).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("reserves one GET across concurrent ticks and honors a longer Retry-After across re-enable", async () => {
    const limited = vi.fn(
      async () => new Response(null, { status: 429, headers: { "Retry-After": "28800" } }),
    );
    await Promise.all([tick(0, limited), tick(0, limited)]);
    expect(limited).toHaveBeenCalledOnce();
    expect(await state()).toMatchObject({ initialized: 0, next_fetch_at: at(480).toISOString() });
    const next = vi.fn(async () => response([post(101, "TESTRETRY", -60)]));
    await runTelegramSource(db, loadConfig(env), at(240), next, () => at(240));
    await tick(479, next);
    expect(next).not.toHaveBeenCalled();
    await tick(480, next);
    expect(next).toHaveBeenCalledOnce();
  });

  it("does not initialize from a wrong channel, and stops on an explicit denial", async () => {
    const untrusted = telegramFeed([post(100, "TESTWRONG", -10)]).replaceAll(
      "wosrewards",
      "unknownchannel",
    );
    await tick(
      0,
      async () => new Response(untrusted, { headers: { "Content-Type": "application/xml" } }),
    );
    expect(await state()).toMatchObject({ initialized: 0, pending_snapshot_json: null });
    expect(await gift("TESTWRONG")).toBeNull();
    await tick(240, async () => new Response(null, { status: 403 }));
    expect(await state()).toMatchObject({ stopped: 1 });
    const next = vi.fn(async () => response([]));
    await tick(480, next);
    expect(next).not.toHaveBeenCalled();
    expect((await operations()).results).toEqual([]);
  });

  it("stops when a retry restriction cannot be interpreted", async () => {
    await tick(
      0,
      async () =>
        new Response(null, {
          status: 429,
          headers: { "Retry-After": "unknown interval" },
        }),
    );
    expect(await state()).toMatchObject({ initialized: 0, stopped: 1 });
    const fetcher = vi.fn(async () => response([]));
    await tick(1440, fetcher);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("distributes a snapshot only once when two workers reconcile the same post", async () => {
    await snapshot(0, [post(150, "TESTOLD", -15)]);
    const updates = [post(151, "TESTCONCURRENT", 239)];
    const fetcher = vi.fn(async () => response(updates));
    await tick(240, fetcher);
    await Promise.all([tick(241, fetcher), tick(241, fetcher)]);
    await tick(242, fetcher);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(await state()).toMatchObject({ high_water_post_id: 151, pending_snapshot_json: null });
    expect((await operations()).results).toEqual([
      { type: "code_distribution_run", trigger_ref: "TESTCONCURRENT" },
    ]);
  });

  it("processes valid neighbors immediately and keeps the next valid ID reachable", async () => {
    await snapshot(0, [post(120, "TESTEARLY", -15)]);
    await snapshot(240, [
      post(2_147_483_648, "TESTIMPOSSIBLE", 230),
      { ...post(800, "TESTBADDATE", 230), pubDate: "unknown" },
      post(121, "TESTINWINDOW", 235),
      post(999, "TESTFUTURE", 241),
    ]);
    expect(await state()).toMatchObject({ high_water_post_id: 121, pending_snapshot_json: null });
    expect((await operations()).results).toEqual([
      { type: "code_distribution_run", trigger_ref: "TESTINWINDOW" },
    ]);
    await snapshot(480, [post(122, "TESTNEXT", 478)]);
    expect(await state()).toMatchObject({ high_water_post_id: 122 });
    expect((await operations()).results).toEqual([
      { type: "code_distribution_run", trigger_ref: "TESTINWINDOW" },
      { type: "code_distribution_run", trigger_ref: "TESTNEXT" },
    ]);
    expect(
      (await db.prepare("SELECT post_id FROM telegram_post_observations ORDER BY post_id").all())
        .results,
    ).toEqual([{ post_id: 120 }, { post_id: 121 }, { post_id: 122 }]);
  });

  it("waits for a trustworthy baseline when every entry is invalid or future-dated", async () => {
    await snapshot(0, [
      post(900, "TESTFUTURE", 10),
      { ...post(901, "TESTBADDATE", -5), pubDate: "unknown" },
    ]);
    expect(await state()).toMatchObject({
      initialized: 0,
      high_water_post_id: 0,
      baseline_at: null,
    });
    await snapshot(240, [post(123, "TESTHISTORICAL", 235)]);
    expect(await state()).toMatchObject({ initialized: 1, high_water_post_id: 123 });
    expect((await operations()).results).toEqual([]);
  });

  it("enforces Telegram ID bounds in D1 and reserves zero for an empty cursor", async () => {
    await snapshot(0, []);
    expect(await state()).toMatchObject({ initialized: 1, high_water_post_id: 0 });
    const cursor = db.prepare("UPDATE telegram_source_state SET high_water_post_id=?1");
    const observation = db.prepare(
      `INSERT INTO telegram_post_observations(source_id,post_id,source_published_at,first_observed_at,baseline)
       SELECT source_id,?1,next_fetch_at,next_fetch_at,1 FROM telegram_source_state`,
    );
    for (const invalid of [-1, 1.5, 2_147_483_648]) {
      await expect(cursor.bind(invalid).run()).rejects.toThrow(/CHECK constraint/i);
      await expect(observation.bind(invalid).run()).rejects.toThrow(/CHECK constraint/i);
    }
    await expect(observation.bind(0).run()).rejects.toThrow(/CHECK constraint/i);
    expect((await observation.bind(2_147_483_647).run()).meta.changes).toBe(1);
    expect((await cursor.bind(2_147_483_647).run()).meta.changes).toBe(1);
  });

  it("preserves first-seen post content across baseline edits, malformed edits, old IDs and backfill", async () => {
    await snapshot(0, [post(100, "TESTBASELINE", -60)]);
    expect(await state()).toMatchObject({ initialized: 1, high_water_post_id: 100 });
    expect(await gift("TESTBASELINE")).toBeNull();
    await snapshot(240, [
      post(99, "TESTOLDID", 235),
      post(100, "TESTEDIT", 236),
      post(101, "TESTBACKFILL", -15),
      { ...post(102, "TESTINVALID", 237), description: "<p>unrelated update</p>" },
      post(103, "TESTATBASELINE", 0),
    ]);
    await snapshot(480, [post(102, "TESTEDITVALID", 475), post(104, "TESTCURRENT", 477)]);
    expect((await operations()).results).toEqual([
      { type: "code_distribution_run", trigger_ref: "TESTCURRENT" },
    ]);
    expect(
      await db
        .prepare("SELECT code FROM telegram_post_observations WHERE post_id=100")
        .first("code"),
    ).toBe("TESTBASELINE");
    expect(await state()).toMatchObject({ high_water_post_id: 104 });
  });

  it("runs a new code through the scheduled lane, queue and mock provider exactly once", async () => {
    const playerId = "42520";
    await seedPlayer(db, playerId);
    const jobs = new RecordingQueue();
    const bindings = {
      ...runtime,
      CODE_FANOUT_JOBS_QUEUE: jobs,
      REGISTRATION_JOBS_QUEUE: jobs,
    } as unknown as Env;
    const historic = post(200, "TESTSTART", -6);
    const code = "TESTGIFT52";
    let updates: Posts = [historic];
    const telegramFetcher = vi.fn(async () => response(updates));
    const scheduled = (minute: number) =>
      scheduledWork(bindings, { now: () => at(minute), telegramFetcher });
    for (const minute of [0, 1, 2]) await scheduled(minute);
    expect(jobs.bodies).toHaveLength(0);
    updates = [post(202, code, 238), post(201, code, 235), historic];
    for (const minute of [240, 241, 242, 243, 244]) await scheduled(minute);
    expect(jobs.bodies).toHaveLength(1);
    const delivery = { body: jobs.bodies[0]!, ack: vi.fn(), retry: vi.fn() };
    await queueWork(
      { queue: "wos-rewards-code-fanout-jobs-staging", messages: [delivery] },
      bindings,
      {
        now: () => at(244),
      },
    );
    expect(delivery.ack).toHaveBeenCalledOnce();
    for (const minute of [480, 481, 482]) await scheduled(minute);
    expect(telegramFetcher).toHaveBeenCalledTimes(3);
    expect(jobs.bodies).toHaveLength(1);
    expect((await operations()).results).toEqual([
      { type: "code_distribution_run", trigger_ref: code },
    ]);
    expect(
      (await db.prepare("SELECT player_id,code,status,provider_invocations FROM redemptions").all())
        .results,
    ).toEqual([{ player_id: playerId, code, status: "success", provider_invocations: 1 }]);
  });

  it("uses only post-baseline Telegram evidence when community JSON withdraws a code", async () => {
    const withdrawn = "TESTWITHDRAWN52";
    const active = "TESTACTIVE52";
    await jsonSnapshot(0, []);
    await jsonSnapshot(60, [
      { code: withdrawn, status: "active" },
      { code: active, status: "active" },
    ]);
    await jsonSnapshot(120, [
      { code: withdrawn, status: "expired" },
      { code: active, status: "active" },
    ]);
    expect(await gift(withdrawn)).toMatchObject({ status: "disabled" });

    await snapshot(160, [post(310, withdrawn, 30), post(311, active, 35)]);
    expect(await gift(withdrawn)).toMatchObject({ status: "disabled" });
    await jsonSnapshot(240, [
      { code: withdrawn, status: "expired" },
      { code: active, status: "expired" },
    ]);
    expect(await gift(active)).toMatchObject({ status: "disabled" });

    await snapshot(420, [post(312, withdrawn, 410)]);
    expect(await gift(withdrawn)).toMatchObject({ status: "active" });
    expect(await gift(active)).toMatchObject({ status: "disabled" });
    expect((await operations()).results).toHaveLength(2);
  });

  it.each(["Telegram first", "community JSON first"])(
    "deduplicates %s and preserves independent Telegram evidence after withdrawal",
    async (order) => {
      const code = "TESTSHARED52";
      await snapshot(0, [post(300, "TESTORIGINAL", -60)]);
      await jsonSnapshot(0, []);
      const updateTelegram = () => snapshot(240, [post(301, code, 230)]);
      const updateJson = () => jsonSnapshot(240, [{ code, status: "active" }]);
      if (order === "Telegram first") {
        await updateTelegram();
        await updateJson();
      } else {
        await updateJson();
        await updateTelegram();
      }
      await jsonSnapshot(480, [{ code, status: "expired" }]);
      expect(
        await db
          .prepare("SELECT source_active FROM community_json_code_observations WHERE code=?")
          .bind(code)
          .first("source_active"),
      ).toBe(0);
      expect(
        await db
          .prepare("SELECT code FROM telegram_post_observations WHERE post_id=301")
          .first("code"),
      ).toBe(code);
      expect(await gift(code)).toMatchObject({ status: "active" });
      expect((await operations()).results).toEqual([
        { type: "code_distribution_run", trigger_ref: code },
      ]);
    },
  );
});
