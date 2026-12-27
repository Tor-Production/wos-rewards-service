import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import {
  ExperimentalWhiteoutProvider,
  REFERENCE,
  type WireRequest,
  type WireResponse,
} from "../experiments/task12/probe";
import type { RedemptionJobBody } from "../src/domain/queue-jobs";
import type { WhiteoutProvider } from "../src/domain/whiteout-provider";
import {
  expandPage,
  openDistribution,
  openTdlibDistribution,
} from "../src/operations/distribution";
import { dispatchOutbox } from "../src/outbox/dispatcher";
import { MockWhiteoutProvider } from "../src/providers";
import { consume } from "../src/redemption/consumer";
import { FIXTURE_NOW, RecordingQueue, seedPlayer, testConfig } from "./support/fixtures";

const now = FIXTURE_NOW;
const stamp = now.toISOString();
const player = { playerId: "123456789", state: "123" };
const code = "Mixed_Case-67";
const key = `redeem:v1:${player.playerId}:${code}`;
const config = testConfig({
  providerMaxInvocations: 1,
  providerMaxRetries: 0,
  redemptionMaxReeval: 0,
});

async function fanout(db: D1Database, operationId: string) {
  await expandPage(db, stamp);
  const distribution = new RecordingQueue();
  await dispatchOutbox({
    db,
    config,
    now,
    source: { kind: "operation", operationId, limit: 2 },
    queues: { registration: new RecordingQueue(), distribution },
  });
  return distribution.bodies;
}

async function deliver(db: D1Database, body: RedemptionJobBody, provider: WhiteoutProvider) {
  const message = { body, ack: vi.fn(), retry: vi.fn() };
  await consume(message, "distribution", { db, config, provider, now: () => now });
  expect(message.ack).toHaveBeenCalledOnce();
  expect(message.retry).not.toHaveBeenCalled();
}

// One existing Telegram simulation, including a player who is out of scope for the rehearsal.
let prior: RedemptionJobBody[];
beforeAll(async () => {
  const db = env.STAGING_DB;
  await seedPlayer(db, player.playerId, player.state);
  await seedPlayer(db, "987654321", "456");
  const event = { chat_id: "-1001234567890", message_id: "67", published_at: stamp, code };
  const opened = await openTdlibDistribution(db, testConfig(), event, now, "bridge");
  if (opened.kind !== "accepted") throw new Error("fixture not accepted");
  prior = await fanout(db, opened.operationId);
  expect(prior.map((job) => job.player_id)).toEqual([player.playerId, "987654321"]);
  for (const job of prior) await deliver(db, job, new MockWhiteoutProvider());
});

async function onePair(db: D1Database) {
  await applyD1Migrations(db, env.TEST_MIGRATIONS);
  await seedPlayer(db, player.playerId, player.state);
  const id = await openDistribution(db, config, code, now);
  if (!id) throw new Error("expected fresh local distribution");
  const jobs = await fanout(db, id);
  expect(jobs).toHaveLength(1);
  const job = jobs[0]!;
  // Same logical identity across both stores. The outbox attempt must be different.
  expect(job.job_id).toBe(prior[0]!.job_id);
  expect(job.attempt_id).not.toBe(prior[0]!.attempt_id);
  return job;
}

function offlineProbe(response: WireResponse | null) {
  // Reuse the Task 12 request builder and classifier with synthetic dependencies only.
  // Never import the driver, its private evidence, or the native transport here.
  const digest = "a".repeat(64);
  const consumeMarker = vi.fn();
  const transport = vi.fn(async (_request: WireRequest) => {
    if (!response) throw new Error("synthetic lost response");
    return response;
  });
  const probe = new ExperimentalWhiteoutProvider(
    {
      reference: REFERENCE,
      ...player,
      code,
      consent: true,
      unredeemed: true,
      reserved: true,
      startsAt: stamp,
      cutoff: new Date(now.getTime() + 60_000).toISOString(),
      expiry: "unknown",
      harnessDigest: digest,
      checksPassed: true,
    },
    digest,
    {
      now: () => now.getTime(),
      enabled: () => true,
      consume: consumeMarker,
      sign: () => "b".repeat(32),
      transport,
    },
    true, // Exercise the dispatch branch with the in-memory transport above.
  );
  // The experiment takes its own reference instead of the consumer's ledger key.
  const redeem = vi.fn<WhiteoutProvider["redeem"]>((target, gift, id) => {
    if (id !== key) throw new Error("unexpected ledger key");
    return probe.redeem(target, gift, REFERENCE);
  });
  return { redeem, transport, consumeMarker, probe };
}

// The confirmed Postman observation records the body only. Its HTTP status here is synthetic.
const success = { status: 200, body: { code: 0, msg: "SUCCESS", err_code: 20000, data: [] } };
const received = { status: 200, body: { code: 1, msg: "RECEIVED", err_code: 40008 } };
const contradictory = { status: 200, body: { ...success.body, err_code: 40008 } };

it("stops before dispatch if the registered state changes for the expected player and code", async () => {
  const fixture = offlineProbe(success);
  await expect(fixture.redeem({ ...player, state: "456" }, code, key)).rejects.toThrow(
    "guard_rejected",
  );
  expect(fixture.consumeMarker).not.toHaveBeenCalled();
  expect(fixture.transport).not.toHaveBeenCalled();
});

it.each([
  ["PHASE4_DB", success, "success", "success"],
  ["THROUGHPUT_DB", received, "already_redeemed", "already_redeemed"],
  ["UPGRADE_DB", null, "transport_unresolved", "permanent_failure"],
  ["BASELINE_DB", contradictory, "unknown_response", "permanent_failure"],
  ["PHASE5_FAILURE_DB", { status: 403, body: null }, "auth_or_challenge", "permanent_failure"],
  ["PHASE5_UPGRADE_DB", { status: 429, body: null }, "rate_limit", "permanent_failure"],
] as const)(
  "isolates %s and handles Task 12 fixture %j as %s without replay",
  async (binding, response, stop, status) => {
    const db = env[binding];
    const job = await onePair(db);
    const fixture = offlineProbe(response);
    for (const other of [...prior, { ...job, code: "OTHER" }, { ...job, player_id: "987654321" }])
      await deliver(db, other, fixture);
    expect(fixture.redeem).not.toHaveBeenCalled();

    await deliver(db, job, fixture);
    // Use a fresh provider for redelivery so an in-memory latch cannot mask a second grant.
    const restarted = offlineProbe(success);
    await deliver(db, job, restarted);
    expect(restarted.redeem).not.toHaveBeenCalled();
    expect(fixture.redeem).toHaveBeenCalledExactlyOnceWith(player, code, key);
    expect(fixture.consumeMarker).toHaveBeenCalledOnce();
    expect(fixture.transport).toHaveBeenCalledOnce();
    const request = fixture.transport.mock.calls[0]![0];
    expect(Object.fromEntries(new URLSearchParams(request.body))).toMatchObject({
      fid: player.playerId,
      kid: player.state,
      cdk: code,
    });
    expect(fixture.probe.observation.stopReason).toBe(stop);
    const held = status === "permanent_failure";
    const ledger = await db
      .prepare(
        `SELECT player_id,code,status,reason_code,provider_receipt,provider_invocations,
              dispatch_hold_token IS NOT NULL AS held FROM redemptions`,
      )
      .all();
    expect(ledger.results).toEqual([
      {
        player_id: player.playerId,
        code,
        status,
        reason_code: held ? "outcome_uncertain" : null,
        provider_receipt: null,
        provider_invocations: 1,
        held: Number(held),
      },
    ]);
    expect(await db.prepare("SELECT status,reason_code FROM operation_items").first()).toEqual({
      status,
      reason_code: held ? "outcome_uncertain" : null,
    });
    expect(
      await env.STAGING_DB.prepare(
        "SELECT status,provider_receipt FROM redemptions WHERE player_id=?1 AND code=?2",
      )
        .bind(player.playerId, code)
        .first(),
    ).toEqual({ status: "success", provider_receipt: `mock-receipt:${key}` });
  },
);

it("rejects a duplicate while the first synthetic request is still in flight", async () => {
  const db = env.MVP_UPGRADE_DB;
  const job = await onePair(db);
  const first = offlineProbe(success);
  const duplicate = offlineProbe(success);
  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<WireResponse>();
  first.transport.mockImplementationOnce(() => {
    started.resolve();
    return reply.promise;
  });
  const pending = deliver(db, job, first);
  try {
    await Promise.race([started.promise, pending]);
    expect(first.transport).toHaveBeenCalledOnce();
    await deliver(db, job, duplicate);
    expect(duplicate.redeem).not.toHaveBeenCalled();
    expect(await db.prepare("SELECT status,provider_invocations FROM redemptions").first()).toEqual(
      { status: "in_progress", provider_invocations: 1 },
    );
  } finally {
    reply.resolve(success);
    await pending;
  }
  expect(await db.prepare("SELECT status,provider_invocations FROM redemptions").first()).toEqual({
    status: "success",
    provider_invocations: 1,
  });
});

it("exhausts even an explicitly retryable mock result after the single local grant", async () => {
  const db = env.PHASE5_DISPATCH_DB;
  const job = await onePair(db);
  await deliver(db, job, new MockWhiteoutProvider({ defaultOutcome: "rate_limited" }));
  await deliver(db, job, new MockWhiteoutProvider());
  expect(
    await db.prepare("SELECT status,reason_code,provider_invocations FROM redemptions").first(),
  ).toEqual({
    status: "retry_exhausted",
    reason_code: "provider_retry_exhausted",
    provider_invocations: 1,
  });
});
