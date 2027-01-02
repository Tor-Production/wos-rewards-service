import { beforeEach, expect, it, vi } from "vitest";
import { createTelegramRestService } from "../src/telegram-rest/service";
import {
  delivery,
  diagnostics,
  first,
  ledger,
  resetRestFixture,
  setup,
  start,
  success,
} from "./support/telegram-rest";

beforeEach(resetRestFixture);

it.each([
  ["lost", "transport_failed", null],
  ["challenge", "challenge", 200],
  ["nested", "unexpected_schema", 200],
  ["extra", "unexpected_schema", 200],
  ["rate", "rate_limit", 429],
  ["oversized", "body_too_large", 200],
  ["rounded", "invalid_envelope", 200],
  ["unknown", "unexpected_schema", 200],
  ["invalid", "unknown_response", 200],
  ["redirect", "redirect", 307],
  ["truncated", "body_read_failed", 200],
  ["auth", "auth_or_challenge", 403],
] as const)(
  "holds %s after one POST, reports it and never retries",
  async (kind, reason, httpStatus) => {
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
      if (kind === "rounded")
        return new Response('{"code":1e-400,"msg":"SUCCESS","err_code":20000}');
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
    expect(await diagnostics()).toEqual([
      expect.objectContaining({
        attempt_id: job.attempt_id,
        reason,
        http_status: httpStatus,
        outcome: "unresolved",
      }),
    ]);
  },
);

it("records player confirmation independently of an unrecognized reply and keeps the hold", async () => {
  const f = await setup();
  const job = await f.ready();
  f.send.mockImplementationOnce(async () => {
    f.advance(607);
    return Response.json({ ...success, data: ["private"], unknown: "private" });
  });
  await f.service.consume(delivery(job));
  const observation = {
    attempt_id: job.attempt_id,
    reserved_ms: start + 2000,
    observed_ms: start + 2607,
    elapsed_ms: 607,
    phase: "validation",
    reason: "unexpected_schema",
    http_status: 200,
    api_code: 0,
    err_code: 20000,
    api_msg: "SUCCESS",
    outcome: "unresolved",
    player_confirmed_ms: null,
  };
  expect(await diagnostics()).toEqual([observation]);
  const confirm = (ms: number) =>
    ledger
      .prepare(
        "INSERT OR REPLACE INTO rest_player_confirmations(attempt_id,confirmed_ms) VALUES(?1,?2)",
      )
      .bind(job.attempt_id, ms)
      .run();
  await expect(confirm(start)).rejects.toThrow();
  await confirm(start + 9000);
  await expect(confirm(start + 9999)).rejects.toThrow();
  await expect(ledger.prepare("UPDATE rest_attempts SET reason='success'").run()).rejects.toThrow();
  f.advance(180000);
  const restarted = await createTelegramRestService(f.input);
  await restarted.consume(delivery(job));
  await restarted.scheduled();
  expect(await diagnostics()).toEqual([{ ...observation, player_confirmed_ms: start + 9000 }]);
  expect(f.send).toHaveBeenCalledOnce();
  expect(
    await ledger
      .prepare("SELECT reason_code FROM redemptions WHERE player_id=?1")
      .bind(first)
      .first("reason_code"),
  ).toBe("outcome_uncertain");
});

it("records consumer timeout with headers and cancels a stalled body", async () => {
  const f = await setup(4, 1);
  const job = await f.ready();
  const reading = Promise.withResolvers<void>();
  let cancelled = false;
  f.send.mockResolvedValueOnce(
    new Response(
      new ReadableStream<Uint8Array>(
        {
          pull() {
            reading.resolve();
          },
          cancel() {
            cancelled = true;
          },
        },
        { highWaterMark: 0 },
      ),
    ),
  );
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const pending = f.service.consume(delivery(job));
    await reading.promise;
    await vi.advanceTimersByTimeAsync(1000);
    await pending;
  } finally {
    vi.useRealTimers();
  }
  expect(cancelled).toBe(true);
  expect(await diagnostics()).toEqual([
    expect.objectContaining({
      phase: "body",
      reason: "timeout",
      http_status: 200,
      outcome: "unresolved",
    }),
  ]);
  await f.service.consume(delivery(job));
  expect(f.send).toHaveBeenCalledOnce();
});

it("prevents a signer from dispatching after the outer consumer timer wins", async () => {
  const f = await setup(4, 1);
  const job = await f.ready();
  const signing = Promise.withResolvers<void>();
  const signature = Promise.withResolvers<string>();
  f.input.client.sign.mockImplementationOnce(() => {
    signing.resolve();
    return signature.promise;
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const pending = f.service.consume(delivery(job));
    await signing.promise;
    // Resolve after the first (consumer) timer, before the provider timer.
    await vi.advanceTimersToNextTimerAsync();
    signature.resolve("a".repeat(32));
    await pending;
  } finally {
    vi.useRealTimers();
  }
  expect(f.send).not.toHaveBeenCalled();
  expect(await diagnostics()).toEqual([
    expect.objectContaining({
      phase: "signing",
      reason: "timeout",
      http_status: null,
      outcome: "unresolved",
    }),
  ]);
});

it("does not resubmit or leak database errors when diagnostics fail", async () => {
  const f = await setup();
  const job = await f.ready();
  await ledger
    .prepare(
      `CREATE TRIGGER fail_diagnostic BEFORE UPDATE OF phase ON rest_attempts
      BEGIN SELECT RAISE(ABORT, 'private diagnostic error'); END`,
    )
    .run();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await f.service.consume(delivery(job));
    expect(warn).toHaveBeenCalledExactlyOnceWith("rest_diagnostic_write_failed");
  } finally {
    warn.mockRestore();
  }
  await f.service.consume(delivery(job));
  expect(f.send).toHaveBeenCalledOnce();
  expect(await diagnostics()).toEqual([
    expect.objectContaining({
      phase: "reserved",
      reason: null,
      http_status: null,
      outcome: "success",
    }),
  ]);
});
