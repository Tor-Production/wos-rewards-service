import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { loadConfig } from "../src/config";
import { runRssSource } from "../src/discovery/rss-runtime";
import { RSS_SOURCE } from "../src/discovery/rss";
import { rssFeed } from "./support/rss";

it("upgrades an initialized 0008 source, drains its pending work and baselines the pilot after a failed first GET", async () => {
  const db = env.MVP_UPGRADE_DB;
  const config = loadConfig({ ...env, RSS_SOURCE_ENABLED: true });
  const at = (minutes: number) => new Date(Date.UTC(2026, 10, 29) + minutes * 60_000);
  const tick = (minutes: number, fetcher: typeof fetch) =>
    runRssSource(db, config, at(minutes), fetcher, () => at(minutes));
  const state = () =>
    db.prepare("SELECT * FROM rss_source_state WHERE source_id=?1").bind(RSS_SOURCE).first();
  const operations = () => db.prepare("SELECT COUNT(*) n FROM operations").first("n");

  await applyD1Migrations(db, env.TEST_MIGRATIONS.slice(0, 8));
  const historical = at(-60).toISOString();
  const firstSlot = 4 * 60 + 1; // Four hours after the old in-flight claim could last send.
  const pending = JSON.stringify([
    { itemId: "original-pending-item", code: "PENDING9", sourcePublishedAt: historical },
  ]);
  await db
    .prepare(
      `INSERT INTO rss_source_state
    (source_id, initialized, next_fetch_at, pending_snapshot_json, claim_token, claim_expires_at,
     last_success_at, updated_at) VALUES (?1,1,?2,?3,'legacy-claim',?4,?5,?6)`,
    )
    .bind(
      RSS_SOURCE,
      at(31).toISOString(),
      pending,
      at(1).toISOString(),
      historical,
      at(0).toISOString(),
    )
    .run();
  await db
    .prepare(
      `INSERT INTO rss_item_observations
    (source_id,item_id,code,source_published_at,first_observed_at,baseline)
    VALUES (?1,'original-baseline-item','LEGACY9',?2,?2,1)`,
    )
    .bind(RSS_SOURCE, historical)
    .run();
  await db
    .prepare(
      `INSERT INTO rss_code_observations
    (source_id,code,first_item_id,source_published_at,first_observed_at,baseline)
    VALUES (?1,'LEGACY9','original-baseline-item',?2,?2,1)`,
    )
    .bind(RSS_SOURCE, historical)
    .run();
  const prior = await state();
  await applyD1Migrations(db, env.TEST_MIGRATIONS);
  expect(await state()).toEqual({
    ...prior,
    next_fetch_at: at(firstSlot).toISOString(),
    pilot_ends_at: null,
    pilot_attempts: 0,
  });

  const unavailable = vi.fn(async () => new Response(null, { status: 503 }));
  await tick(0, unavailable); // A live 0008 claim still owns the pending snapshot.
  expect(await operations()).toBe(0);
  await tick(2, unavailable);
  await tick(3, unavailable);
  await tick(31, unavailable); // This was the 0008 due time.
  await tick(firstSlot - 1, unavailable);
  expect(await operations()).toBe(1);
  expect(unavailable).not.toHaveBeenCalled();
  expect(await state()).toMatchObject({
    pilot_ends_at: null,
    pilot_attempts: 0,
    pending_snapshot_json: null,
  });

  await tick(firstSlot, unavailable);
  expect(unavailable).toHaveBeenCalledTimes(1);
  const endsAt = at(firstSlot + 48 * 60).toISOString();
  expect(await state()).toMatchObject({ pilot_attempts: 1, pilot_ends_at: endsAt });
  // Reapplication and a new Worker invocation must retain the spent reservation.
  await applyD1Migrations(db, env.TEST_MIGRATIONS);
  expect(await db.prepare("SELECT COUNT(*) n FROM d1_migrations").first("n")).toBe(
    env.TEST_MIGRATIONS.length,
  );

  const baseline = [{ code: "CATCHUP9", guid: "synthetic-offline-gap" }];
  const snapshot = (items: typeof baseline) =>
    vi.fn(
      async () =>
        new Response(rssFeed(items), { headers: { "Content-Type": "application/rss+xml" } }),
    );
  const catchUp = snapshot(baseline);
  for (const minute of [0, 1, 2]) await tick(firstSlot + 4 * 60 + minute, catchUp);
  expect(catchUp).toHaveBeenCalledTimes(1);
  expect(await operations()).toBe(1);

  const fresh = snapshot([...baseline, { code: "FRESH9", guid: "synthetic-after-baseline" }]);
  for (const minute of [0, 1, 2]) await tick(firstSlot + 8 * 60 + minute, fresh);
  await tick(firstSlot + 12 * 60, fresh);
  await tick(firstSlot + 12 * 60 + 1, fresh);
  expect(fresh).toHaveBeenCalledTimes(2);
  expect(await operations()).toBe(2);
  expect(await state()).toMatchObject({ pilot_attempts: 4, pilot_ends_at: endsAt });
  const { results } = await db
    .prepare(`SELECT code,baseline,operation_id FROM rss_code_observations ORDER BY code`)
    .all();
  expect(results).toEqual([
    { code: "CATCHUP9", baseline: 1, operation_id: null },
    { code: "FRESH9", baseline: 0, operation_id: expect.any(String) },
    { code: "LEGACY9", baseline: 1, operation_id: null },
    { code: "PENDING9", baseline: 0, operation_id: expect.any(String) },
  ]);
});

it("retains a longer 0008 Retry-After gate with the pilot still unstarted", async () => {
  const db = env.PHASE5_UPGRADE_DB;
  await applyD1Migrations(db, env.TEST_MIGRATIONS.slice(0, 8));
  const lastRequest = "2026-11-29T04:00:00.000Z";
  const retryAt = "2026-11-30T04:00:00.000Z";
  await db
    .prepare(
      "INSERT INTO rss_source_state(source_id,initialized,next_fetch_at,updated_at) VALUES(?1,1,?2,?3)",
    )
    .bind(RSS_SOURCE, retryAt, lastRequest)
    .run();
  await applyD1Migrations(db, env.TEST_MIGRATIONS);
  expect(
    await db
      .prepare(
        "SELECT initialized,next_fetch_at,pilot_attempts,pilot_ends_at FROM rss_source_state WHERE source_id=?1",
      )
      .bind(RSS_SOURCE)
      .first(),
  ).toEqual({ initialized: 1, next_fetch_at: retryAt, pilot_attempts: 0, pilot_ends_at: null });
});
