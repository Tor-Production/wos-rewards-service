import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config";
import { runTelegramSource } from "../src/discovery/telegram-runtime";
import { telegramFeed } from "./support/telegram";

const db = env.STAGING_DB;
const config = loadConfig({ ...env, TELEGRAM_SOURCE_ENABLED: true });
const start = Date.parse("2026-11-29T00:00:00Z");
const at = (minutes: number) => new Date(start + minutes * 60_000);
const emptyFeed = () =>
  new Response(telegramFeed(), { headers: { "Content-Type": "application/xml" } });

function tick(minutes: number, fetcher: typeof fetch, clock = () => at(minutes)) {
  return runTelegramSource(db, config, at(minutes), fetcher, clock);
}
function state() {
  return db
    .prepare(
      `SELECT fetch_token IS NOT NULL AS held,stopped,next_fetch_at,pending_snapshot_json
     FROM telegram_source_state`,
    )
    .first();
}

beforeEach(async () => {
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  await db.prepare("DELETE FROM telegram_source_state").run();
});
afterEach(() => vi.restoreAllMocks());

it.each([403, 429])("remains held after the result write for HTTP %i fails", async (status) => {
  await db
    .prepare(
      `CREATE TRIGGER reject_telegram_result BEFORE UPDATE OF pending_snapshot_json ON telegram_source_state
     WHEN OLD.fetch_token IS NOT NULL BEGIN SELECT RAISE(ABORT,'injected_result_failure'); END`,
    )
    .run();
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  const fetcher = vi.fn(() => {
    started.resolve();
    return response.promise;
  });
  try {
    const first = tick(0, fetcher);
    await started.promise;
    const other = vi.fn(async () => emptyFeed());
    await Promise.all([tick(241, other), tick(242, other)]);
    expect(other).not.toHaveBeenCalled();
    response.resolve(
      new Response(
        null,
        status === 429 ? { status, headers: { "Retry-After": "86400" } } : { status },
      ),
    );
    await expect(first).rejects.toThrow(/injected_result_failure/);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(await state()).toMatchObject({ held: 1, pending_snapshot_json: null });

    // Recovering D1 and re-enabling the adapter cannot resolve an unknown response.
    await db.prepare("DROP TRIGGER reject_telegram_result").run();
    await runTelegramSource(db, loadConfig(env), at(500), other);
    await Promise.all([tick(501, other), tick(2880, other)]);
    expect(other).not.toHaveBeenCalled();
    expect(await state()).toMatchObject({ held: 1 });
  } finally {
    await db.prepare("DROP TRIGGER IF EXISTS reject_telegram_result").run();
  }
});

it("releases only an unsent claim after a delayed acknowledgement and allows the next Cron to fetch", async () => {
  const fetcher = vi.fn(async () => emptyFeed());
  await tick(0, fetcher, () => at(1));
  expect(fetcher).not.toHaveBeenCalled();
  expect(await state()).toMatchObject({ held: 0, next_fetch_at: at(0).toISOString() });
  await Promise.all([tick(1, fetcher), tick(1, fetcher)]);
  expect(fetcher).toHaveBeenCalledOnce();
  expect(await state()).toMatchObject({
    held: 0,
    pending_snapshot_json: "[]",
    next_fetch_at: at(241).toISOString(),
  });
});

it("keeps a newer owner and its snapshot when a delayed response supplies a longer restriction", async () => {
  const olderStarted = Promise.withResolvers<void>();
  const olderResponse = Promise.withResolvers<Response>();
  const older = tick(0, () => {
    olderStarted.resolve();
    return olderResponse.promise;
  });
  await olderStarted.promise;
  // Exercise a replaced owner after an explicit operator intervention, outside normal Cron.
  await db.prepare("UPDATE telegram_source_state SET fetch_token=NULL").run();
  const newerStarted = Promise.withResolvers<void>();
  const newerResponse = Promise.withResolvers<Response>();
  const newer = tick(241, () => {
    newerStarted.resolve();
    return newerResponse.promise;
  });
  await newerStarted.promise;
  olderResponse.resolve(new Response(null, { status: 429, headers: { "Retry-After": "86400" } }));
  await older;
  expect(await state()).toMatchObject({ held: 1, next_fetch_at: at(1440).toISOString() });
  newerResponse.resolve(emptyFeed());
  await newer;
  expect(await state()).toMatchObject({
    held: 0,
    pending_snapshot_json: "[]",
    next_fetch_at: at(1440).toISOString(),
  });
});
