import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import stopPilotSql from "../scripts/telegram-pilot-stop.sql?raw";
import { loadConfig } from "../src/config";
import { TELEGRAM_SOURCE } from "../src/discovery/telegram";
import { runTelegramSource } from "../src/discovery/telegram-runtime";
import { telegramFeed } from "./support/telegram";

const db = env.STAGING_DB;
const config = loadConfig({
  ...env,
  TELEGRAM_SOURCE_ENABLED: true,
  DISCORD_DELIVERY_ENABLED: false,
});
const at = (hours: number) => new Date(Date.UTC(2026, 10, 30) + hours * 3_600_000);
const minute = 1 / 60;

function tick(hours: number, fetcher: typeof fetch, database = db, clock = () => at(hours)) {
  return runTelegramSource(database, config, at(hours), fetcher, clock);
}
function postResponse(postId: number, code: string, publishedAt: number) {
  return new Response(telegramFeed([{ postId, code, pubDate: at(publishedAt).toUTCString() }]), {
    headers: { "Content-Type": "application/xml" },
  });
}
function state(database = db) {
  return database.prepare("SELECT * FROM telegram_source_state").first<Record<string, unknown>>();
}
function operations(database = db) {
  return database.prepare("SELECT trigger_ref FROM operations ORDER BY trigger_ref").all();
}

beforeEach(async () => {
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  await db.batch(
    ["telegram_post_observations", "telegram_source_state", "operations", "gift_codes"].map(
      (table) => db.prepare(`DELETE FROM ${table}`),
    ),
  );
});
afterEach(() => vi.restoreAllMocks());

it("stops before the first Cron creates its state and stays stopped on repeated abort", async () => {
  expect(await state()).toBeNull();
  expect(await db.prepare(stopPilotSql).first()).toMatchObject({
    stopped: 1,
    pilot_attempts: 0,
    pilot_ends_at: null,
    request_held: 0,
    snapshot_pending: 0,
  });
  const stopped = await state();
  expect(stopped).toMatchObject({ stopped: 1, pilot_attempts: 0, pilot_ends_at: null });
  await db.prepare(stopPilotSql).run();
  const fetcher = vi.fn(async () => postResponse(1, "Late", 0));
  const eligibleAt = new Date(String(stopped?.next_fetch_at));
  await runTelegramSource(db, config, eligibleAt, fetcher, () => eligibleAt);
  expect(fetcher).not.toHaveBeenCalled();
  expect(await state()).toEqual(stopped);
});

it("denies a new reservation to an enabled tick that read eligible state before the abort", async () => {
  const fetcher = vi.fn(async () => new Response(null, { status: 503 }));
  await tick(0, fetcher);
  const eligible = await state();
  expect(eligible).toMatchObject({
    stopped: 0,
    pilot_attempts: 1,
    next_fetch_at: at(4).toISOString(),
  });

  // Commit the operational stop between the tick's eligibility read and its guarded UPDATE.
  const oldInvocationDb = new Proxy(db, {
    get(target, key) {
      if (key !== "prepare") return Reflect.get(target, key, target);
      return (sql: string) => {
        const statement = target.prepare(sql);
        if (!sql.trimStart().startsWith("SELECT")) return statement;
        return {
          bind: (...args: unknown[]) => ({
            first: async () => {
              const previous = await statement.bind(...args).first();
              await target.prepare(stopPilotSql).run();
              return previous;
            },
          }),
        };
      };
    },
  });
  await tick(4, fetcher, oldInvocationDb);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(await state()).toEqual({ ...eligible, stopped: 1 });
});

it("retains an outstanding reservation through abort and records its eventual cooldown", async () => {
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  const fetcher = vi.fn(() => {
    started.resolve();
    return response.promise;
  });
  const active = tick(0, fetcher);
  await started.promise;
  try {
    const held = await state();
    expect(held).toMatchObject({ stopped: 0, fetch_token: expect.any(String), pilot_attempts: 1 });
    expect(await db.prepare(stopPilotSql).first()).toEqual({
      stopped: 1,
      pilot_attempts: 1,
      pilot_ends_at: at(48).toISOString(),
      next_fetch_at: at(0).toISOString(),
      request_held: 1,
      snapshot_pending: 0,
    });
    expect(await state()).toEqual({ ...held, stopped: 1 });
  } finally {
    response.resolve(new Response(null, { status: 429, headers: { "Retry-After": "86400" } }));
    await active;
  }
  await tick(24, fetcher);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(await state()).toMatchObject({
    stopped: 1,
    fetch_token: null,
    pilot_attempts: 1,
    pilot_ends_at: at(48).toISOString(),
    next_fetch_at: at(24).toISOString(),
  });
});

it("preserves a pending snapshot and its cursor for inspection on early abort", async () => {
  const fetcher = vi.fn(async () => postResponse(100, "Pending57", -1));
  await tick(0, fetcher);
  const pending = await state();
  expect(pending).toMatchObject({ pilot_attempts: 1, pending_snapshot_json: expect.any(String) });
  expect(await db.prepare(stopPilotSql).first()).toMatchObject({
    request_held: 0,
    snapshot_pending: 1,
  });
  await tick(4, fetcher);
  expect(fetcher).toHaveBeenCalledOnce();
  expect(await state()).toEqual({ ...pending, stopped: 1 });
  expect((await operations()).results).toEqual([]);
});

it("limits the pilot to twelve GETs spaced four hours apart and drains the last snapshot after expiry", async () => {
  const old = vi.fn(async () => postResponse(100, "Old57", -1));
  const early = vi.fn(async () => new Response(null, { status: 503 }));
  await tick(0, old);
  await tick(minute, old);
  await tick(2 * minute, old);
  expect(old).toHaveBeenCalledOnce();
  expect((await operations()).results).toEqual([]);

  // These ten failed GETs still count against the same window.
  const offline = vi.fn(async () => new Response(null, { status: 503 }));
  for (let hour = 4; hour < 44; hour += 4) {
    await tick(hour - minute, early);
    await tick(hour, offline);
  }
  expect(offline).toHaveBeenCalledTimes(10);
  expect(early).not.toHaveBeenCalled();
  expect(await state()).toMatchObject({ pilot_attempts: 11, pilot_ends_at: at(48).toISOString() });

  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<Response>();
  const last = vi.fn(() => {
    started.resolve();
    return release.promise;
  });
  const active = tick(44, last);
  await started.promise;
  expect(await state()).toMatchObject({ pilot_attempts: 12, fetch_token: expect.any(String) });
  await tick(44, last);
  release.resolve(postResponse(101, "Last57", 43));
  await active;
  expect(last).toHaveBeenCalledOnce();
  expect(await state()).toMatchObject({ pending_snapshot_json: expect.any(String) });
  await runTelegramSource(db, loadConfig(env), at(45), early, () => at(45));
  await Promise.all([tick(48, early), tick(48, early)]);
  await tick(48 + minute, early);
  await tick(96, early);
  expect(early).not.toHaveBeenCalled();
  expect(await state()).toMatchObject({
    pilot_attempts: 12,
    pilot_ends_at: at(48).toISOString(),
    pending_snapshot_json: null,
    high_water_post_id: 101,
  });
  expect((await operations()).results).toEqual([{ trigger_ref: "Last57" }]);
});

it("charges expired unsent reservations and stops at twelve even while the 48-hour window remains open", async () => {
  const fetcher = vi.fn(async () => new Response(null, { status: 503 }));
  for (let i = 0; i < 12; i++) {
    await tick(i * minute, fetcher, db, () => at((i + 1) * minute));
  }
  expect(await state()).toMatchObject({
    pilot_attempts: 12,
    pilot_ends_at: at(48).toISOString(),
    fetch_token: null,
    next_fetch_at: at(0).toISOString(),
  });
  await tick(1, fetcher);
  expect(fetcher).not.toHaveBeenCalled();
});

it("checks the exclusive deadline again between acquiring a reservation and sending its GET", async () => {
  const offline = vi.fn(async () => new Response(null, { status: 503 }));
  await tick(0, offline);
  const cutoff = at(48);
  const justBefore = new Date(cutoff.getTime() - 1_000);
  await runTelegramSource(db, config, justBefore, offline, () => cutoff);
  await tick(48, offline);
  await tick(72, offline);
  expect(offline).toHaveBeenCalledOnce();
  expect(await state()).toMatchObject({
    pilot_attempts: 2,
    pilot_ends_at: cutoff.toISOString(),
    fetch_token: null,
  });
});

it("keeps a long Retry-After beyond the pilot deadline without starting a new window", async () => {
  const limited = vi.fn(
    async () => new Response(null, { status: 429, headers: { "Retry-After": "259200" } }),
  );
  for (const hour of [0, 4, 47, 48, 72, 96]) await tick(hour, limited);
  expect(limited).toHaveBeenCalledOnce();
  expect(await state()).toMatchObject({
    pilot_attempts: 1,
    pilot_ends_at: at(48).toISOString(),
    next_fetch_at: at(72).toISOString(),
  });
});

it("preserves a possibly sent 0010 request and its longer cooldown across migration and restart", async () => {
  const upgrade = env.MVP_UPGRADE_DB;
  await applyD1Migrations(upgrade, env.TEST_MIGRATIONS.slice(0, 10));
  await upgrade
    .prepare(
      "INSERT INTO telegram_source_state(source_id,next_fetch_at,fetch_token) VALUES(?1,?2,'unresolved-request')",
    )
    .bind(TELEGRAM_SOURCE, at(72).toISOString())
    .run();
  const prior = await state(upgrade);
  await applyD1Migrations(upgrade, env.TEST_MIGRATIONS);
  expect(await state(upgrade)).toEqual({ ...prior, pilot_attempts: 0, pilot_ends_at: null });
  const unused = vi.fn(async () => new Response(null, { status: 503 }));
  for (const hour of [0, 72, 96]) await tick(hour, unused, upgrade);
  expect(unused).not.toHaveBeenCalled();
  expect(await state(upgrade)).toEqual({ ...prior, pilot_attempts: 0, pilot_ends_at: null });
});

it("drains a pending 0010 post and baselines the first successful pilot response after a failed first GET", async () => {
  const upgrade = env.PHASE5_UPGRADE_DB;
  await applyD1Migrations(upgrade, env.TEST_MIGRATIONS.slice(0, 10));
  const pending = JSON.stringify([
    { postId: 31, code: "Pending57", sourcePublishedAt: at(-2).toISOString() },
  ]);
  await upgrade
    .prepare(
      `INSERT INTO telegram_source_state(source_id,next_fetch_at,initialized,baseline_at,
    high_water_post_id,snapshot_token,snapshot_at,pending_snapshot_json)
    VALUES(?1,?2,1,?3,30,'old-snapshot',?4,?5)`,
    )
    .bind(
      TELEGRAM_SOURCE,
      at(12).toISOString(),
      at(-8).toISOString(),
      at(-1).toISOString(),
      pending,
    )
    .run();
  await upgrade
    .prepare(
      `INSERT INTO telegram_post_observations
    (source_id,post_id,code,source_published_at,first_observed_at,baseline) VALUES(?1,30,'Old57',?2,?2,1)`,
    )
    .bind(TELEGRAM_SOURCE, at(-8).toISOString())
    .run();
  await applyD1Migrations(upgrade, env.TEST_MIGRATIONS);
  const offline = vi.fn(async () => new Response(null, { status: 503 }));
  for (const hour of [0, minute, 12 - minute]) await tick(hour, offline, upgrade);
  expect(offline).not.toHaveBeenCalled();
  expect((await operations(upgrade)).results).toEqual([{ trigger_ref: "Pending57" }]);
  expect(await state(upgrade)).toMatchObject({
    pilot_attempts: 0,
    pilot_ends_at: null,
    high_water_post_id: 31,
  });
  await tick(12, offline, upgrade);
  expect(offline).toHaveBeenCalledOnce();
  await applyD1Migrations(upgrade, env.TEST_MIGRATIONS);
  const catchup = vi.fn(async () => postResponse(32, "Catchup57", 15));
  for (const hour of [16, 16 + minute, 16 + 2 * minute]) await tick(hour, catchup, upgrade);
  expect(catchup).toHaveBeenCalledOnce();
  expect((await operations(upgrade)).results).toEqual([{ trigger_ref: "Pending57" }]);
  const fresh = vi.fn(async () => postResponse(33, "Fresh57", 19));
  for (const hour of [20, 20 + minute, 20 + 2 * minute]) await tick(hour, fresh, upgrade);
  expect(fresh).toHaveBeenCalledOnce();
  expect(await state(upgrade)).toMatchObject({
    pilot_attempts: 3,
    pilot_ends_at: at(60).toISOString(),
    high_water_post_id: 33,
  });
  expect((await operations(upgrade)).results).toEqual([
    { trigger_ref: "Fresh57" },
    { trigger_ref: "Pending57" },
  ]);
  expect(
    (
      await upgrade
        .prepare("SELECT code,baseline FROM telegram_post_observations ORDER BY post_id")
        .all()
    ).results,
  ).toEqual([
    { code: "Old57", baseline: 1 },
    { code: "Pending57", baseline: 0 },
    { code: "Catchup57", baseline: 1 },
    { code: "Fresh57", baseline: 0 },
  ]);
});
