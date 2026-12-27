import { env, exports } from "cloudflare:workers";
import {
  createExecutionContext,
  createMessageBatch,
  evictDurableObject,
  getQueueResult,
  reset,
  runInDurableObject,
} from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TelegramReceiver } from "../src/discovery/telegram-bridge";
import type { TdlibCodeEvent } from "../src/discovery/tdlib";
import worker, { TdlibLiveInbox } from "../src/tdlib-live";

const source = "-1002321668147";
const credential = "synthetic-live-runtime-test-credential";
const queue = "wos-rewards-tdlib-live-jobs";
const inbox = () => env.LIVE_INBOX.getByName(source);
beforeEach(async () => await reset());

const config = () => ({
  LIVE_INBOX: env.LIVE_INBOX,
  LIVE_JOBS: env.LIVE_JOBS,
  TDLIB_CHANNEL_ID: source,
  TDLIB_SOURCE_ENABLED: "true",
  TDLIB_INGEST_SECRET: credential,
});
function sample(message_id: string, code: string): TdlibCodeEvent {
  return { chat_id: source, message_id, code, published_at: new Date().toISOString() };
}
function post(event: TdlibCodeEvent, token = credential) {
  return exports.default.fetch("https://staging.invalid/tdlib-code", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify(event),
  });
}
function consume(event: TdlibCodeEvent, queueName = queue) {
  return worker.queue(
    createMessageBatch(queueName, [
      {
        id: event.message_id,
        body: event,
        timestamp: new Date(),
        attempts: 1,
      },
    ]),
    config(),
  );
}

const after = new Date(Date.now() - 60_000).toISOString().slice(0, 19) + "Z";
const active = () => ({ ...env, ...config(), TDLIB_BRIDGE_AFTER: after });

async function deliver(body: unknown, bindings: Parameters<typeof worker.queue>[1] = active()) {
  const batch = createMessageBatch(queue, [
    { id: "delivery", body, timestamp: new Date(), attempts: 1 },
  ]);
  await worker.queue(batch, bindings);
  return getQueueResult(batch, createExecutionContext());
}

describe("private Telegram staging bridge", () => {
  it("pins eligibility at intake and sends only a new post through the named service binding", async () => {
    const before = sample("700", "SeenWhileDisabled");
    const boundary = { ...sample("701", "Boundary"), published_at: after };
    const first = sample("702", "NewCode");
    const queued = await runInDurableObject(inbox(), async (_instance, ctx) => {
      const jobs: unknown[] = [];
      const LIVE_JOBS = new Proxy(env.LIVE_JOBS, {
        get(target, key) {
          if (key !== "send") return Reflect.get(target, key);
          return async (job: unknown) => jobs.push(job);
        },
      });
      await new TdlibLiveInbox(ctx, { ...config(), LIVE_JOBS }).accept(before);
      const live = new TdlibLiveInbox(ctx, { ...active(), LIVE_JOBS });
      await live.accept(boundary);
      await live.accept(first);
      await live.accept(first);
      await live.accept({ ...before, message_id: "703" });
      await live.accept({ ...first, message_id: "704" });
      return jobs;
    });
    expect(queued).toEqual([before, boundary, { event: first, after }]);
    await evictDurableObject(inbox());
    for (const job of queued) expect((await deliver(job)).explicitAcks).toEqual(["delivery"]);
    expect(await inbox().status()).toMatchObject({
      unique_codes: 3,
      mock_successes: 3,
      bridge_pending: 0,
      bridge_accepted: 1,
      recent: [
        { message_id: "704", bridge_status: null },
        { message_id: "703", bridge_status: null },
        { message_id: "702", bridge_status: "accepted" },
        { message_id: "701", bridge_status: null },
        { message_id: "700", bridge_status: null },
      ],
    });
  });

  it("keeps preexisting codes isolated even on delayed job reconstruction and reposts", async () => {
    const event = sample("710", "Legacy");
    const acceptTelegram = vi.fn<TelegramReceiver["acceptTelegram"]>();
    const bindings = { ...active(), PRIMARY_STAGING: { acceptTelegram } };
    await deliver(event, bindings);
    await deliver({ event, after }, bindings);
    await deliver({ event: { ...event, message_id: "711" }, after }, bindings);
    expect(acceptTelegram).not.toHaveBeenCalled();
    expect(await inbox().status()).toMatchObject({ unique_codes: 1, bridge_pending: 0 });
  });

  it("retries a lost RPC reply independently of the completed mock and records the duplicate ack", async () => {
    const event = sample("720", "RetryCode");
    const job = { event, after };
    const acceptTelegram = vi
      .fn<TelegramReceiver["acceptTelegram"]>()
      .mockRejectedValueOnce(new Error("reply lost"))
      .mockResolvedValueOnce("unavailable")
      .mockResolvedValueOnce("duplicate");
    const bindings = { ...active(), PRIMARY_STAGING: { acceptTelegram } };
    for (const current of [
      { ...config(), TDLIB_BRIDGE_AFTER: after },
      { ...bindings, TDLIB_BRIDGE_AFTER: "" },
      { ...bindings, TDLIB_BRIDGE_AFTER: "2020-01-01T00:00:00Z" },
      { ...bindings, TDLIB_SOURCE_ENABLED: "false" },
      bindings,
      bindings,
    ]) {
      expect((await deliver(job, current)).retryMessages).toEqual([{ msgId: "delivery" }]);
    }
    expect(await inbox().status()).toMatchObject({ mock_successes: 1, bridge_pending: 1 });
    await evictDurableObject(inbox());
    expect((await deliver(job, bindings)).explicitAcks).toEqual(["delivery"]);
    await deliver(job, bindings);
    expect(acceptTelegram).toHaveBeenCalledTimes(3);
    expect(acceptTelegram).toHaveBeenLastCalledWith(event, after);
    expect(await inbox().status()).toMatchObject({
      mock_successes: 1,
      bridge_pending: 0,
      bridge_duplicate: 1,
    });
  });

  it("keeps a pending handoff visible beyond 20 recent posts after the local mock succeeds", async () => {
    const event = sample("740", "AwaitingReply");
    const acceptTelegram = vi
      .fn<TelegramReceiver["acceptTelegram"]>()
      .mockResolvedValueOnce("unavailable")
      .mockResolvedValueOnce("duplicate");
    const bindings = { ...active(), PRIMARY_STAGING: { acceptTelegram } };
    const job = { event, after };
    await deliver(job, bindings);
    for (let i = 1; i <= 20; i++) {
      await inbox().accept({ ...event, message_id: String(740 + i) });
    }
    await evictDurableObject(inbox());
    const status = await inbox().status();
    expect(status.recent.map((row) => row.message_id)).not.toContain("740");
    expect(status).toMatchObject({
      oldest_pending: [],
      mock_successes: 1,
      bridge_pending: 1,
      oldest_bridge_pending: [{ original_message_id: "740", code: event.code, activation: after }],
    });
    await deliver(job, bindings);
    expect(await inbox().status()).toMatchObject({ bridge_pending: 0, oldest_bridge_pending: [] });
  });

  it("reconciles an expired retry with staging before finalizing the handoff", async () => {
    const cutoff = "2020-01-01T00:00:00Z";
    const event = { ...sample("750", "LostReply"), published_at: "2020-01-02T00:00:00Z" };
    const acceptTelegram = vi
      .fn<TelegramReceiver["acceptTelegram"]>()
      .mockResolvedValue("duplicate");
    const bindings = {
      ...active(),
      TDLIB_BRIDGE_AFTER: cutoff,
      PRIMARY_STAGING: { acceptTelegram },
    };
    await deliver({ event, after: cutoff }, bindings);
    await deliver({ event, after: cutoff }, bindings);
    expect(acceptTelegram).toHaveBeenCalledExactlyOnceWith(event, cutoff);
    expect(await inbox().status()).toMatchObject({ bridge_duplicate: 1, bridge_rejected: 0 });
  });

  it("rejects malformed envelopes and never resubmits terminally rejected jobs", async () => {
    const event = sample("730", "Declined");
    const acceptTelegram = vi
      .fn<TelegramReceiver["acceptTelegram"]>()
      .mockResolvedValue("rejected");
    const bindings = { ...active(), PRIMARY_STAGING: { acceptTelegram } };
    for (const invalid of [
      { event, after, extra: true },
      { event, after: "invalid" },
      { event: { ...event, chat_id: "-1003" }, after },
      { event: { ...event, published_at: after }, after },
    ])
      await expect(deliver(invalid, bindings)).rejects.toThrow("invalid_live_job");
    await deliver({ event, after }, bindings);
    await deliver({ event, after }, bindings);
    const old = "2020-01-01T00:00:00Z";
    const expired = { ...sample("731", "Expired"), published_at: "2020-01-02T00:00:00Z" };
    await deliver({ event: expired, after: old }, { ...bindings, TDLIB_BRIDGE_AFTER: old });
    await deliver({ event: expired, after: old }, { ...bindings, TDLIB_BRIDGE_AFTER: old });
    expect(acceptTelegram).toHaveBeenCalledTimes(2);
    expect(await inbox().status()).toMatchObject({
      mock_successes: 2,
      bridge_rejected: 2,
      bridge_pending: 0,
    });
  });
});

describe("continuous isolated TDLib staging", () => {
  it("only accepts the authenticated, recent, allowlisted source", async () => {
    const event = sample("101", "TESTa");
    expect((await post(event, "wrong")).status).toBe(401);
    expect((await post({ ...event, chat_id: "-1002" })).status).toBe(403);
    expect((await post({ ...event, published_at: "2020-01-01T00:00:00Z" })).status).toBe(400);
    expect((await exports.default.fetch("https://staging.invalid/tdlib-status")).status).toBe(401);
    expect((await exports.default.fetch("https://staging.invalid/pilot-status")).status).toBe(404);
    expect(
      (await exports.default.fetch("https://staging.invalid/manual-code", { method: "POST" }))
        .status,
    ).toBe(404);
    await expect(consume(event, "another-queue")).rejects.toThrow("unexpected_live_queue");
    await expect(consume({ ...event, chat_id: "-1002" })).rejects.toThrow("invalid_live_job");
  });

  it("records two successive codes, concurrent retries and a repost after eviction exactly once", async () => {
    // The shared gift_codes ledger uses exact text keys. A different case is a different code.
    const first = sample("201", "FirstMixedCase");
    const second = sample("202", "FIRSTMIXEDCASE");
    const replies = await Promise.all([post(first), post(first)]);
    expect(await Promise.all(replies.map((r) => r.json()))).toEqual(
      expect.arrayContaining([{ status: "accepted" }, { status: "duplicate" }]),
    );
    expect(await (await post(second)).json()).toEqual({ status: "accepted" });
    await Promise.all([consume(first), consume(second), consume(first)]);
    await evictDurableObject(inbox());
    expect(await (await post(first)).json()).toEqual({ status: "duplicate" });
    expect((await post({ ...first, code: "Altered" })).status).toBe(409);
    expect(await (await post({ ...first, message_id: "203" })).json()).toEqual({
      status: "duplicate",
    });
    const response = await exports.default.fetch("https://staging.invalid/tdlib-status", {
      headers: { authorization: "Bearer " + credential },
    });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({
      accepted_events: 3,
      unique_codes: 2,
      mock_successes: 2,
      oldest_pending: [],
      recent: [
        { message_id: "203", original_message_id: "201", completed_at: expect.any(Number) },
        { message_id: "202", original_message_id: "202", completed_at: expect.any(Number) },
        { message_id: "201", original_message_id: "201", completed_at: expect.any(Number) },
      ],
    });
  });

  it("preserves the accepted identity and rejects a conflicting queue copy for dead-letter handling", async () => {
    const event = sample("601", "LedgerCode");
    await consume(event);
    const conflict = { ...event, code: "WrongCopy" };
    await expect(consume(conflict)).rejects.toThrow("live_job_conflict");
    expect((await post(conflict)).status).toBe(409);
    expect((await inbox().status()).recent.filter((row) => row.message_id === "601")).toEqual([
      expect.objectContaining({ code: "LedgerCode", completed_at: expect.any(Number) }),
    ]);
  });

  it("exposes old pending receipts outside the recent page", async () => {
    const target = env.LIVE_INBOX.getByName("pending-page");
    const state = await runInDurableObject(target, async (_instance, ctx) => {
      const jobs = new Proxy(env.LIVE_JOBS, {
        get(target, key) {
          if (key !== "send") return Reflect.get(target, key);
          return async () => {};
        },
      });
      const live = new TdlibLiveInbox(ctx, { ...config(), LIVE_JOBS: jobs });
      const pending = sample("900", "OldestPending");
      await live.accept(pending);
      for (let i = 1; i <= 20; i++) await live.redeem(sample(String(900 + i), "Newer" + i));
      return live.status();
    });
    expect(state.recent).toHaveLength(20);
    expect(state.recent.map((row) => row.message_id)).not.toContain("900");
    expect(state.oldest_pending).toEqual([{ code: "OldestPending", original_message_id: "900" }]);
  });

  it("leaves no false receipt after a rejected send and recovers from loss of the queue acknowledgement", async () => {
    const target = env.LIVE_INBOX.getByName("failure-recovery");
    const result = await runInDurableObject(target, async (_instance, state) => {
      let submissions = 0;
      const jobs = new Proxy(env.LIVE_JOBS, {
        get(target, key) {
          if (key !== "send") return Reflect.get(target, key);
          return async () => {
            submissions++;
            throw new Error("synthetic queue failure");
          };
        },
      });
      const live = new TdlibLiveInbox(state, { ...config(), LIVE_JOBS: jobs });
      const event = sample("301", "OutageCode");
      const unavailable = await live.accept(event);
      const afterFailure = await live.status();
      // A queue may deliver even though the producer did not receive its send acknowledgement.
      await live.redeem(event);
      const replay = await live.accept(event);
      await live.redeem(event);
      return { submissions, unavailable, afterFailure, replay, final: await live.status() };
    });
    expect(result).toMatchObject({
      submissions: 1,
      unavailable: "unavailable",
      afterFailure: { accepted_events: 0, unique_codes: 0 },
      replay: "duplicate",
      final: { accepted_events: 1, unique_codes: 1, mock_successes: 1 },
    });
  });

  it("finishes an already enqueued valid job beyond the HTTP intake freshness window", async () => {
    const event = { ...sample("401", "DelayedCode"), published_at: "2020-02-01T00:00:00Z" };
    await consume(event);
    expect((await inbox().status()).recent).toContainEqual(
      expect.objectContaining({
        message_id: "401",
        completed_at: expect.any(Number),
      }),
    );
  });
});
