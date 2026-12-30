import { expect, it, vi } from "vitest";
import { createReservedRestProvider, createRestSigner } from "../src/telegram-rest/provider";

const player = { playerId: "123456789", state: "234" };
const code = "MiXeD_21";
const key = `redeem:v1:${player.playerId}:${code}`;
const start = 1_800_000_000_876;
const uncertain = { outcome: "uncertain", reasonCode: "outcome_uncertain" };

function setup(duration = 10_000) {
  let time = start;
  const sign = vi.fn(async (_canonical: string) => "a".repeat(32));
  const send = vi.fn(async (_request: Request) =>
    Response.json({ code: 0, msg: "SUCCESS", err_code: 20000, data: [] }),
  );
  const provider = createReservedRestProvider(
    { sign, send },
    { ...player, code, deadlineMs: start + duration, now: () => new Date(time) },
  );
  return {
    sign,
    send,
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
  expect(f.send).not.toHaveBeenCalled();
});

it("aborts a stalled response body at the deadline and never resubmits", async () => {
  const f = setup(25);
  const stream = new ReadableStream<Uint8Array>();
  f.send.mockResolvedValueOnce(new Response(stream));
  expect(await f.redeem()).toEqual(uncertain);
  expect(f.send.mock.calls[0]![0].signal.aborted).toBe(true);
  expect(await f.redeem()).toEqual(uncertain);
  expect(f.send).toHaveBeenCalledOnce();
});

it("accepts only the recorded received spelling variants and exact success text", async () => {
  for (const msg of ["RECEIVED", "RECEIVED."]) {
    const f = setup();
    f.send.mockResolvedValueOnce(Response.json({ code: 1, msg, err_code: 40008 }));
    expect(await f.redeem()).toEqual({ outcome: "already_redeemed" });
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
});
