import { after82, type Selection } from "../../src/telegram-rest/next-gift";

const baseline = 11;
const baselineId = "523239424";
const blocked: Selection = { status: "blocked" };
const waiting: Selection = { status: "waiting" };

// D1 can see the second gift while the first delivery is still queued.
// A matching original receipt AND a complete bridge history are required.
export function verifyInbox(selection: Selection, raw: unknown): Selection {
  if (!raw || typeof raw !== "object") return blocked;
  const data = raw as Record<string, unknown>;
  const total = data.accepted_events;
  const recent = data.recent;
  if (
    typeof total !== "number" ||
    !Number.isSafeInteger(total) ||
    total < baseline ||
    !Array.isArray(recent) ||
    recent[total - baseline]?.message_id !== baselineId
  )
    return blocked;
  if (data.bridge_pending !== 0) return waiting;
  if (selection.status !== "ready") return selection;

  const originals = [];
  for (const r of recent.slice(0, total - baseline)) {
    if (
      !r ||
      typeof r.published_at !== "string" ||
      !Number.isFinite(Date.parse(r.published_at)) ||
      typeof r.message_id !== "string" ||
      !/^[1-9]\d{0,15}$/.test(r.message_id) ||
      typeof r.original_message_id !== "string" ||
      !/^[1-9]\d{0,15}$/.test(r.original_message_id)
    )
      return blocked;
    if (r.message_id !== r.original_message_id || Date.parse(r.published_at) <= Date.parse(after82))
      continue;
    originals.push(r);
  }
  originals.sort(
    (a, b) =>
      Date.parse(a.published_at) - Date.parse(b.published_at) ||
      Number(a.message_id) - Number(b.message_id),
  );
  const first = originals[0];
  const event = selection.event;
  if (
    !first ||
    !["accepted", "duplicate"].includes(first.bridge_status) ||
    first.message_id !== event.message_id ||
    first.code !== event.code ||
    first.published_at !== event.published_at
  )
    return blocked;
  return selection;
}
