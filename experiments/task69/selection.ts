// Only sanitized metadata crosses this boundary. Source review must be independent of D1.
export const channel = "-1002321668147";
export const after = "2026-12-27T22:20:34Z";
export const after72 = "2026-12-29T16:00:13Z";
export type Scope = "wos-69" | "wos-72";
const previous = new Set([
  "MOLLY122",
  "HelloDecember",
  "NinjaDay",
  "4EmrNaz4a",
  "WINTER1219",
  "VIP1219",
  "Winter26",
  "HappyXmas26",
]);
const previous72 = new Set([...previous, "43G36Yn4e", "WOS2027"]);

function interval(scope: Scope) {
  requireMatch(scope === "wos-69" || scope === "wos-72");
  return scope === "wos-69" ? { after, previous } : { after: after72, previous: previous72 };
}

export function requireMatch(condition: unknown): asserts condition {
  if (!condition) throw new Error("one_shot_blocked");
}

export function record(value: unknown): Record<string, unknown> {
  requireMatch(value !== null && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function timestamp(value: unknown): number {
  requireMatch(typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value));
  const time = Date.parse(value);
  requireMatch(
    Number.isFinite(time) && new Date(time).toISOString() === value.slice(0, -1) + ".000Z",
  );
  return time;
}

function post(input: unknown, through: number, start: string) {
  const { chat_id, message_id, code, published_at } = record(input);
  requireMatch(chat_id === channel);
  requireMatch(
    typeof message_id === "string" &&
      /^[1-9]\d{0,15}$/.test(message_id) &&
      Number.isSafeInteger(Number(message_id)),
  );
  requireMatch(typeof code === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(code));
  const published = timestamp(published_at);
  requireMatch(published > Date.parse(start) && published <= through);
  return { messageId: message_id, code, published };
}

function associatedPost(
  source: ReturnType<typeof post>,
  operationId: unknown,
  previous: ReadonlySet<string>,
) {
  requireMatch(
    typeof operationId === "string" &&
      /^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(operationId),
  );
  requireMatch(![...previous].some((old) => old.toLowerCase() === source.code.toLowerCase()));
  return { ...source, operationId };
}

export function selectFirst(input: unknown, now: number, scope: Scope = "wos-69") {
  const { after, previous } = interval(scope);
  const review = record(input);
  requireMatch(review.from === after && review.complete === true && review.originalValid === true);
  const through = timestamp(review.through);
  requireMatch(through <= now && now - through < 300_000);
  const source = post(review.first, through, after);
  requireMatch(Array.isArray(review.receipts) && review.receipts.length > 0);
  const seen = new Set<string>();
  const rows = review.receipts.map((item: unknown) => {
    const row = record(item);
    const event = post(row, through, after);
    requireMatch(row.event_id === `tdlib:${channel}:${event.messageId}`);
    requireMatch(!seen.has(event.messageId));
    seen.add(event.messageId);
    return {
      ...event,
      status: row.status,
      operation: row.operation_id,
      matched: row.matched_operation_id,
    };
  });
  // Do not discard pending or duplicate receipts before checking chronological order.
  rows.sort((a, b) => a.published - b.published || Number(a.messageId) - Number(b.messageId));
  const first = rows.find((row) => !previous.has(row.code));
  // The LEFT JOIN retains ambiguous earlier events, including those without a matching
  // active Telegram gift and distribution operation. Never skip them to admit a later post.
  requireMatch(first && first.status === "accepted" && first.operation === first.matched);
  requireMatch(
    first.messageId === source.messageId &&
      first.published === source.published &&
      first.code === source.code,
  );
  // Reuse the listener freshness horizon. Never move on to a newer post if this one ages out.
  requireMatch(now - source.published < 48 * 60 * 60 * 1000);
  return associatedPost(source, first.operation, previous);
}

/** Validate stored metadata even when no fresh source review is available for submission. */
export function lockedPost(input: unknown, scope: Scope = "wos-69") {
  const { after, previous } = interval(scope);
  const { messageId, published, code, operationId } = record(input);
  requireMatch(
    typeof published === "number" && Number.isSafeInteger(published) && published % 1000 === 0,
  );
  const result = post(
    {
      chat_id: channel,
      message_id: messageId,
      code,
      published_at: new Date(published).toISOString().replace(".000Z", "Z"),
    },
    Date.now(),
    after,
  );
  return associatedPost(result, operationId, previous);
}
