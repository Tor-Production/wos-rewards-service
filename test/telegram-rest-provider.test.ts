import { expect, it, vi } from "vitest";
import type { RestObservation } from "../src/telegram-rest/diagnostics";
import { createReservedRestProvider, createRestSigner } from "../src/telegram-rest/provider";

const player = { playerId: "123456789", state: "234" };
const code = "MiXeD_21";
const key = `redeem:v1:${player.playerId}:${code}`;
const start = 1_800_000_000_876;
const uncertain = { outcome: "uncertain", reasonCode: "outcome_uncertain" };

function setup(duration = 10_000) {
  let time = start;
  const observations: RestObservation[] = [];
  const observe = vi.fn((event: RestObservation) => {
    observations.push(event);
  });
  const sign = vi.fn(async (_canonical: string) => "a".repeat(32));
  const send = vi.fn(async (_request: Request) =>
    Response.json({ code: 0, msg: "SUCCESS", err_code: 20000, data: [] }),
  );
  const provider = createReservedRestProvider(
    { sign, send },
    { ...player, code, deadlineMs: start + duration, now: () => new Date(time), observe },
  );
  return {
    sign,
    send,
    observe,
    observations,
    provider,
    redeem: () => provider.redeem(player, code, key),
    expire: () => {
      time = start + duration;
    },
  };
}

it("signs the reserved pair once and sends only the observed POST fields", async () => {
  const f = setup();
  f.sign.mockImplementation(createRestSigner("synthetic-21"));
  const [first, second] = await Promise.all([f.redeem(), f.redeem()]);
  expect(first).toEqual({ outcome: "success" });
  expect(second).toEqual(uncertain);
  expect(await f.redeem()).toEqual(uncertain);
  expect(f.sign).toHaveBeenCalledOnce();
  expect(f.send).toHaveBeenCalledOnce();
  expect(f.observations).toEqual([
    { phase: "signing" },
    { phase: "transport" },
    { phase: "body", httpStatus: 200 },
    { phase: "validation", reason: "success", code: 0, errCode: 20000, msg: "SUCCESS" },
  ]);
  const [request] = f.send.mock.calls[0]!;
  expect(request.url).toBe("https://wos-giftcode-api.centurygame.com/api/gift_code");
  expect(request.method).toBe("POST");
  expect(request.redirect).toBe("manual");
  expect(request.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
  expect(request.headers.has("authorization")).toBe(false);
  expect(request.headers.has("cookie")).toBe(false);
  // Independent digest from Node crypto over the §17 canonical fields plus the synthetic suffix.
  expect(await request.text()).toBe(
    "sign=80f45055bd31c3808722f02c3eb64436&fid=123456789&cdk=MiXeD_21&kid=234&time=1800000000",
  );
});

it("refuses substitutions even with a matching idempotency key", async () => {
  for (const [target, gift, identity] of [
    [{ ...player, playerId: "456" }, code, `redeem:v1:456:${code}`],
    [{ ...player, state: "345" }, code, key],
    [player, "mixed_21", `redeem:v1:${player.playerId}:mixed_21`],
    [player, code, "wrong-key"],
  ] as const) {
    const f = setup();
    expect(await f.provider.redeem(target, gift, identity)).toEqual(uncertain);
    expect(f.observations).toEqual([{ phase: "reserved", reason: "invalid_scope" }]);
    expect(f.sign).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  }
});

it.each([0, 60_001, NaN])("rejects an invalid deadline offset of %s ms", async (duration) => {
  const f = setup(duration);
  expect(await f.redeem()).toEqual(uncertain);
  expect(f.send).not.toHaveBeenCalled();
});

it.each(["invalid", "late", "throw"])("rejects a %s signer result without a POST", async (kind) => {
  const f = setup();
  f.sign.mockImplementation(async () => {
    if (kind === "throw") throw new Error("synthetic failure");
    if (kind === "invalid") return "bad";
    f.expire();
    return "a".repeat(32);
  });
  expect(await f.redeem()).toEqual(uncertain);
  expect(f.observations).toEqual([
    { phase: "signing" },
    { phase: "signing", reason: kind === "late" ? "timeout" : "signing_failed" },
  ]);
  expect(f.send).not.toHaveBeenCalled();
});

it("aborts a stalled response body at the deadline and never resubmits", async () => {
  const f = setup(25);
  const stream = new ReadableStream<Uint8Array>();
  f.send.mockResolvedValueOnce(new Response(stream));
  expect(await f.redeem()).toEqual(uncertain);
  expect(f.send.mock.calls[0]![0].signal.aborted).toBe(true);
  expect(f.observations.slice(-2)).toEqual([
    { phase: "body", httpStatus: 200 },
    { phase: "body", reason: "timeout" },
  ]);
  expect(await f.redeem()).toEqual(uncertain);
  expect(f.send).toHaveBeenCalledOnce();
});

it("accepts only the recorded received spelling variants and exact success text", async () => {
  for (const msg of ["RECEIVED", "RECEIVED."]) {
    const f = setup();
    f.send.mockResolvedValueOnce(Response.json({ code: 1, msg, err_code: 40008 }));
    expect(await f.redeem()).toEqual({ outcome: "already_redeemed" });
    expect(f.observations.at(-1)).toEqual({
      phase: "validation",
      reason: "already_redeemed",
      code: 1,
      errCode: 40008,
      msg: "RECEIVED",
    });
  }
  const f = setup();
  f.send.mockResolvedValueOnce(Response.json({ code: 0, msg: "SUCCESS...", err_code: 20000 }));
  expect(await f.redeem()).toEqual(uncertain);
});

it("does not dispatch when a pending signer resolves after cancellation", async () => {
  const f = setup(25);
  const pending = Promise.withResolvers<string>();
  f.sign.mockImplementationOnce(() => pending.promise);
  expect(await f.redeem()).toEqual(uncertain);
  pending.resolve("a".repeat(32));
  await pending.promise;
  await Promise.resolve();
  expect(f.send).not.toHaveBeenCalled();
  expect(f.observations.at(-1)).toEqual({ phase: "signing", reason: "timeout" });
});

it.each([
  [302, "redirect"],
  [403, "auth_or_challenge"],
  [429, "rate_limit"],
  [503, "http_unresolved"],
] as const)(
  "retains HTTP %i without accepting or recording a response body",
  async (status, reason) => {
    const f = setup();
    f.send.mockResolvedValueOnce(new Response(null, { status }));
    expect(await f.redeem()).toEqual(uncertain);
    expect(f.observations.slice(-2)).toEqual([
      { phase: "body", httpStatus: status },
      { phase: "body", reason },
    ]);
    expect(f.send).toHaveBeenCalledOnce();
  },
);

it("does not persist a synthetic network error as an HTTP status", async () => {
  const f = setup();
  const response = Object.defineProperty(new Response(null), "status", { value: 0 });
  f.send.mockResolvedValueOnce(response);
  expect(await f.redeem()).toEqual(uncertain);
  expect(f.observations.at(-1)).toEqual({ phase: "transport", reason: "transport_failed" });
});

it("distinguishes a lost reply from a broken body without leaking native errors", async () => {
  const lost = setup();
  lost.send.mockRejectedValueOnce(new Error("private URL"));
  expect(await lost.redeem()).toEqual(uncertain);
  expect(lost.observations).toEqual([
    { phase: "signing" },
    { phase: "transport" },
    { phase: "transport", reason: "transport_failed" },
  ]);
  const broken = setup();
  broken.send.mockResolvedValueOnce(
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error("private payload"));
        },
      }),
    ),
  );
  expect(await broken.redeem()).toEqual(uncertain);
  expect(broken.observations.slice(-2)).toEqual([
    { phase: "body", httpStatus: 200 },
    { phase: "body", reason: "body_read_failed" },
  ]);
});

it.each([
  ["missing_body", "body", null],
  ["body_too_large", "body", "x".repeat(16385)],
  ["invalid_envelope", "validation", "not JSON"],
  ["invalid_envelope", "validation", '{"code":1,"code":0,"err_code":20000,"msg":"SUCCESS"}'],
] as const)("classifies a response failure as %s (case %#)", async (reason, phase, body) => {
  const f = setup();
  f.send.mockResolvedValueOnce(new Response(body));
  expect(await f.redeem()).toEqual(uncertain);
  expect(f.observations.at(-1)).toEqual({ phase, reason });
});

it("retains safe fields when additional data invalidates a success envelope", async () => {
  const f = setup();
  f.send.mockResolvedValueOnce(
    Response.json({
      code: 0,
      err_code: 20000,
      msg: "SUCCESS",
      data: ["sensitive"],
      extra: "private",
    }),
  );
  expect(await f.redeem()).toEqual(uncertain);
  expect(f.observations.at(-1)).toEqual({
    phase: "validation",
    reason: "unexpected_schema",
    code: 0,
    errCode: 20000,
    msg: "SUCCESS",
  });
});

it.each([
  ["private response", "unknown_response"],
  ["captcha with private contents", "challenge"],
] as const)(
  "redacts unexpected messages and oversized numeric fields (%s)",
  async (msg, reason) => {
    const f = setup();
    f.send.mockResolvedValueOnce(Response.json({ code: 123456789, err_code: 123456789, msg }));
    expect(await f.redeem()).toEqual(uncertain);
    expect(f.observations.at(-1)).toEqual({ phase: "validation", reason });
  },
);

it("never lets a late transport overwrite the timeout", async () => {
  const f = setup(25);
  const pending = Promise.withResolvers<Response>();
  f.send.mockImplementationOnce(() => pending.promise);
  expect(await f.redeem()).toEqual(uncertain);
  pending.resolve(Response.json({ code: 0, msg: "SUCCESS", err_code: 20000 }));
  await pending.promise;
  await Promise.resolve();
  expect(f.observations).toEqual([
    { phase: "signing" },
    { phase: "transport" },
    { phase: "transport", reason: "timeout" },
  ]);
  expect(f.send).toHaveBeenCalledOnce();
});

it("preserves single-use confirmation if an observer throws", async () => {
  const f = setup();
  f.observe.mockImplementation(() => {
    throw new Error("write unavailable");
  });
  expect(await f.redeem()).toEqual({ outcome: "success" });
  expect(await f.redeem()).toEqual(uncertain);
  expect(f.send).toHaveBeenCalledOnce();
});
