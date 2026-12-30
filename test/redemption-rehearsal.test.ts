import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, expect, it, vi } from "vitest";
import {
  ExperimentalWhiteoutProvider,
  REFERENCE,
  type WireRequest,
  type WireResponse,
} from "../experiments/task12/probe";
import { formObservation } from "../experiments/task72/readiness";
import { dispatchOutput } from "../src/discord/delivery";
import type { RedemptionJobBody } from "../src/domain/queue-jobs";
import type { WhiteoutProvider } from "../src/domain/whiteout-provider";
import {
  expandPage,
  openDistribution,
  openTdlibDistribution,
} from "../src/operations/distribution";
import { RUNTIME_FOOTER, summaryPage } from "../src/operations/summary";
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

async function fanout(db: D1Database, operationId: string, limit = 2) {
  await expandPage(db, stamp);
  const distribution = new RecordingQueue();
  await dispatchOutbox({
    db,
    config,
    now,
    source: { kind: "operation", operationId, limit },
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

// Keep exactly two local Miniflare ledgers. Every case starts from fresh storage,
// independent of test order and of the bindings reserved for migration tests.
const db = env.PHASE4_DB;
let prior: RedemptionJobBody[];
beforeEach(async () => {
  await reset();
  const staging = env.STAGING_DB;
  await applyD1Migrations(staging, env.TEST_MIGRATIONS);
  await applyD1Migrations(db, env.TEST_MIGRATIONS);
  await seedPlayer(staging, player.playerId, player.state);
  await seedPlayer(staging, "987654321", "456");
  const event = { chat_id: "-1001234567890", message_id: "67", published_at: stamp, code };
  const opened = await openTdlibDistribution(staging, testConfig(), event, now, "bridge");
  if (opened.kind !== "accepted") throw new Error("fixture not accepted");
  prior = await fanout(staging, opened.operationId);
  expect(prior.map((job) => job.player_id)).toEqual([player.playerId, "987654321"]);
  for (const job of prior) await deliver(staging, job, new MockWhiteoutProvider());
});

async function onePair(target = player, gift = code) {
  await seedPlayer(db, target.playerId, target.state);
  const id = await openDistribution(db, config, gift, now);
  if (!id) throw new Error("expected fresh local distribution");
  const jobs = await fanout(db, id);
  expect(jobs).toHaveLength(1);
  const job = jobs[0]!;
  expect(job).toMatchObject({ player_id: target.playerId, code: gift });
  return job;
}

function offlineProbe(response: WireResponse | null, approved = player) {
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
      ...approved,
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
    // Check the ledger format here, leaving the actual pair check to the probe.
    if (id !== `redeem:v1:${target.playerId}:${gift}`) throw new Error("unexpected ledger key");
    return probe.redeem(target, gift, REFERENCE);
  });
  return { redeem, transport, consumeMarker, probe };
}

// The confirmed Postman observation records the body only. Its HTTP status here is synthetic.
const success = { status: 200, body: { code: 0, msg: "SUCCESS", err_code: 20000, data: [] } };
const received = { status: 200, body: { code: 1, msg: "RECEIVED", err_code: 40008 } };
const contradictory = { status: 200, body: { ...success.body, err_code: 40008 } };
const expired = { status: 200, body: { code: 1, msg: "TIME ERROR.", err_code: 40007 } };
const invalid = { status: 200, body: { code: 1, msg: "CDK NOT FOUND.", err_code: 40014 } };

// Unlike a tampered queue payload, each of these jobs matches a real local outbox row.
it.each([
  ["another player", { ...player, playerId: "987654321" }, code],
  ["a case-changed code", player, code.toLowerCase()],
] as const)("rejects a valid job for %s at the probe before dispatch", async (_, target, gift) => {
  const job = await onePair(target, gift);
  const fixture = offlineProbe(success);
  await deliver(db, job, fixture);
  expect(fixture.redeem).toHaveBeenCalledExactlyOnceWith(
    target,
    gift,
    `redeem:v1:${target.playerId}:${gift}`,
  );
  await expect(fixture.redeem.mock.results[0]!.value).rejects.toThrow("guard_rejected");
  expect(fixture.consumeMarker).not.toHaveBeenCalled();
  expect(fixture.transport).not.toHaveBeenCalled();
});

it("reads the current state after fanout and stops before dispatch on a mismatch", async () => {
  const job = await onePair();
  const changeState = db.prepare("UPDATE players SET state=?1 WHERE player_id=?2");
  await changeState.bind("456", player.playerId).run();
  const fixture = offlineProbe(success);
  await deliver(db, job, fixture);
  expect(fixture.redeem).toHaveBeenCalledExactlyOnceWith({ ...player, state: "456" }, code, key);
  await expect(fixture.redeem.mock.results[0]!.value).rejects.toThrow("guard_rejected");
  expect(fixture.consumeMarker).not.toHaveBeenCalled();
  expect(fixture.transport).not.toHaveBeenCalled();
  expect(
    await db
      .prepare(
        "SELECT attempt_state,reason_code,dispatch_hold_token IS NOT NULL AS held FROM redemptions",
      )
      .first(),
  ).toEqual({ attempt_state: "456", reason_code: "outcome_uncertain", held: 1 });
  // Restoring the expected state cannot silently grant a second attempt.
  await changeState.bind(player.state, player.playerId).run();
  const restarted = offlineProbe(success);
  await deliver(db, job, restarted);
  expect(restarted.redeem).not.toHaveBeenCalled();
});

// A synthetic permanent error and a hold use the same D1 status.
// Only the hold needs review.
function held(response: WireResponse | null, stop: string) {
  return [response, stop, "permanent_failure", "outcome_uncertain"] as const;
}

it.each([
  [success, "success", "success", null],
  [received, "already_redeemed", "already_redeemed", null],
  [expired, "permanent", "permanent_failure", "code_expired"],
  [invalid, "permanent", "permanent_failure", "code_invalid"],
  held(null, "transport_unresolved"),
  held(contradictory, "unknown_response"),
  held({ status: 200, body: { ...received.body, err_code: 20000 } }, "unknown_response"),
  held({ status: 200, body: { ...success.body, challenge: true } }, "challenge"),
  held({ status: 200, body: "unexpected text" }, "unexpected_schema"),
  held(
    { status: 200, body: { code: 1, msg: "SAME TYPE EXCHANGE", err_code: 40011 } },
    "same_type_unresolved",
  ),
  held(
    { status: 200, body: { code: 1, msg: "USER INFO ERROR", err_code: 40020 } },
    "state_rejected",
  ),
  held({ status: 200, body: { code: 1, msg: "TOO FREQUENT", err_code: 40019 } }, "rate_limit"),
  held({ status: 307, body: success.body }, "redirect"),
  held({ status: 403, body: null }, "auth_or_challenge"),
  held({ status: 403, body: success.body }, "auth_or_challenge"),
  held({ status: 429, body: null }, "rate_limit"),
  held({ status: 429, body: success.body }, "rate_limit"),
  held({ status: 503, body: success.body }, "http_unresolved"),
] as const)(
  "handles isolated Task 12 fixture %j as %s without replay",
  async (response, stop, status, reason) => {
    const job = await onePair();
    // Same logical identity across both stores. The outbox attempt must be different.
    expect(job.job_id).toBe(prior[0]!.job_id);
    expect(job.attempt_id).not.toBe(prior[0]!.attempt_id);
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
    expect(request.method).toBe("POST");
    expect(request.redirect).toBe("error");
    // Check the serialized fields in order, including duplicates and unexpected fields.
    // The synthetic signer is the only source of this placeholder value.
    expect([...new URLSearchParams(request.body)]).toEqual([
      ["sign", "b".repeat(32)],
      ["fid", player.playerId],
      ["cdk", code],
      ["kid", player.state],
      ["time", String(Math.floor(now.getTime() / 1000))],
    ]);
    expect(fixture.probe.observation.stopReason).toBe(stop);
    const ledger = await db
      .prepare(
        `SELECT player_id,code,status,reason_code,provider_receipt,provider_invocations,retry_due_at,
              dispatch_hold_token IS NOT NULL AS held FROM redemptions`,
      )
      .all();
    expect(ledger.results).toEqual([
      {
        player_id: player.playerId,
        code,
        status,
        reason_code: reason,
        provider_receipt: null,
        provider_invocations: 1,
        retry_due_at: null,
        held: Number(reason === "outcome_uncertain"),
      },
    ]);
    expect(await db.prepare("SELECT status,reason_code FROM operation_items").first()).toEqual({
      status,
      reason_code: reason,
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

function simulatedPlayer(id: string, name: string | null, response: WireResponse | null) {
  return { id, name, provider: offlineProbe(response, { ...player, playerId: id }) };
}

it("delivers one mixed Telegram report after Discord throttling without replaying any gift", async () => {
  // A claim limit is a form observation only. It has no verified HTTP envelope.
  const observeLimit = vi.fn(async () => "Claim limit reached, unable to claim.");
  const roster = [
    simulatedPlayer("101", "Ice_*", success),
    simulatedPlayer("102", null, received),
    simulatedPlayer("103", "Drift", expired),
    { id: "104", name: "@everyone", provider: formObservation(observeLimit) },
    simulatedPlayer("105", "Polar", null),
  ];
  for (const { id, name } of roster) await seedPlayer(db, id, player.state, name);
  const event = { chat_id: "-1001234567890", message_id: "74", published_at: stamp, code };
  const open = (post = event) => openTdlibDistribution(db, config, post, now, "bridge");
  const operation = await open();
  if (operation.kind !== "accepted") throw new Error("fixture not accepted");
  const jobs = await fanout(db, operation.operationId, roster.length);
  expect(jobs.map((job) => job.player_id).sort()).toEqual(roster.map((p) => p.id));
  for (const job of jobs) {
    const target = roster.find((p) => p.id === job.player_id)!;
    await deliver(db, job, target.provider);
  }
  expect(observeLimit).toHaveBeenCalledOnce();
  for (const { provider } of roster) {
    if ("transport" in provider) expect(provider.transport).toHaveBeenCalledOnce();
  }

  // Let the real summary builder freeze the completed operation, page its
  // snapshot and render the final message. No direct writes to outcomes or counts.
  for (let step = 0; step < 6; step++) await summaryPage(db, stamp);
  expect(
    await db
      .prepare(
        `SELECT success_count,already_redeemed_count,permanent_failure_count,uncertain_count,
          retry_exhausted_count,completed_count,summary_state FROM operations`,
      )
      .first(),
  ).toEqual({
    success_count: 1,
    already_redeemed_count: 1,
    permanent_failure_count: 1,
    uncertain_count: 2,
    retry_exhausted_count: 0,
    completed_count: 5,
    summary_state: "built",
  });
  const discord = vi.fn(async (_request: Request) => Response.json({ id: "740" }));
  // Longer than the default 60 s backoff, so ignoring retry_after would send too early.
  discord.mockResolvedValueOnce(Response.json({ retry_after: 90 }, { status: 429 }));
  await dispatchOutput(db, config, () => now, discord);
  expect(discord).toHaveBeenCalledOnce();
  expect(await db.prepare("SELECT status FROM discord_output_deliveries").first("status")).toBe(
    "pending",
  );

  // Re-delivery during the Discord backoff must not create new work.
  expect(await open()).toEqual({ kind: "duplicate_event" });
  expect(await open({ ...event, message_id: "75" })).toEqual({ kind: "duplicate_code" });
  const restarted = offlineProbe(success);
  for (const job of jobs) await deliver(db, job, restarted);
  expect(restarted.redeem).not.toHaveBeenCalled();
  await dispatchOutput(db, config, () => new Date(now.getTime() + 89_000), discord);
  expect(discord).toHaveBeenCalledOnce();
  const later = new Date(now.getTime() + 90_000);
  await dispatchOutput(db, config, () => later, discord);
  await dispatchOutput(db, config, () => later, discord);
  expect(discord).toHaveBeenCalledTimes(2);
  const requests = discord.mock.calls.map(([request]) => request);
  for (const request of requests) {
    expect(request.url).toBe(
      `https://discord.com/api/v10/channels/${config.discordMvpAdminChannelId}/messages`,
    );
    expect(request.headers.has("authorization")).toBe(false);
  }
  const [first, second] = await Promise.all(requests.map((request) => request.json()));
  expect(second).toEqual(first);
  expect(first).toEqual({
    allowed_mentions: { parse: [] },
    enforce_nonce: true,
    nonce: expect.stringMatching(/^.+$/),
    content: [
      "Telegram · STAGING MOCK",
      "Code Mixed\\_Case-67",
      "2 simulated successes; 1 failed; 2 need verification; 0 unfinished.",
      "(part 1/1)",
      "Ice\\_\\* — mock success",
      "ID 102 — mock success",
      "Drift — failed",
      "\\@everyone — verification needed",
      "Polar — verification needed",
      RUNTIME_FOOTER,
    ].join("\n"),
  });
  expect(
    (await db.prepare("SELECT status,attempts FROM discord_output_deliveries").all()).results,
  ).toEqual([{ status: "sent", attempts: 2 }]);
  expect((await db.prepare("SELECT summary_state FROM operations").all()).results).toEqual([
    { summary_state: "delivered" },
  ]);
  expect(
    (
      await db
        .prepare(
          `SELECT player_id,provider_invocations,reason_code,dispatch_hold_token IS NOT NULL AS held
           FROM redemptions ORDER BY player_id`,
        )
        .all()
    ).results,
  ).toEqual([
    { player_id: "101", provider_invocations: 1, reason_code: null, held: 0 },
    { player_id: "102", provider_invocations: 1, reason_code: null, held: 0 },
    { player_id: "103", provider_invocations: 1, reason_code: "code_expired", held: 0 },
    { player_id: "104", provider_invocations: 1, reason_code: "outcome_uncertain", held: 1 },
    { player_id: "105", provider_invocations: 1, reason_code: "outcome_uncertain", held: 1 },
  ]);
});

it("rejects a duplicate while the first synthetic request is still in flight", async () => {
  const job = await onePair();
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
  const job = await onePair();
  await deliver(db, job, new MockWhiteoutProvider({ defaultOutcome: "rate_limited" }));
  const restarted = offlineProbe(success);
  await deliver(db, job, restarted);
  expect(restarted.redeem).not.toHaveBeenCalled();
  expect(restarted.consumeMarker).not.toHaveBeenCalled();
  expect(restarted.transport).not.toHaveBeenCalled();
  expect(
    await db
      .prepare(
        "SELECT status,reason_code,provider_invocations,provider_invocation_limit FROM redemptions",
      )
      .first(),
  ).toEqual({
    status: "retry_exhausted",
    reason_code: "provider_retry_exhausted",
    provider_invocations: 1,
    provider_invocation_limit: 1,
  });
});
