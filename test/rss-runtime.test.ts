import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config";
import { runRssSource } from "../src/discovery/rss-runtime";
import { runCommunityJsonSource } from "../src/discovery/community-json-runtime";
import { RSS_SOURCE } from "../src/discovery/rss";
import { queueWork, scheduledWork } from "../src/runtime/handlers";
import { content, followEvent, sendDiscovery } from "./support/discovery";
import { RecordingQueue, seedPlayer } from "./support/fixtures";
import { rssFeed, type SyntheticRssItem } from "./support/rss";

const db = env.STAGING_DB;
const rssRuntime = { ...env, RSS_SOURCE_ENABLED: true } as unknown as Env;
const bothSources = {
  ...env,
  RSS_SOURCE_ENABLED: true,
  COMMUNITY_JSON_SOURCE_ENABLED: true,
} as unknown as Env;
const config = () => loadConfig(rssRuntime);
const bothConfig = () => loadConfig(bothSources);
const hour = 60; // Tick times are measured in minutes.
const at = (minutes: number) => new Date(Date.parse("2026-10-01T00:00:00.000Z") + minutes * 60_000);
const count = (table: string) => db.prepare(`SELECT COUNT(*) n FROM ${table}`).first<number>("n");
const state = () =>
  db
    .prepare("SELECT * FROM rss_source_state WHERE source_id=?1")
    .bind(RSS_SOURCE)
    .first<Record<string, unknown>>();
const rssCode = (code: string) =>
  db
    .prepare("SELECT * FROM rss_code_observations WHERE code=?1")
    .bind(code)
    .first<Record<string, unknown>>();
const giftCode = (code: string) =>
  db.prepare("SELECT * FROM gift_codes WHERE code=?1").bind(code).first<Record<string, unknown>>();
const feedResponse = (items: readonly SyntheticRssItem[]) =>
  new Response(rssFeed(items), {
    headers: { "content-type": "application/rss+xml; charset=UTF-8" },
  });
const rssTick = (minutes: number, items: readonly SyntheticRssItem[], fetcher?: typeof fetch) =>
  runRssSource(db, config(), at(minutes), fetcher ?? (async () => feedResponse(items)), () =>
    at(minutes),
  );
const jsonFeed = (entries: readonly { code: string; status: string }[]) => ({
  maintainedBy: "synthetic fixture",
  source: "synthetic fixture",
  updatedAt: "2026-10-01T00:00:00Z",
  codes: entries.map((entry) => ({ ...entry, firstSeenAt: "2026-09-30T00:00:00Z" })),
});
const jsonTick = (minutes: number, entries: readonly { code: string; status: string }[]) =>
  runCommunityJsonSource(
    db,
    bothConfig(),
    at(minutes),
    async () => new Response(JSON.stringify(jsonFeed(entries))),
    () => at(minutes),
  );

beforeEach(async () => {
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  await db.prepare("DELETE FROM terminal_receipts").run();
  await db.prepare("DELETE FROM terminal_observations").run();
  await db.prepare("DELETE FROM operation_late_results").run();
  await db.prepare("DELETE FROM summary_item_snapshot").run();
  await db.prepare("DELETE FROM summary_chunk_layout").run();
  await db.prepare("DELETE FROM discord_output_deliveries").run();
  await db.prepare("DELETE FROM outbox_jobs").run();
  await db.prepare("DELETE FROM operation_items").run();
  await db.prepare("DELETE FROM operation_players_snapshot").run();
  await db.prepare("DELETE FROM rss_code_observations").run();
  await db.prepare("DELETE FROM rss_item_observations").run();
  await db.prepare("DELETE FROM rss_source_state").run();
  await db.prepare("DELETE FROM community_json_code_observations").run();
  await db.prepare("DELETE FROM discovered_code_events WHERE canonical_event_id IS NOT NULL").run();
  await db.prepare("DELETE FROM discovered_code_events").run();
  await db.prepare("DELETE FROM manual_code_commands").run();
  await db.prepare("DELETE FROM redemptions").run();
  await db.prepare("DELETE FROM processed_events").run();
  await db.prepare("DELETE FROM operations").run();
  await db.prepare("DELETE FROM gift_codes").run();
  await db.prepare("DELETE FROM players").run();
  await db.prepare("DELETE FROM community_json_source_state").run();
});

afterEach(() => vi.restoreAllMocks());

describe("disabled staging/mock RSS source", () => {
  it("does no D1 or HTTP work while disabled", async () => {
    let requests = 0;
    await runRssSource(db, loadConfig(env), at(0), async () => {
      requests++;
      return feedResponse([]);
    });
    expect(requests).toBe(0);
    expect(await count("rss_source_state")).toBe(0);
  });

  it("distributes a new code once when a delayed reconciler crosses baseline rollover", async () => {
    const laterFeed = [{ code: "ROLLOVER23", guid: "synthetic-after-baseline" }];
    await rssTick(0, []);
    let crossedRollover = false;
    const delayed = new Proxy(db, {
      get(target, key) {
        if (key === "prepare") {
          return (sql: string) => {
            const statement = target.prepare(sql);
            if (!sql.startsWith("SELECT ") || !sql.includes("FROM rss_source_state WHERE"))
              return statement;
            return {
              bind: (...values: unknown[]) => ({
                first: async () => {
                  const prior = await statement.bind(...values).first();
                  // Other ticks finish the baseline and fetch the next snapshot before the claim.
                  await rssTick(4 * hour + 10, []);
                  await rssTick(4 * hour + 10, laterFeed);
                  crossedRollover = true;
                  return prior;
                },
              }),
            };
          };
        }
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    await runRssSource(
      delayed,
      config(),
      at(4 * hour + 10),
      async () => feedResponse(laterFeed),
      () => at(4 * hour + 10),
    );
    expect(crossedRollover).toBe(true);
    await rssTick(4 * hour + 11, laterFeed);
    await rssTick(4 * hour + 12, laterFeed);
    await rssTick(8 * hour + 20, laterFeed);
    await rssTick(8 * hour + 21, laterFeed);

    expect(await rssCode("ROLLOVER23")).toMatchObject({
      baseline: 0,
      operation_id: expect.any(String),
    });
    expect(await count("operations")).toBe(1);
  });

  it("reserves one durable four-hour slot across concurrent polls", async () => {
    let requests = 0;
    const fetcher = async () => {
      requests++;
      await Promise.resolve();
      return feedResponse([]);
    };
    await Promise.all([
      runRssSource(db, config(), at(0), fetcher, () => at(0)),
      runRssSource(db, config(), at(0), fetcher, () => at(0)),
    ]);
    expect(requests).toBe(1);
    expect(await state()).toMatchObject({
      initialized: 0,
      next_fetch_at: at(4 * hour).toISOString(),
      pending_snapshot_json: "[]",
    });
  });

  it("spends the last attempt only once across concurrent workers and drains its accepted snapshot after expiry", async () => {
    const unavailable = vi.fn(async () => new Response(null, { status: 503 }));
    await rssTick(0, []);
    await rssTick(1, []); // Complete the pilot baseline.
    for (let attempt = 2; attempt <= 11; attempt++) {
      await rssTick((attempt - 1) * 4 * hour, [], unavailable);
    }
    expect(unavailable).toHaveBeenCalledTimes(10);
    expect(await state()).toMatchObject({
      pilot_attempts: 11,
      pilot_ends_at: at(48 * hour).toISOString(),
    });

    const finalFeed = [{ guid: "synthetic-final-item", code: "LASTPILOT1" }];
    const fetcher = vi.fn(async () => {
      // Budget is spent before entering the transport, including this last slot.
      expect((await state())?.pilot_attempts).toBe(12);
      return feedResponse(finalFeed);
    });
    await Promise.all([rssTick(44 * hour, [], fetcher), rssTick(44 * hour, [], fetcher)]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect((await state())?.pending_snapshot_json).toEqual(expect.any(String));

    const unexpected = vi.fn(async () => feedResponse([]));
    await runRssSource(db, loadConfig(env), at(45 * hour), unexpected); // Disable, then re-enable.
    await rssTick(48 * hour, [], unexpected);
    await rssTick(48 * hour + 1, [], unexpected);
    await rssTick(72 * hour, [], unexpected);
    expect(unexpected).not.toHaveBeenCalled();
    expect(await state()).toMatchObject({
      pilot_attempts: 12,
      pilot_ends_at: at(48 * hour).toISOString(),
      pending_snapshot_json: null,
    });
    expect(await rssCode("LASTPILOT1")).toMatchObject({
      baseline: 0,
      operation_id: expect.any(String),
    });
    expect(await count("operations")).toBe(1);
  });

  it("honors an exhausted durable budget even if the local schedule is otherwise due", async () => {
    await rssTick(0, []);
    await rssTick(1, []);
    // Isolate the request-limit guard from the independent next-fetch and expiry guards.
    await db
      .prepare("UPDATE rss_source_state SET pilot_attempts=12 WHERE source_id=?1")
      .bind(RSS_SOURCE)
      .run();
    const fetcher = vi.fn(async () => feedResponse([]));
    await rssTick(4 * hour, [], fetcher);
    expect(fetcher).not.toHaveBeenCalled();
    expect(await state()).toMatchObject({
      pilot_attempts: 12,
      pilot_ends_at: at(48 * hour).toISOString(),
    });
  });

  it("refuses a GET when the exclusive cutoff is reached after a still-valid claim", async () => {
    await rssTick(0, []);
    await rssTick(1, []);
    const cutoff = at(48 * hour);
    const nearCutoff = new Date(cutoff.getTime() - 1_000);
    const fetcher = vi.fn(async () => feedResponse([]));
    // The 60-second lease is still valid. Only the pilot deadline rules out HTTP.
    await runRssSource(db, config(), nearCutoff, fetcher, () => cutoff);
    await runRssSource(db, config(), cutoff, fetcher, () => cutoff);
    await rssTick(49 * hour, [], fetcher);
    await rssTick(96 * hour, [], fetcher);
    expect(fetcher).not.toHaveBeenCalled();
    expect((await state())?.pilot_ends_at).toBe(cutoff.toISOString());
  });

  it("does not send another GET when a longer Retry-After takes the next slot beyond the pilot", async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(null, {
          status: 429,
          headers: { "Retry-After": String(72 * 60 * 60) },
        }),
    );
    await rssTick(0, [], fetcher);
    await rssTick(48 * hour - 1, [], fetcher);
    await rssTick(72 * hour, [], fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await state()).toMatchObject({
      pilot_attempts: 1,
      pilot_ends_at: at(48 * hour).toISOString(),
      next_fetch_at: at(72 * hour).toISOString(),
    });
  });

  it("keeps the scheduled Worker lane within its independent query budget", async () => {
    let requests = 0;
    await scheduledWork(rssRuntime, {
      now: () => at(0),
      rssFetcher: async () => {
        requests++;
        return feedResponse([]);
      },
    });
    expect(requests).toBe(1);
    expect(await state()).toMatchObject({ next_fetch_at: at(4 * hour).toISOString() });
  });

  it("keeps the first feed as a non-distributing historical baseline", async () => {
    const historic = [
      { code: "HISTORY23", guid: "synthetic-old-a" },
      { code: "HISTORY42", guid: "synthetic-old-b" },
    ];
    await rssTick(0, historic);
    await rssTick(1, historic);
    await rssTick(2, historic);
    await rssTick(3, historic);
    expect(await state()).toMatchObject({ initialized: 1, pending_snapshot_json: null });
    expect(await count("rss_item_observations")).toBe(2);
    expect(await count("rss_code_observations")).toBe(2);
    expect(await count("gift_codes")).toBe(0);
    expect(await count("operations")).toBe(0);
    expect(await rssCode("HISTORY23")).toMatchObject({ baseline: 1, source_active: 1 });
  });

  it("runs one scheduled RSS distribution through the queue and mock provider when the feed repeats", async () => {
    const player = "42053";
    const code = "FRESH53";
    await seedPlayer(db, player);
    const queue = new RecordingQueue();
    const runtime = {
      ...rssRuntime,
      DISCORD_DELIVERY_ENABLED: false,
      CODE_FANOUT_JOBS_QUEUE: queue,
      REGISTRATION_JOBS_QUEUE: queue,
    } as unknown as Env;
    const items = [{ guid: "synthetic-existing", code: "HISTORY53" }];
    const rssFetcher = vi.fn(async () => feedResponse(items));
    const tick = (minutes: number) =>
      scheduledWork(runtime, { now: () => at(minutes), rssFetcher });

    for (const minute of [0, 1, 2]) await tick(minute);
    expect(await count("operations")).toBe(0);
    items.push({ guid: "synthetic-new", code });
    for (const minute of [0, 1, 2]) await tick(4 * hour + minute);
    expect(queue.bodies).toHaveLength(1);
    const delivery = { body: queue.bodies[0]!, ack: vi.fn(), retry: vi.fn() };
    await queueWork(
      { queue: "wos-rewards-code-fanout-jobs-staging", messages: [delivery] },
      runtime,
      {
        now: () => at(4 * hour + 2),
      },
    );
    expect(delivery.ack).toHaveBeenCalledOnce();

    for (const minute of [0, 1, 2]) await tick(8 * hour + minute);
    expect(rssFetcher).toHaveBeenCalledTimes(3);
    expect(queue.bodies).toHaveLength(1);
    expect((await db.prepare("SELECT type,trigger_ref FROM operations").all()).results).toEqual([
      { type: "code_distribution_run", trigger_ref: code },
    ]);
    expect(
      (await db.prepare("SELECT player_id,code,status,provider_invocations FROM redemptions").all())
        .results,
    ).toEqual([{ player_id: player, code, status: "success", provider_invocations: 1 }]);
  });

  it("distributes a new item once, keeps disappearance active and treats edits/reappearance idempotently", async () => {
    await rssTick(0, []);
    await rssTick(1, []);
    await rssTick(4 * hour, [{ code: "ACTIVE23", guid: "synthetic-stable-guid" }]);
    await rssTick(4 * hour + 1, [{ code: "ACTIVE23", guid: "synthetic-stable-guid" }]);
    await rssTick(4 * hour + 2, [{ code: "ACTIVE23", guid: "synthetic-stable-guid" }]);
    expect((await giftCode("ACTIVE23"))?.status).toBe("active");
    expect(await count("operations")).toBe(1);

    await rssTick(8 * hour, []);
    await rssTick(8 * hour + 1, []);
    expect((await giftCode("ACTIVE23"))?.status).toBe("active");

    await rssTick(12 * hour, [{ code: "EDITED23", guid: "synthetic-stable-guid" }]);
    await rssTick(12 * hour + 1, [{ code: "EDITED23", guid: "synthetic-stable-guid" }]);
    await rssTick(12 * hour + 2, [{ code: "EDITED23", guid: "synthetic-stable-guid" }]);
    expect((await giftCode("ACTIVE23"))?.status).toBe("active");
    expect((await giftCode("EDITED23"))?.status).toBe("active");
    expect(await count("operations")).toBe(2);

    await rssTick(16 * hour, [{ code: "ACTIVE23", guid: "synthetic-stable-guid" }]);
    await rssTick(16 * hour + 1, [{ code: "ACTIVE23", guid: "synthetic-stable-guid" }]);
    await rssTick(16 * hour + 2, [{ code: "ACTIVE23", guid: "synthetic-stable-guid" }]);
    expect(await count("operations")).toBe(2);
    expect(await count("rss_item_observations")).toBe(2);
  });

  it("deduplicates duplicate items within the feed and codes already accepted by Follow", async () => {
    await rssTick(0, []);
    await rssTick(1, []);
    const event = followEvent({ content: content("SHARED23") });
    expect(await (await sendDiscovery(event)).json()).toEqual({ status: "accepted" });
    expect(await count("operations")).toBe(1);

    const duplicates = [
      { code: "SHARED23", guid: "synthetic-shared-a" },
      { code: "SHARED23", guid: "synthetic-shared-b" },
    ];
    await rssTick(4 * hour, duplicates);
    await rssTick(4 * hour + 1, duplicates);
    await rssTick(4 * hour + 2, duplicates);
    await rssTick(4 * hour + 3, duplicates);
    expect(await count("rss_item_observations")).toBe(2);
    expect(await count("rss_code_observations")).toBe(1);
    expect((await giftCode("SHARED23"))?.source).toBe("discord-follow-staging");
    expect(await count("operations")).toBe(1);
  });

  it.each([200, 503])(
    "keeps actual RSS requests four hours apart after HTTP %i without Retry-After",
    async (status) => {
      const firstRequest = at(0).getTime() + 5_000;
      const nextRequest = firstRequest + 4 * 60 * 60_000;
      let currentTime = firstRequest;
      const requestedAt: number[] = [];
      const poll = (tickTime: Date) =>
        runRssSource(
          db,
          config(),
          tickTime,
          async () => {
            requestedAt.push(currentTime);
            return status === 200 ? feedResponse([]) : new Response(null, { status });
          },
          () => new Date(currentTime),
        );

      await poll(at(0));
      currentTime = at(1).getTime();
      await poll(at(1)); // Finish the initial snapshot on the successful response.
      currentTime = at(4 * hour).getTime();
      await poll(at(4 * hour));
      currentTime = nextRequest;
      await poll(new Date(currentTime));

      expect(requestedAt).toEqual([firstRequest, nextRequest]);
    },
  );

  it("retains a full polling gap if a request loses its lease before completion", async () => {
    const requestTime = at(0).getTime() + 5_000;
    let currentTime = requestTime;
    const attemptedAt: number[] = [];
    let reservedUntil = 0;
    const fetcher = async () => {
      attemptedAt.push(currentTime);
      reservedUntil = Date.parse(String((await state())?.next_fetch_at));
      currentTime = at(2).getTime(); // The response arrives after the initial lease expires.
      return new Response(null, { status: 503 });
    };
    await runRssSource(db, config(), at(0), fetcher, () => new Date(currentTime));
    currentTime = at(4 * hour).getTime();
    await runRssSource(db, config(), at(4 * hour), fetcher, () => new Date(currentTime));

    expect(attemptedAt).toEqual([requestTime]);
    expect(reservedUntil - requestTime).toBeGreaterThanOrEqual(4 * 60 * 60_000);
  });

  it("does not start an RSS request on an expired lease", async () => {
    const fetcher = vi.fn(async () => feedResponse([]));
    await runRssSource(db, config(), at(0), fetcher, () => at(2));
    expect(fetcher).not.toHaveBeenCalled();
    expect(await state()).toMatchObject({
      pilot_attempts: 1,
      pilot_ends_at: at(48 * hour).toISOString(),
    });

    await rssTick(4 * hour + 2, [], fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect((await state())?.pilot_attempts).toBe(2);
  });

  it("retains a longer Retry-After when a response arrives after its lease", async () => {
    let clock = at(0);
    await runRssSource(
      db,
      config(),
      at(0),
      async () => {
        clock = at(2);
        return new Response(null, { status: 429, headers: { "Retry-After": "28800" } });
      },
      () => clock,
    );
    expect(await state()).toMatchObject({ next_fetch_at: at(8 * hour + 2).toISOString() });
    const fetcher = vi.fn(async () => feedResponse([]));
    await rssTick(8 * hour + 1, [], fetcher);
    expect(fetcher).not.toHaveBeenCalled();
    await rssTick(8 * hour + 2, [], fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("ignores a late response after another poll has acquired the source", async () => {
    let clock = at(0);
    await runRssSource(
      db,
      config(),
      at(0),
      async () => {
        clock = at(4 * hour + 10);
        await rssTick(4 * hour + 10, []);
        return new Response(null, { status: 403 });
      },
      () => clock,
    );
    expect(await state()).toMatchObject({
      stopped: 0,
      pending_snapshot_json: "[]",
      next_fetch_at: at(8 * hour + 10).toISOString(),
    });
  });

  it("extends the durable poll gap for Retry-After and stops on an unparseable restriction", async () => {
    let requests = 0;
    const throttled = async () => {
      requests++;
      return new Response(null, { status: 429, headers: { "retry-after": "28800" } });
    };
    await rssTick(0, [], throttled);
    expect(await state()).toMatchObject({ next_fetch_at: at(8 * hour).toISOString(), stopped: 0 });
    await rssTick(4 * hour, [], throttled);
    await rssTick(8 * hour - 1, [], throttled);
    expect(requests).toBe(1);
    await rssTick(8 * hour, [], async () => {
      requests++;
      return new Response(null, { status: 429, headers: { "retry-after": "unknown" } });
    });
    expect(requests).toBe(2);
    expect(await state()).toMatchObject({ stopped: 1 });
    await rssTick(12 * hour, [], async () => {
      requests++;
      return feedResponse([]);
    });
    expect(requests).toBe(2);
  });

  it.each([
    ["a future ISO timestamp", at(12 * hour).toISOString()],
    ["a delay beyond the four-digit D1 timestamp range", "315576000000"],
  ])("durably stops polling after Retry-After contains %s", async (_description, header) => {
    const fetcher = vi.fn(
      async () =>
        new Response(null, {
          status: 429,
          headers: { "Retry-After": header },
        }),
    );
    await rssTick(0, [], fetcher);
    expect(await state()).toMatchObject({ stopped: 1, pending_snapshot_json: null });
    await rssTick(16 * hour + 1, [], fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("keeps Retry-After from a failed body and anchors the gate after response receipt", async () => {
    let responseAt = at(0);
    await runRssSource(
      db,
      config(),
      at(0),
      async () => {
        responseAt = new Date(at(0).getTime() + 20_000);
        const body = new ReadableStream<Uint8Array>(
          {
            start(controller) {
              controller.error(new Error("synthetic body failure"));
            },
          },
          { highWaterMark: 0 },
        );
        return new Response(body, {
          headers: {
            "content-type": "application/rss+xml",
            "retry-after": "28800",
          },
        });
      },
      () => responseAt,
    );
    expect(await state()).toMatchObject({
      stopped: 0,
      next_fetch_at: new Date(responseAt.getTime() + 8 * 60 * 60_000).toISOString(),
    });
  });

  it("stops after invalid Retry-After even when the response body then fails", async () => {
    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          controller.error(new Error("synthetic body failure"));
        },
      },
      { highWaterMark: 0 },
    );
    await rssTick(
      0,
      [],
      async () =>
        new Response(body, {
          headers: {
            "content-type": "application/rss+xml",
            "retry-after": "invalid",
          },
        }),
    );
    expect(await state()).toMatchObject({ stopped: 1, next_fetch_at: at(4 * hour).toISOString() });
  });

  it("discards a feed with adjacent XML attributes before queuing a snapshot", async () => {
    await rssTick(0, []);
    await rssTick(1, []);
    const xml = rssFeed([{ code: "ADJACENT23", guid: "synthetic-attrs" }]).replace(
      '" xmlns:atom=',
      '"xmlns:atom=',
    );
    await rssTick(
      4 * hour,
      [],
      async () =>
        new Response(xml, {
          headers: { "content-type": "application/rss+xml" },
        }),
    );
    expect(await state()).toMatchObject({ initialized: 1, pending_snapshot_json: null });
    await rssTick(4 * hour + 1, []);
    expect(await rssCode("ADJACENT23")).toBeNull();
    expect(await count("operations")).toBe(0);
  });

  it("leaves existing codes untouched after malformed network payloads", async () => {
    await rssTick(0, []);
    await rssTick(1, []);
    await rssTick(4 * hour, [{ code: "SAFE23", guid: "synthetic-safe-item" }]);
    await rssTick(4 * hour + 1, [{ code: "SAFE23", guid: "synthetic-safe-item" }]);
    await rssTick(4 * hour + 2, [{ code: "SAFE23", guid: "synthetic-safe-item" }]);
    const malformed = async () =>
      new Response("<!DOCTYPE rss><rss />", {
        headers: { "content-type": "application/rss+xml" },
      });
    await rssTick(8 * hour, [], malformed);
    expect((await giftCode("SAFE23"))?.status).toBe("active");
    expect(await count("operations")).toBe(1);
    expect((await state())?.pending_snapshot_json).toBeNull();
  });

  it("preserves an active RSS sighting when the JSON source withdraws the same code", async () => {
    await rssTick(0, []);
    await rssTick(1, []);
    await jsonTick(0, []);
    await jsonTick(1, []);
    const code = "RSSFIRST23";
    const item = [{ code, guid: "synthetic-rss-first" }];
    await rssTick(4 * hour, item);
    await rssTick(4 * hour + 1, item);
    await rssTick(4 * hour + 2, item);
    await jsonTick(4 * hour, [{ code, status: "active" }]);
    await jsonTick(4 * hour + 1, [{ code, status: "active" }]);
    await jsonTick(4 * hour + 2, [{ code, status: "active" }]);
    await jsonTick(8 * hour, [{ code, status: "expired" }]);
    await jsonTick(8 * hour + 1, [{ code, status: "expired" }]);
    await jsonTick(8 * hour + 2, [{ code, status: "expired" }]);
    expect((await giftCode(code))?.status).toBe("active");
    expect((await rssCode(code))?.source_active).toBe(1);
    expect(await count("operations")).toBe(1);
  });

  it("reactivates a JSON-first code when the RSS baseline records it without replaying distribution", async () => {
    const code = "JSONFIRST23";
    await jsonTick(0, []);
    await jsonTick(1, []);
    await jsonTick(30, [{ code, status: "active" }]);
    await jsonTick(31, [{ code, status: "active" }]);
    await jsonTick(32, [{ code, status: "active" }]);
    expect(await count("operations")).toBe(1);
    await jsonTick(60, [{ code, status: "expired" }]);
    await jsonTick(61, [{ code, status: "expired" }]);
    await jsonTick(62, [{ code, status: "expired" }]);
    expect((await giftCode(code))?.status).toBe("disabled");

    const item = [{ code, guid: "synthetic-json-first" }];
    await rssTick(60, item);
    await rssTick(61, item);
    await rssTick(62, item);
    await rssTick(63, item);
    expect((await giftCode(code))?.status).toBe("active");
    expect((await rssCode(code))?.baseline).toBe(1);
    expect(await count("operations")).toBe(1);
  });
});
