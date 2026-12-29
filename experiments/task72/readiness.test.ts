import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { oneShot } from "../task69/guard.js";
import { after, after72, channel, selectFirst } from "../task69/selection.js";
import { checkIntake, formObservation } from "./readiness.js";

const scope = "wos-72";
const first = {
  chat_id: channel,
  message_id: "100",
  code: "New_Mixed72",
  published_at: "2026-12-29T16:00:14Z",
};
const operation = "00000000-0000-8000-8000-000000000001";
function receipt(post = first) {
  return {
    ...post,
    status: "accepted",
    event_id: `tdlib:${channel}:${post.message_id}`,
    operation_id: operation,
    matched_operation_id: operation,
  };
}
const review = {
  complete: true,
  originalValid: true,
  first,
  from: after72,
  through: "2026-12-29T16:01:00Z",
  receipts: [receipt()],
};
const now = Date.parse(review.through);
const clock = () => now;
const owner = {
  reference: scope,
  playerId: "123456",
  state: "321",
  maxSubmissions: 1,
  automaticRetries: 0,
};
let dir: string;
const file = (name: string) => join(dir, name + ".json");
beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  dir = mkdtempSync(join(tmpdir(), "gift-72-"));
  const raw = JSON.stringify(owner);
  writeFileSync(file("owner"), raw);
  writeFileSync(join(dir, "owner.sha256"), createHash("sha256").update(raw).digest("hex"));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

it("keeps the earlier claim, review interval and provider out of the new scope", async () => {
  const guard = oneShot(dir, scope);
  expect(guard.status()).toBe("waiting_for_first_code");
  expect(() => oneShot(dir).status()).toThrow();
  expect(() => selectFirst(review, now)).toThrow();
  expect(() => guard.select({ ...review, from: after }, now)).toThrow();
  guard.select(review, now);
  expect(guard.status()).toBe("candidate_locked");
  const observe = vi.fn(async () => "form_success");
  await expect(
    guard.submit(review, { ...formObservation(observe), scope: "wos-69" }, clock),
  ).rejects.toThrow();
  expect(observe).not.toHaveBeenCalled();
  expect(existsSync(file("attempt"))).toBe(false);
});

it.each(["WOS2027", "wos2027", "43G36Yn4e", "HappyXmas26", "MOLLY122"])(
  "blocks old code %s even with a new message ID",
  (code) => {
    const old = { ...first, code };
    expect(() =>
      oneShot(dir, scope).select({ ...review, first: old, receipts: [receipt(old)] }, now),
    ).toThrow();
    expect(existsSync(file("candidate"))).toBe(false);
  },
);
it("allows the first new code after a verified exact WOS2027 repeat", () => {
  const repeat = {
    ...receipt({ ...first, message_id: "99", code: "WOS2027" }),
    status: "duplicate_code",
    operation_id: null,
    matched_operation_id: null,
  };
  const row = selectFirst({ ...review, receipts: [receipt(), repeat] }, now, scope);
  expect(row.code).toBe(first.code);
  expect(row.messageId).toBe(first.message_id);
});
it.each([after72, "2026-12-29T06:32:52Z"])(
  "blocks publications at or before the cutoff %s",
  (published_at) => {
    const old = { ...first, published_at };
    expect(() =>
      selectFirst({ ...review, first: old, receipts: [receipt(old)] }, now, scope),
    ).toThrow();
  },
);
it("holds a quote, incomplete history, stale review or earlier unconfirmed receipt", () => {
  const earlier = {
    ...receipt({ ...first, message_id: "99", code: "Earlier" }),
    status: "pending",
    matched_operation_id: null,
  };
  for (const value of [
    { ...review, originalValid: false },
    { ...review, complete: false },
    { ...review, receipts: [receipt(), earlier] },
  ]) {
    expect(() => selectFirst(value, now, scope)).toThrow();
  }
  expect(() => selectFirst(review, now + 300000, scope)).toThrow();
});
it("never substitutes the next code after locking, even if this one expires", () => {
  const guard = oneShot(dir, scope);
  guard.select(review, now);
  const later = { ...first, code: "Other", message_id: "101" };
  expect(() =>
    guard.select({ ...review, first: later, receipts: [receipt(later)] }, now),
  ).toThrow();
  const expired = now + 48 * 3600000;
  expect(() => guard.select({ ...review, through: "2026-12-31T16:01:00Z" }, expired)).toThrow();
  expect(existsSync(file("attempt"))).toBe(false);
});
it.each([
  ["form_success", "success"],
  ["form_already_redeemed", "already_redeemed"],
  ["Claim limit reached, unable to claim.", "verification_required"],
  ["timeout", "verification_required"],
])("consumes a single claim before the form, including %s", async (observation, expected) => {
  let consumed = false;
  const observe = vi.fn(async () => {
    consumed = existsSync(file("attempt"));
    if (observation === "timeout") throw new Error("timeout");
    return observation;
  });
  const guard = oneShot(dir, scope);
  guard.select(review, now);
  const form = formObservation(observe);
  const outcomes = await Promise.allSettled([
    guard.submit(review, form, clock),
    oneShot(dir, scope).submit(review, form, clock),
  ]);
  expect(outcomes.map((o) => o.status)).toEqual(["fulfilled", "rejected"]);
  expect(consumed).toBe(true);
  expect(observe).toHaveBeenCalledOnce();
  expect(JSON.parse(readFileSync(file("result"), "utf8")).outcome).toBe(expected);
  expect(oneShot(dir, scope).status()).toBe("closed");
});
it("cannot infer non-application from a claim limit", async () => {
  const form = formObservation(async () => "Claim limit reached, unable to claim.");
  await expect(form.redeem(owner, first.code, "fixture")).resolves.toEqual({
    outcome: "uncertain",
    reasonCode: "outcome_uncertain",
  });
});
it("uses the hosted status only to signal independent review, never to pick a code", () => {
  const last = { message_id: "521142272", code: "WOS2027", published_at: "2026-12-29T06:32:52Z" };
  const recent = [
    last,
    ...Array.from({ length: 9 }, (_, i) => ({
      ...last,
      message_id: String(i + 1),
      code: "old" + i,
    })),
  ];
  expect(checkIntake({ accepted_events: 10, recent })).toBe("waiting_for_first_code");
  const sameCount = (published_at: string) =>
    checkIntake({
      accepted_events: 10,
      recent: [...recent.slice(0, 9), { ...first, published_at }],
    });
  expect(sameCount(after72)).toBe("waiting_for_first_code");
  expect(sameCount(first.published_at)).toBe("review_history");
  expect(checkIntake({ accepted_events: 11, recent: [...recent, first] })).toBe("review_history");
  expect(checkIntake({ accepted_events: 10, recent: recent.slice(1) })).toBe("review_history");
  expect(checkIntake({ accepted_events: 32, recent: [] })).toBe("review_history");
  expect(() => checkIntake({})).toThrow();
  expect(existsSync(file("candidate"))).toBe(false);
});
