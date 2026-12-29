import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { WhiteoutProvider } from "../../src/domain/whiteout-provider.js";
import { ExperimentalWhiteoutProvider, REFERENCE, type WireRequest } from "../task12/probe.js";
import { deterministicUuid } from "../../src/ingest/identity.js";
import { oneShot, type SingleSubmissionProvider } from "./guard.js";
import { after, channel, selectFirst } from "./selection.js";
import { supervisedForm } from "./form.js";

const owner = {
  reference: "wos-69",
  playerId: "123456789",
  state: "123",
  maxSubmissions: 1,
  automaticRetries: 0,
};
const published = "2026-12-28T12:00:00Z";
const now = Date.parse(published) + 60_000;
const clock = () => now;
const first = { chat_id: channel, message_id: "9", published_at: published, code: "Mixed_69" };
const second = { ...first, message_id: "10", code: "SECOND" };
const firstOperation = await deterministicUuid("distribution:" + first.code);
const secondOperation = await deterministicUuid("distribution:" + second.code);
const receipt = (event: typeof first) => {
  const operation = event.code === first.code ? firstOperation : secondOperation;
  return {
    ...event,
    status: "accepted",
    event_id: `tdlib:${event.chat_id}:${event.message_id}`,
    operation_id: operation,
    matched_operation_id: operation,
  };
};
function review() {
  return {
    from: after,
    through: "2026-12-28T12:01:00Z",
    complete: true,
    originalValid: true,
    first: { ...first },
    receipts: [receipt(second), receipt(first)],
  };
}
let dir: string;
const file = (name: string) => join(dir, name + ".json");
const write = (name: string, value: unknown) => writeFileSync(file(name), JSON.stringify(value));
const policy = { scope: "wos-69", maxRequests: 1, automaticRetries: 0, redirect: "error" } as const;
const provider = () => ({
  ...policy,
  redeem: vi.fn<WhiteoutProvider["redeem"]>().mockResolvedValue({ outcome: "success" }),
});
function writeOwner(value: typeof owner) {
  write("owner", value);
  writeFileSync(
    join(dir, "owner.sha256"),
    createHash("sha256").update(JSON.stringify(value)).digest("hex"),
  );
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wos-69-test-"));
  writeOwner(owner);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// The outer guard also holds retryable and permanent responses. Check the provider
// directly so it cannot claim non-application or replay safety for a limit message.
it.each(["Claim limit reached, unable to claim.", "unknown", "success", ""])(
  "classifies the unconfirmed form observation %j as uncertain",
  async (observation) => {
    const form = supervisedForm(async () => observation);
    await expect(form.redeem(owner, first.code, "fixture")).resolves.toEqual({
      outcome: "uncertain",
      reasonCode: "outcome_uncertain",
    });
  },
);

it.each([
  ["form_success", "success"],
  ["form_already_redeemed", "already_redeemed"],
  ["success", "verification_required"],
  ["unknown", "verification_required"],
  ["Claim limit reached, unable to claim.", "verification_required"],
  ["", "verification_required"],
  ["timeout", "verification_required"],
])(
  "records one supervised form observation %j after the durable claim",
  async (value, expected) => {
    const guard = oneShot(dir);
    guard.select(review(), now);
    const observe = vi.fn(async () => {
      if (value === "timeout") throw new Error("timeout");
      return value;
    });
    const form = supervisedForm(observe);
    await expect(guard.submit(review(), form, clock)).resolves.toBe(expected);
    expect(guard.status()).toBe("closed");
    expect(JSON.parse(readFileSync(file("result"), "utf8")).outcome).toBe(expected);
    await expect(oneShot(dir).submit(review(), form, clock)).rejects.toThrow();
    expect(observe).toHaveBeenCalledOnce();
  },
);

it("claims before the form prompt and never prompts on stale evidence", async () => {
  const guard = oneShot(dir);
  guard.select(review(), now);
  const observe = vi.fn(async () => (existsSync(file("attempt")) ? "form_success" : "unknown"));
  const form = supervisedForm(observe);
  await expect(guard.submit(review(), form, () => now + 300_000)).rejects.toThrow();
  expect(observe).not.toHaveBeenCalled();
  await expect(guard.submit(review(), form, clock)).resolves.toBe("success");
  expect(observe).toHaveBeenCalledOnce();
});

it("detects private account changes before selection", () => {
  write("owner", { ...owner, playerId: "777" });
  expect(() => oneShot(dir).status()).toThrow();
  expect(() => oneShot(dir).select(review(), now)).toThrow();
  expect(existsSync(file("candidate"))).toBe(false);
});

it("does not report a torn or mismatched candidate as locked", () => {
  const guard = oneShot(dir);
  guard.select(review(), now);
  vi.useFakeTimers();
  try {
    vi.setSystemTime(now);
    expect(guard.status()).toBe("candidate_locked");
    const candidate = JSON.parse(readFileSync(file("candidate"), "utf8"));
    write("candidate", { ...candidate, player: { ...candidate.player, state: "999" } });
    expect(() => guard.status()).toThrow();
    writeFileSync(file("candidate"), "");
    expect(() => guard.status()).toThrow();
  } finally {
    vi.useRealTimers();
  }
});

it("a stop during final validation prevents dispatch without reopening the claim", async () => {
  const guard = oneShot(dir),
    service = provider();
  guard.select(review(), now);
  let calls = 0;
  const stopDuringValidation = () => {
    if (++calls === 3) write("stop", {});
    return now;
  };
  await expect(guard.submit(review(), service, stopDuringValidation)).resolves.toBe(
    "verification_required",
  );
  expect(service.redeem).not.toHaveBeenCalled();
  expect(existsSync(file("attempt"))).toBe(true);
});

it("uses publication order, then numeric raw ID, even when delivery order differs", () => {
  const evidence = review();
  evidence.receipts.unshift(
    receipt({ ...first, message_id: "11", published_at: "2026-12-28T12:00:01Z", code: "THIRD" }),
  );
  expect(selectFirst(evidence, now)).toEqual({
    messageId: "9",
    code: "Mixed_69",
    published: Date.parse(published),
    operationId: firstOperation,
  });
});
it("ignores only known historical repeats in front of the independently confirmed first post", () => {
  const evidence = review();
  evidence.receipts.push({
    ...receipt({ ...first, message_id: "7", code: "HappyXmas26" }),
    status: "duplicate_code",
    operation_id: "",
  });
  expect(selectFirst(evidence, now).code).toBe(first.code);
});

it.each([
  ["history gap", { complete: false }],
  ["unverified original", { originalValid: false }],
  ["moved baseline", { from: published }],
  ["stale review", { through: published }],
  ["future review", { through: "2026-12-28T12:01:01Z" }],
  ["empty receipt list", { receipts: [] }],
  ["post mismatch", { first: second }],
  ["case changed", { first: { ...first, code: "mixed_69" } }],
  [
    "stale code",
    { first: { ...first, code: "Winter26" }, receipts: [receipt({ ...first, code: "Winter26" })] },
  ],
  [
    "pending earlier delivery",
    { receipts: [{ ...receipt(first), status: "pending" }, receipt(second)] },
  ],
  [
    "ambiguous duplicate",
    { receipts: [{ ...receipt(first), status: "duplicate_code" }, receipt(second)] },
  ],
  ["missing operation", { receipts: [{ ...receipt(first), operation_id: null }] }],
  ["missing event identity", { receipts: [{ ...receipt(first), event_id: undefined }] }],
  [
    "wrong message identity",
    { receipts: [{ ...receipt(first), event_id: receipt(second).event_id }] },
  ],
  [
    "no provenance for earlier post",
    { receipts: [{ ...receipt(first), matched_operation_id: null }, receipt(second)] },
  ],
  ["another operation", { receipts: [{ ...receipt(first), operation_id: secondOperation }] }],
  [
    "blank operation IDs",
    { receipts: [{ ...receipt(first), operation_id: " ", matched_operation_id: " " }] },
  ],
  ["same ID twice", { receipts: [receipt(first), receipt(first)] }],
  ["unrelated channel", { receipts: [receipt({ ...first, chat_id: "-1001" })] }],
  ["unsafe ID", { receipts: [receipt({ ...first, message_id: "9007199254740992" })] }],
  ["baseline time", { receipts: [receipt({ ...first, published_at: after })] }],
  ["malformed time", { receipts: [receipt({ ...first, published_at: "2026-02-31T12:00:00Z" })] }],
  ["invalid code", { receipts: [receipt({ ...first, code: "x\nY" })] }],
] as const)("blocks %s without fixing a substitute", (name, change) => {
  const guard = oneShot(dir);
  expect(() =>
    guard.select({ ...review(), ...change }, name === "stale review" ? now + 300_000 : now),
  ).toThrow();
  expect(guard.status()).toBe("waiting_for_first_code");
});
it("keeps an expired first post from being replaced by the next valid one", () => {
  const later = now + 48 * 3600_000;
  const evidence = {
    ...review(),
    through: "2026-12-30T12:01:00Z",
    receipts: [receipt(first), receipt({ ...second, published_at: "2026-12-30T12:00:00Z" })],
  };
  expect(() => selectFirst(evidence, later)).toThrow();
  expect(() => selectFirst({ ...evidence, first: evidence.receipts[1] }, later)).toThrow();
});
it("requires a durable selection, binds the owner and rejects a different first event on recheck", async () => {
  const guard = oneShot(dir),
    service = provider();
  await expect(guard.submit(review(), service, clock)).rejects.toThrow();
  guard.select(review(), now);
  guard.select(review(), now);
  const another = { ...review(), first: second, receipts: [receipt(second)] };
  expect(() => oneShot(dir).select(another, now)).toThrow();
  await expect(guard.submit(another, service, clock)).rejects.toThrow();
  const changedOperation = {
    ...review(),
    receipts: [
      { ...receipt(first), operation_id: secondOperation, matched_operation_id: secondOperation },
    ],
  };
  await expect(guard.submit(changedOperation, service, clock)).rejects.toThrow();
  for (const change of [
    { playerId: "777" },
    { state: "222" },
    { automaticRetries: 1 },
    { maxSubmissions: 2 },
  ]) {
    // Keep the checksum valid so these assertions exercise the actual policy and target.
    writeOwner({ ...owner, ...change });
    await expect(guard.submit(review(), service, clock)).rejects.toThrow();
  }
  expect(service.redeem).not.toHaveBeenCalled();
  expect(existsSync(file("attempt"))).toBe(false);
});
it.each([
  {},
  { ...policy, scope: "another" },
  { ...policy, maxRequests: 2 },
  { ...policy, automaticRetries: 1 },
  { ...policy, redirect: "follow" },
])("rejects an unscoped or unsafe provider before consuming the budget %j", async (options) => {
  const guard = oneShot(dir);
  guard.select(review(), now);
  const service = { ...options, redeem: vi.fn<WhiteoutProvider["redeem"]>() };
  // @ts-expect-error Exercise the same boundary for untyped JavaScript callers.
  await expect(guard.submit(review(), service, clock)).rejects.toThrow();
  expect(service.redeem).not.toHaveBeenCalled();
  expect(existsSync(file("attempt"))).toBe(false);
});
it.each(["success", "already_redeemed"] as const)(
  "never records a wrapped mock %s as an in-game result",
  async (outcome) => {
    const guard = oneShot(dir),
      service = provider();
    guard.select(review(), now);
    service.redeem.mockResolvedValueOnce({ outcome, providerReceipt: "mock-receipt:synthetic" });
    await expect(guard.submit(review(), service, clock)).resolves.toBe("verification_required");
    expect(JSON.parse(readFileSync(file("result"), "utf8")).outcome).toBe("verification_required");
    await expect(guard.submit(review(), service, clock)).rejects.toThrow();
    expect(service.redeem).toHaveBeenCalledOnce();
  },
);
it.each(["attempt", "stop", "result", "candidate"])(
  "fails closed on a pre-existing or torn %s file",
  async (name) => {
    const guard = oneShot(dir),
      service = provider();
    guard.select(review(), now);
    writeFileSync(file(name), "");
    await expect(guard.submit(review(), service, clock)).rejects.toThrow();
    expect(service.redeem).not.toHaveBeenCalled();
  },
);
it("commits before dispatch and blocks overlapping and restarted invocations", async () => {
  const guard = oneShot(dir),
    service = provider();
  guard.select(review(), now);
  let finish!: () => void;
  service.redeem.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ outcome: "success", providerReceipt: "private-fixture" });
      }),
  );
  const pending = guard.submit(review(), service, clock);
  expect(JSON.parse(readFileSync(file("attempt"), "utf8"))).toMatchObject({ budgetConsumed: true });
  const competitor = provider();
  await expect(oneShot(dir).submit(review(), competitor, clock)).rejects.toThrow();
  finish();
  expect(await pending).toBe("success");
  await expect(oneShot(dir).submit(review(), competitor, clock)).rejects.toThrow();
  expect(service.redeem).toHaveBeenCalledExactlyOnceWith(
    { playerId: owner.playerId, state: owner.state },
    first.code,
    "redeem:v1:123456789:Mixed_69",
  );
  expect(competitor.redeem).not.toHaveBeenCalled();
  expect(readFileSync(file("result"), "utf8")).not.toMatch(/private-fixture|Mixed_69|123456789/);
});
it.each(["retryable", "uncertain", "permanent", "throw", "already_redeemed"] as const)(
  "never resubmits after %s",
  async (outcome) => {
    const guard = oneShot(dir),
      service = provider();
    guard.select(review(), now);
    if (outcome === "throw")
      service.redeem.mockRejectedValueOnce(new Error("fixture private failure"));
    else if (outcome === "already_redeemed") service.redeem.mockResolvedValueOnce({ outcome });
    else if (outcome === "uncertain")
      service.redeem.mockResolvedValueOnce({ outcome, reasonCode: "outcome_uncertain" });
    else service.redeem.mockResolvedValueOnce({ outcome, reasonCode: "fixture" });
    expect(await guard.submit(review(), service, clock)).toBe(
      outcome === "already_redeemed" ? outcome : "verification_required",
    );
    expect(oneShot(dir).status()).toBe("closed");
    await expect(oneShot(dir).submit(review(), service, clock)).rejects.toThrow();
    expect(service.redeem).toHaveBeenCalledOnce();
    expect(readFileSync(file("result"), "utf8")).not.toContain("fixture");
  },
);
it("cannot reopen when evidence persistence fails after dispatch", async () => {
  const guard = oneShot(dir),
    service = provider();
  guard.select(review(), now);
  service.redeem.mockImplementationOnce(async () => {
    writeFileSync(file("result"), "");
    return { outcome: "success" };
  });
  await expect(guard.submit(review(), service, clock)).rejects.toThrow();
  await expect(oneShot(dir).submit(review(), service, clock)).rejects.toThrow();
  expect(service.redeem).toHaveBeenCalledOnce();
});

// Rehearse the historical body shapes behind the new claim, with a synthetic signer
// and in-memory transport only. Neither the driver nor any private file is imported.
it.each([
  [{ code: 0, msg: "SUCCESS", err_code: 20000, data: [] }, "success"],
  [{ code: 1, msg: "RECEIVED", err_code: 40008 }, "already_redeemed"],
  [{ code: 0, msg: "SUCCESS", err_code: 40008 }, "verification_required"],
] as const)(
  "bounds the historical fixture %j to one synthetic submission",
  async (body, expected) => {
    const guard = oneShot(dir);
    guard.select(review(), now);
    const digest = "a".repeat(64);
    const transport = vi.fn(async (_request: WireRequest) => ({ status: 200, body }));
    const claim = vi.fn();
    const probe = new ExperimentalWhiteoutProvider(
      {
        reference: REFERENCE,
        playerId: owner.playerId,
        state: owner.state,
        code: first.code,
        consent: true,
        unredeemed: true,
        reserved: true,
        checksPassed: true,
        startsAt: published,
        cutoff: new Date(now + 60_000).toISOString(),
        expiry: "unknown",
        harnessDigest: digest,
      },
      digest,
      { now: clock, enabled: () => true, consume: claim, sign: () => "b".repeat(32), transport },
      true,
    );
    const adapter: SingleSubmissionProvider = {
      ...policy,
      redeem: (player, code) => probe.redeem(player, code, REFERENCE),
    };
    expect(await guard.submit(review(), adapter, clock)).toBe(expected);
    expect(claim).toHaveBeenCalledOnce();
    expect(transport).toHaveBeenCalledOnce();
    const [request] = transport.mock.calls[0]!;
    expect(request.redirect).toBe("error");
    expect(Object.fromEntries(new URLSearchParams(request.body))).toMatchObject({
      fid: owner.playerId,
      kid: owner.state,
      cdk: first.code,
    });
    const restart = provider();
    await expect(oneShot(dir).submit(review(), restart, clock)).rejects.toThrow();
    expect(restart.redeem).not.toHaveBeenCalled();
  },
);
