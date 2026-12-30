import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, expect, it, vi } from "vitest";
import { telegramChannel } from "../src/discovery/telegram-bridge";
import { RUNTIME_FOOTER } from "../src/operations/summary";
import { createRestSigner } from "../src/telegram-rest/provider";
import hosted from "../src/tdlib-live";
import { createTelegramRestService } from "../src/telegram-rest/service";
import { FIXTURE_NOW, RecordingQueue, seedCodes, seedPlayer, testConfig } from "./support/fixtures";

const registry = env.STAGING_DB;
const ledger = env.PHASE4_DB;
const start = FIXTURE_NOW.getTime();
const after = FIXTURE_NOW.toISOString().replace(".000Z", "Z");
const post = {
  chat_id: telegramChannel,
  message_id: "501",
  code: "MiXeD_21",
  published_at: new Date(start + 1000).toISOString(),
};
const first = "123456789",
  second = "987654321";
const success = { code: 0, msg: "SUCCESS", err_code: 20000, data: [] };
const received = { code: 1, msg: "RECEIVED", err_code: 40008 };
const delivery = (body: unknown) => ({ body, ack: vi.fn(), retry: vi.fn() });

async function grant(id: string, state: string, name: string) {
  await seedPlayer(registry, id, state, name);
  await ledger
    .prepare("INSERT INTO rest_grants(player_id,state) VALUES(?1,?2)")
    .bind(id, state)
    .run();
}
beforeEach(async () => {
  await reset();
  await applyD1Migrations(registry, env.TEST_MIGRATIONS);
  await applyD1Migrations(ledger, [...env.TEST_MIGRATIONS, ...env.TEST_REST_MIGRATIONS]);
  await grant(first, "123", "One @everyone");
  await grant(second, "234", "Two");
  await seedPlayer(registry, "111", "345", "Unapproved");
});

async function setup(limit = 4) {
  let t = start + 2000;
  const now = () => new Date(t);
  await ledger
    .prepare("INSERT INTO rest_window(singleton,starts_at,ends_ms,max_requests) VALUES(1,?1,?2,?3)")
    .bind(after, start + 3600000, limit)
    .run();
  const distribution = new RecordingQueue();
  const messages: { content: string; allowed_mentions: unknown; nonce: string }[] = [];
  const discord = vi.fn(async (request: Request) => {
    messages.push(await request.json());
    return Response.json({ id: "123456789" });
  });
  const send = vi.fn(async (_: Request) => Response.json(success));
  // Exercise the actual provider after D1 admission, without network access.
  const client = { sign: vi.fn(createRestSigner("synthetic-test-only")), send };
  const config = testConfig({ discordDeliveryEnabled: true });
  const input = { config, registry, ledger, after, distribution, now, client, discord };
  const service = await createTelegramRestService(input);
  async function ready() {
    expect(await service.acceptTelegram(post, after)).toBe("accepted");
    await service.scheduled();
    expect(distribution.bodies).toHaveLength(1);
    return distribution.bodies[0]!;
  }
  return {
    input,
    service,
    send,
    discord,
    distribution,
    messages,
    ready,
    advance: (ms = 60000) => {
      t += ms;
    },
  };
}

it("routes one fresh post to consenting registrations and one admin summary across restarts", async () => {
  const f = await setup();
  f.send
    .mockResolvedValueOnce(Response.json(success))
    .mockResolvedValueOnce(Response.json(received));
  const job = await f.ready();
  expect(job.player_id).toBe(first);
  const a = delivery(job);
  await f.service.consume(a);
  expect(a.ack).toHaveBeenCalledOnce();
  expect(f.send).toHaveBeenCalledOnce();
  await f.service.scheduled();
  const next = f.distribution.bodies[1]!;
  expect(next.player_id).toBe(second);
  const delayed = delivery(next);
  await f.service.consume(delayed);
  expect(delayed.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
  expect(f.send).toHaveBeenCalledOnce();
  f.advance();
  const restarted = await createTelegramRestService(f.input);
  await restarted.consume(delivery(job));
  await restarted.consume(delivery(next));
  await restarted.consume(delivery(next));
  for (let i = 0; i < 9; i++) await restarted.scheduled();
  expect(f.send).toHaveBeenCalledTimes(2);
  expect(f.input.client.sign).toHaveBeenCalledTimes(2);
  for (const [i, [req]] of f.send.mock.calls.entries()) {
    expect(req.url).toBe("https://wos-giftcode-api.centurygame.com/api/gift_code");
    expect(req.method).toBe("POST");
    expect(req.redirect).toBe("manual");
    const form = new URLSearchParams(await req.text());
    expect(form.get("cdk")).toBe(post.code);
    expect(form.get("fid")).toBe(i ? second : first);
    expect(form.get("kid")).toBe(i ? "234" : "123");
  }
  expect(f.discord).toHaveBeenCalledOnce();
  expect(f.discord.mock.calls[0]![0].url).toContain(f.input.config.discordMvpAdminChannelId);
  const report = f.messages[0]!;
  expect(report.allowed_mentions).toEqual({ parse: [] });
  expect(report.content).toContain("1 API success, 1 already redeemed");
  expect(report.content).toContain(post.code);
  expect(report.content).toContain("One \\@everyone");
  expect(report.content).not.toMatch(/Unapproved|MOCK|signature/);
  expect(report.content.split(RUNTIME_FOOTER)).toHaveLength(2);
  expect(await registry.prepare("SELECT 1 FROM redemptions").first()).toBeNull();
  expect(await registry.prepare("SELECT 1 FROM gift_codes").first()).toBeNull();
  expect(
    (await ledger.prepare("SELECT outcome FROM rest_attempts ORDER BY player_id").all()).results,
  ).toEqual([{ outcome: "success" }, { outcome: "already_redeemed" }]);
});

it("excludes historical, duplicate, edited, future and wrong-channel messages and freezes the roster", async () => {
  const f = await setup();
  for (const event of [
    { ...post, published_at: after },
    { ...post, published_at: new Date(start + 5000).toISOString() },
    { ...post, chat_id: "-123" },
    { ...post, extra: "bad" },
  ])
    expect(await f.service.acceptTelegram(event, after)).toBe("rejected");
  expect(await f.service.acceptTelegram(post, "")).toBe("unavailable");
  await seedCodes(registry, [{ code: "Old", status: "disabled" }]);
  expect(await f.service.acceptTelegram({ ...post, code: "Old" }, after)).toBe("duplicate");
  const results = await Promise.all([
    f.service.acceptTelegram(post, after),
    f.service.acceptTelegram(post, after),
  ]);
  expect(results.sort()).toEqual(["accepted", "duplicate"]);
  expect(await f.service.acceptTelegram({ ...post, code: "Edit" }, after)).toBe("duplicate");
  expect(await f.service.acceptTelegram({ ...post, message_id: "502" }, after)).toBe("duplicate");
  await grant("222", "234", "Late");
  expect(await ledger.prepare("SELECT expected_count FROM operations").first()).toEqual({
    expected_count: 2,
  });
  expect(f.send).not.toHaveBeenCalled();
});

it("requires the registered State by publication but permits later display name changes", async () => {
  const f = await setup();
  const late = new Date(start + 1500).toISOString();
  await registry
    .prepare("UPDATE players SET state_updated_at=?1,updated_at=?1 WHERE player_id=?2")
    .bind(late, first)
    .run();
  await registry
    .prepare("UPDATE players SET display_name='Renamed',updated_at=?1 WHERE player_id=?2")
    .bind(late, second)
    .run();
  const job = await f.ready();
  expect(job.player_id).toBe(second);
  expect(
    (await ledger.prepare("SELECT player_id FROM operation_players_snapshot").all()).results,
  ).toEqual([{ player_id: second }]);
});

it("does not start a request if the queue lease will expire during the timeout", async () => {
  const f = await setup();
  const job = await f.ready();
  const initial = f.input.now();
  const now = vi.fn(f.input.now).mockReturnValueOnce(initial).mockReturnValueOnce(initial);
  const service = await createTelegramRestService({
    ...f.input,
    now,
    config: { ...f.input.config, redemptionLeaseSeconds: 30, providerTimeoutSeconds: 29 },
  });
  // Service initialization and queue admission read the initial time. Claiming
  // the job consumes two seconds, leaving only 28s on the window lease.
  f.advance(2000);
  await service.consume(delivery(job));
  expect(f.send).not.toHaveBeenCalled();
  expect(await ledger.prepare("SELECT 1 FROM rest_attempts").first()).toBeNull();
});

it("requires a separate database, both REST capabilities and grants within budget", async () => {
  const f = await setup(1);
  await expect(createTelegramRestService({ ...f.input, ledger: registry })).rejects.toThrow();
  await expect(
    // @ts-expect-error JavaScript callers can omit the signer.
    createTelegramRestService({ ...f.input, client: { send: f.send } }),
  ).rejects.toThrow();
  await expect(
    // @ts-expect-error Missing transport must never fall back to global fetch.
    createTelegramRestService({ ...f.input, client: { sign: f.input.client.sign } }),
  ).rejects.toThrow();
  expect(await f.service.acceptTelegram(post, after)).toBe("rejected");
  expect(await ledger.prepare("SELECT 1 FROM operations").first()).toBeNull();
  expect(f.send).not.toHaveBeenCalled();
});

it("does not spend an attempt on a substituted job, changed registration or revoked grant", async () => {
  const f = await setup();
  const job = await f.ready();
  for (const patch of [{ code: "Forged" }, { player_id: second }, { attempt_id: "forged" }])
    await f.service.consume(delivery({ ...job, ...patch }));
  await registry.prepare("UPDATE players SET state='567' WHERE player_id=?1").bind(first).run();
  await f.service.consume(delivery(job));
  await f.service.scheduled();
  await ledger.prepare("UPDATE rest_grants SET revoked=1 WHERE player_id=?1").bind(second).run();
  await f.service.consume(delivery(f.distribution.bodies[1]));
  expect(f.send).not.toHaveBeenCalled();
  expect(await ledger.prepare("SELECT 1 FROM rest_attempts").first()).toBeNull();
});

it.each([
  "lost",
  "challenge",
  "nested",
  "extra",
  "rate",
  "oversized",
  "rounded",
  "unknown",
  "invalid",
  "redirect",
  "truncated",
  "auth",
])("holds %s after one POST, reports it and never retries", async (kind) => {
  const f = await setup();
  f.send.mockImplementation(async () => {
    if (kind === "lost") throw Error("lost response");
    if (kind === "challenge") return Response.json({ ...success, challenge: true });
    if (kind === "nested") return Response.json({ ...success, data: [{ challenge: true }] });
    if (kind === "extra") return Response.json({ ...success, action: "verify" });
    if (kind === "rate") return Response.json(success, { status: 429 });
    if (kind === "auth") return Response.json(success, { status: 403 });
    if (kind === "redirect")
      return Response.json(success, {
        status: 307,
        headers: { location: "https://redirect.invalid" },
      });
    if (kind === "truncated")
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(JSON.stringify(success)));
          },
          pull(controller) {
            controller.error(Error("lost response"));
          },
        }),
      );
    if (kind === "oversized") return new Response(JSON.stringify(success).padEnd(17000));
    if (kind === "rounded") return new Response('{"code":1e-400,"msg":"SUCCESS","err_code":20000}');
    if (kind === "invalid")
      return Response.json({ code: 1, msg: "CDK NOT FOUND", err_code: 40014 });
    return Response.json({ msg: "other" });
  });
  const job = await f.ready();
  await Promise.all([f.service.consume(delivery(job)), f.service.consume(delivery(job))]);
  f.advance(180000);
  const restarted = await createTelegramRestService(f.input);
  await restarted.consume(delivery(job));
  for (let i = 0; i < 9; i++) await restarted.scheduled();
  expect(f.send).toHaveBeenCalledOnce();
  expect(await ledger.prepare("SELECT outcome FROM rest_attempts").first()).toEqual({
    outcome: "unresolved",
  });
  expect(f.discord).toHaveBeenCalledOnce();
  expect(f.messages[0]?.content).toContain("1 needs verification, 1 unfinished");
  expect(f.messages[0]?.content).not.toContain("lost response");
});

it("a repeated roster import cannot reinstate a revoked grant for queued work", async () => {
  const f = await setup();
  const job = await f.ready();
  await ledger.prepare("UPDATE rest_grants SET revoked=1 WHERE player_id=?1").bind(first).run();
  await expect(
    ledger
      .prepare("INSERT OR REPLACE INTO rest_grants(player_id,state) VALUES(?1,'123')")
      .bind(first)
      .run(),
  ).rejects.toThrow();
  await f.service.consume(delivery(job));
  expect(f.send).not.toHaveBeenCalled();
});

it("keeps the reservation across a signer failure, restart and redelivery", async () => {
  const f = await setup();
  const job = await f.ready();
  f.input.client.sign.mockRejectedValueOnce(Error("synthetic failure"));
  await f.service.consume(delivery(job));
  const restarted = await createTelegramRestService(f.input);
  f.advance(180000);
  await restarted.consume(delivery(job));
  for (let i = 0; i < 9; i++) await restarted.scheduled();
  expect(f.input.client.sign).toHaveBeenCalledOnce();
  expect(f.send).not.toHaveBeenCalled();
  expect(await ledger.prepare("SELECT outcome FROM rest_attempts").first()).toEqual({
    outcome: "unresolved",
  });
  expect(f.messages[0]?.content).toContain("1 needs verification, 1 unfinished");
  expect(f.messages[0]?.content).not.toContain("synthetic failure");
});

it("cannot replace an unresolved reservation with a fabricated successful result", async () => {
  const f = await setup();
  f.send.mockRejectedValueOnce(Error("lost reply"));
  await f.service.consume(delivery(await f.ready()));
  await expect(
    ledger
      .prepare(
        `INSERT OR REPLACE INTO rest_attempts
      (player_id,code,operation_id,reserved_ms,completed_ms,outcome)
      SELECT player_id,code,operation_id,reserved_ms,reserved_ms,'success' FROM rest_attempts`,
      )
      .run(),
  ).rejects.toThrow();
  expect(await ledger.prepare("SELECT outcome FROM rest_attempts").first()).toEqual({
    outcome: "unresolved",
  });
});

it("a hard stop prevents queued work, admission and rearming", async () => {
  const f = await setup();
  const job = await f.ready();
  await ledger.prepare("UPDATE rest_window SET stopped=1").run();
  await f.service.consume(delivery(job));
  expect(
    await f.service.acceptTelegram({ ...post, code: "Another", message_id: "502" }, after),
  ).toBe("rejected");
  await expect(ledger.prepare("UPDATE rest_window SET stopped=0").run()).rejects.toThrow();
  expect(f.send).not.toHaveBeenCalled();
});

it("accepts a forwarded hosted job through the existing private binding and acknowledges its replay", async () => {
  const f = await setup();
  const finishBridge = vi.fn();
  const binding = {
    TDLIB_SOURCE_ENABLED: "true",
    TDLIB_CHANNEL_ID: telegramChannel,
    TDLIB_INGEST_SECRET: "synthetic-fixture-only".repeat(2),
    TDLIB_BRIDGE_AFTER: after,
    PRIMARY_STAGING: f.service,
    LIVE_INBOX: { getByName: () => ({ redeem: async () => "forward", finishBridge }) },
  } as unknown as Parameters<typeof hosted.queue>[1];
  const send = async () => {
    const item = delivery({ event: post, after });
    await hosted.queue(
      {
        queue: "wos-rewards-tdlib-live-jobs",
        messages: [item],
      } as unknown as MessageBatch<unknown>,
      binding,
    );
    expect(item.ack).toHaveBeenCalledOnce();
    expect(item.retry).not.toHaveBeenCalled();
  };
  await send();
  await send();
  expect(finishBridge.mock.calls).toEqual([
    [post.code, after, "accepted"],
    [post.code, after, "duplicate"],
  ]);
  await f.service.scheduled();
  await f.service.consume(delivery(f.distribution.bodies[0]));
  f.advance();
  await f.service.scheduled();
  await f.service.consume(delivery(f.distribution.bodies[1]));
  for (let i = 0; i < 8; i++) await f.service.scheduled();
  expect(f.send).toHaveBeenCalledTimes(2);
  expect(f.discord).toHaveBeenCalledOnce();
});

it("seals a crash after reservation separately from an unsent player and refuses new codes", async () => {
  const f = await setup();
  const job = await f.ready();
  await ledger.batch([
    ledger
      .prepare("UPDATE operation_items SET status='in_progress' WHERE player_id=?1")
      .bind(first),
    ledger
      .prepare(
        "INSERT INTO rest_attempts(player_id,code,operation_id,reserved_ms) VALUES(?1,?2,?3,?4)",
      )
      .bind(first, job.code, job.operation_id, start + 2000),
    ledger.prepare("UPDATE rest_window SET lease='lost',lease_until_ms=?1").bind(start + 120000),
  ]);
  f.advance(180000);
  const restarted = await createTelegramRestService(f.input);
  expect(await restarted.acceptTelegram({ ...post, code: "Later", message_id: "999" }, after)).toBe(
    "rejected",
  );
  await restarted.consume(delivery(job));
  for (let i = 0; i < 9; i++) await restarted.scheduled();
  expect(f.send).not.toHaveBeenCalled();
  expect(f.messages[0]?.content).toContain("1 needs verification, 1 unfinished");
  expect(f.messages[0]?.content).toContain("One \\@everyone — verification needed");
  expect(f.messages[0]?.content).toContain("Two — unfinished");
});

it("rejects a short budget without partial fanout and cannot move an enrolled State", async () => {
  const f = await setup(2);
  await f.ready();
  expect(await f.service.acceptTelegram({ ...post, code: "Other", message_id: "503" }, after)).toBe(
    "rejected",
  );
  await expect(ledger.prepare("UPDATE rest_grants SET state='333'").run()).rejects.toThrow();
  expect((await ledger.prepare("SELECT code FROM gift_codes").all()).results).toEqual([
    { code: post.code },
  ]);
});

it("waits a full minute after a completed response, including across a restart", async () => {
  const f = await setup();
  f.send.mockImplementationOnce(async () => {
    f.advance(5000);
    return Response.json(success);
  });
  await f.service.consume(delivery(await f.ready()));
  await f.service.scheduled();
  const next = f.distribution.bodies[1]!;
  const restarted = await createTelegramRestService(f.input);
  f.advance(59999);
  await restarted.consume(delivery(next));
  expect(f.send).toHaveBeenCalledOnce();
  f.advance(1);
  await restarted.consume(delivery(next));
  expect(f.send).toHaveBeenCalledTimes(2);
});

it("does not send a queued item after expiry or reuse the spent scope", async () => {
  const f = await setup();
  const job = await f.ready();
  f.advance(3600000);
  await f.service.consume(delivery(job));
  await expect(
    ledger.prepare("UPDATE rest_window SET ends_ms=ends_ms+3600000").run(),
  ).rejects.toThrow();
  expect(f.send).not.toHaveBeenCalled();
});

it("acknowledges queued players after an unresolved request, including after a frozen report", async () => {
  const f = await setup();
  const job = await f.ready();
  await f.service.scheduled();
  const next = f.distribution.bodies[1]!;
  expect(next.player_id).toBe(second);
  f.send.mockRejectedValueOnce(Error("lost response"));
  await f.service.consume(delivery(job));
  for (const ticks of [0, 9]) {
    for (let i = 0; i < ticks; i++) await f.service.scheduled();
    const queued = delivery(next);
    await f.service.consume(queued);
    expect(queued.ack).toHaveBeenCalledOnce();
    expect(queued.retry).not.toHaveBeenCalled();
  }
  expect(f.messages[0]?.content).toContain("1 needs verification, 1 unfinished");
  expect(f.send).toHaveBeenCalledOnce();
});

it("requires enough time for the provider to finish before freezing the operation", async () => {
  const f = await setup();
  const job = await f.ready();
  const deadline = new Date(f.input.now().getTime() + f.input.config.providerTimeoutSeconds * 1000);
  await ledger.prepare("UPDATE operations SET deadline_at=?1").bind(deadline.toISOString()).run();
  await f.service.consume(delivery(job));
  expect(f.send).not.toHaveBeenCalled();
  expect(await ledger.prepare("SELECT 1 FROM rest_attempts").first()).toBeNull();
});

it("distributes two successive codes independently and produces one report per code", async () => {
  const f = await setup(4);
  const next = { ...post, message_id: "502", code: "Next_21" };
  for (const [index, event] of [post, next].entries()) {
    const service = await createTelegramRestService(f.input);
    expect(await service.acceptTelegram(event, after)).toBe("accepted");
    for (const player of [first, second]) {
      await service.scheduled();
      const job = f.distribution.bodies.at(-1)!;
      expect([job.code, job.player_id]).toEqual([event.code, player]);
      await service.consume(delivery(job));
      await service.consume(delivery(job));
      f.advance();
    }
    for (let i = 0; i < 9; i++) await service.scheduled();
    expect(await service.acceptTelegram(event, after)).toBe("duplicate");
    expect(f.messages).toHaveLength(index + 1);
    expect(f.messages[index]?.content).toContain(event.code);
    expect(f.messages[index]?.content).toContain("2 API successes");
  }
  expect(f.send).toHaveBeenCalledTimes(4);
  expect(f.messages[0]!.nonce).not.toBe(f.messages[1]!.nonce);
});
