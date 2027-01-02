import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, expect, it, vi } from "vitest";
import type { TdlibCodeEvent } from "../src/discovery/tdlib";
import { telegramChannel } from "../src/discovery/telegram-bridge";
import { openTdlibDistribution } from "../src/operations/distribution";
import {
  after82,
  firstGiftQuery,
  redeemNextGift,
  selectNextGift,
} from "../src/telegram-rest/next-gift";
import { seedPlayer, testConfig } from "./support/fixtures";

const db = env.STAGING_DB;
const player = { playerId: "123456", state: "789" };
const at = (seconds: number) => new Date(Date.parse(after82) + seconds * 1000);
const post = (id: number, code: string, seconds: number): TdlibCodeEvent => ({
  chat_id: telegramChannel,
  message_id: String(id * 1048576),
  published_at: at(seconds).toISOString(),
  code,
});
const first = post(501, "MiXeD_82", 2);
const later = post(502, "Later82", 3);
const ingest = (event: TdlibCodeEvent) =>
  openTdlibDistribution(db, testConfig(), event, at(4), "bridge");

beforeEach(async () => {
  await reset();
  await applyD1Migrations(db, env.TEST_MIGRATIONS);
  await seedPlayer(db, player.playerId, player.state, null, at(-60));
  await db.prepare("CREATE TABLE test_latch (slot INTEGER PRIMARY KEY CHECK(slot=1))").run();
});

function listener() {
  let time = at(5);
  const now = () => time;
  const sign = vi.fn(async () => "a".repeat(32));
  const send = vi.fn(async (_request: Request) =>
    Response.json({ code: 0, msg: "SUCCESS", err_code: 20000 }),
  );
  const check = async () => {
    const rows = await db.prepare(firstGiftQuery).bind(player.playerId, player.state).all();
    return selectNextGift(rows.results, now());
  };
  const reserve = async () => {
    const result = await db.prepare("INSERT OR IGNORE INTO test_latch VALUES (1)").run();
    return result.meta.changes === 1;
  };
  const attempt = (event = first) =>
    redeemNextGift(event, { player, client: { sign, send }, now, check, reserve });
  return {
    check,
    now,
    attempt,
    reserve,
    sign,
    send,
    advance: (seconds: number) => {
      time = at(seconds);
    },
  };
}

it("ignores the cutoff and reposts, then pins the earliest publication despite intake order", async () => {
  const f = listener();
  await ingest(post(499, "Old82", 0));
  expect((await ingest(post(500, "Old82", 1))).kind).toBe("duplicate_code");
  expect(await f.check()).toEqual({ status: "waiting" });
  await ingest(later);
  await ingest(first);
  expect((await ingest(first)).kind).toBe("duplicate_event");
  expect(await f.check()).toEqual({ status: "ready", event: first });
  expect(await f.attempt(later)).toBe("blocked");
  expect(await f.attempt({ ...first, code: first.code.toLowerCase() })).toBe("blocked");
  expect(await f.attempt()).toBe("success");
  expect(f.send).toHaveBeenCalledOnce();
  const request = f.send.mock.calls[0]![0];
  expect(request.method).toBe("POST");
  expect(request.redirect).toBe("manual");
  const body = new URLSearchParams(await request.text());
  expect([body.get("fid"), body.get("kid"), body.get("cdk")]).toEqual([
    player.playerId,
    player.state,
    first.code,
  ]);
});

it("never substitutes a later gift if the first is withdrawn", async () => {
  await ingest(first);
  await ingest(later);
  await db.prepare("UPDATE gift_codes SET status='disabled' WHERE code=?1").bind(first.code).run();
  const f = listener();
  expect(await f.check()).toEqual({ status: "blocked" });
  expect(await f.attempt(later)).toBe("blocked");
  expect(f.sign).not.toHaveBeenCalled();
});

it("rechecks State at dispatch, even if it changes back after the cutoff", async () => {
  await ingest(first);
  const f = listener();
  expect((await f.check()).status).toBe("ready");
  for (const state of ["888", player.state]) {
    await db
      .prepare("UPDATE players SET state=?1,state_updated_at=?2")
      .bind(state, at(5).toISOString())
      .run();
    expect(await f.attempt()).toBe("blocked");
  }
  expect(f.send).not.toHaveBeenCalled();
  expect(await db.prepare("SELECT 1 FROM test_latch").first()).toBeNull();
});

it("honors a reservation persisted before a crash without dispatching on restart", async () => {
  await ingest(first);
  expect(await listener().reserve()).toBe(true);
  const restarted = listener();
  expect(await restarted.attempt()).toBe("spent");
  expect(restarted.sign).not.toHaveBeenCalled();
});

it("can repeat only the unavailable read before reserving the same pinned gift", async () => {
  await ingest(first);
  const f = listener();
  const check = vi.fn(f.check).mockRejectedValueOnce(Error("registry unavailable"));
  const target = {
    player,
    check,
    now: () => at(5),
    client: { send: f.send, sign: f.sign },
    reserve: f.reserve,
  };
  expect(await redeemNextGift(first, target)).toBe("recheck");
  expect(f.send).not.toHaveBeenCalled();
  expect(await redeemNextGift(first, target)).toBe("success");
  expect(await redeemNextGift(first, target)).toBe("spent");
  expect(f.send).toHaveBeenCalledOnce();
});

it("rejects an expired gift before reservation when the inbox check finishes late", async () => {
  await ingest(first);
  const f = listener();
  const expiry = 2 + 48 * 3600;
  f.advance(expiry - 1);
  const check = async () => {
    const selection = await f.check();
    expect(selection.status).toBe("ready");
    f.advance(expiry + 1);
    return selection;
  };
  const result = await redeemNextGift(first, {
    player,
    client: { sign: f.sign, send: f.send },
    check,
    now: f.now,
    reserve: f.reserve,
  });
  expect(result).toBe("blocked");
  expect(await db.prepare("SELECT 1 FROM test_latch").first()).toBeNull();
  expect(f.sign).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});

it("keeps the reservation but sends nothing if signing reaches the freshness deadline", async () => {
  await ingest(first);
  const f = listener();
  const expiry = 2 + 48 * 3600;
  f.advance(expiry - 1);
  f.sign.mockImplementationOnce(async () => {
    f.advance(expiry);
    return "a".repeat(32);
  });
  expect(await f.attempt()).toBe("uncertain");
  expect(await db.prepare("SELECT 1 FROM test_latch").first()).not.toBeNull();
  expect(f.sign).toHaveBeenCalledOnce();
  expect(f.send).not.toHaveBeenCalled();
});

it("revalidates channel, publication and message scope even for a matching pin", async () => {
  const f = listener();
  for (const event of [
    { ...first, chat_id: "-1" },
    { ...first, published_at: after82 },
    { ...first, published_at: at(6).toISOString() },
    { ...first, message_id: "523239424" },
  ]) {
    const result = await redeemNextGift(event, {
      player,
      client: { sign: f.sign, send: f.send },
      check: async () => ({ status: "ready", event }),
      now: f.now,
      reserve: f.reserve,
    });
    expect(result).toBe("blocked");
  }
  expect(await db.prepare("SELECT 1 FROM test_latch").first()).toBeNull();
  expect(f.sign).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});

it.each(["lost reply", "timeout"])(
  "never repeats a concurrent submission after %s",
  async (fault) => {
    await ingest(first);
    const f = listener();
    f.send.mockImplementation(async () => {
      if (fault === "lost reply") throw Error("connection lost");
      f.advance(36);
      return Response.json({ code: 0, msg: "SUCCESS", err_code: 20000 });
    });
    const results = await Promise.all([f.attempt(), f.attempt()]);
    expect(results.sort()).toEqual(["spent", "uncertain"]);
    expect(f.send).toHaveBeenCalledOnce();
    const restarted = listener();
    expect(await restarted.attempt()).toBe("spent");
    expect(restarted.send).not.toHaveBeenCalled();
  },
);
