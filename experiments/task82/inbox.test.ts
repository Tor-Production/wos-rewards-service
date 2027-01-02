import { expect, it } from "vitest";
import { verifyInbox } from "./inbox";
const baseline = { message_id: "523239424" };
const earlier = {
  message_id: "524288000",
  original_message_id: "524288000",
  code: "Gift1",
  published_at: "2026-12-30T22:30:00Z",
  bridge_status: "accepted",
};
const later = {
  message_id: "525336576",
  original_message_id: "525336576",
  code: "Gift2",
  published_at: "2026-12-30T22:30:02Z",
  bridge_status: "accepted",
};
const event = {
  chat_id: "-1002321668147",
  message_id: later.message_id,
  code: later.code,
  published_at: later.published_at,
};
const ready = { status: "ready" as const, event };
const read = (...recent: unknown[]) => ({
  accepted_events: recent.length + 11,
  recent: [...recent, baseline],
  bridge_pending: 0,
});

it("waits for out-of-order deliveries before pinning a candidate", () => {
  expect(verifyInbox(ready, { ...read(later, earlier), bridge_pending: 1 })).toEqual({
    status: "waiting",
  });
  expect(verifyInbox(ready, read(later, earlier))).toEqual({ status: "blocked" });
  expect(verifyInbox(ready, read(earlier, later))).toEqual({ status: "blocked" });
  expect(verifyInbox(ready, read(later))).toEqual(ready);
});
it("does not promote a repost or accept a missing history boundary", () => {
  expect(verifyInbox(ready, read({ ...later, original_message_id: baseline.message_id }))).toEqual({
    status: "blocked",
  });
  expect(verifyInbox(ready, { ...read(later), accepted_events: 32 })).toEqual({
    status: "blocked",
  });
  expect(verifyInbox(ready, read({ ...later, bridge_status: "rejected" }))).toEqual({
    status: "blocked",
  });
  expect(verifyInbox(ready, read({ ...later, code: "Other" }))).toEqual({ status: "blocked" });
  expect(
    verifyInbox(ready, read(later, { ...earlier, original_message_id: baseline.message_id })),
  ).toEqual(ready);
});
