import { isBridgePost, telegramChannel } from "../discovery/telegram-bridge";
import { isFreshTdlibCode, type TdlibCodeEvent } from "../discovery/tdlib";
import type { PlayerRef } from "../domain/whiteout-provider";
import { createReservedRestProvider, type RestClient } from "./provider";

export const after82 = "2026-12-30T22:27:53Z";
const lastMessage = 523239424;

// Select the FIRST new event before joining any mutable evidence. A withdrawn
// gift, a lost registration or a missing operation must never promote gift #2.
export const firstGiftQuery = `WITH first_gift AS (
  SELECT * FROM tdlib_code_events
  WHERE chat_id='${telegramChannel}' AND julianday(published_at)>julianday('${after82}')
    AND status<>'duplicate_code'
  ORDER BY julianday(published_at),CAST(message_id AS INTEGER) LIMIT 1
)
SELECT t.chat_id,t.message_id,t.code,t.published_at,t.accepted_at,
  CASE WHEN t.status='accepted' AND t.event_id='tdlib:'||t.chat_id||':'||t.message_id
    AND o.operation_id IS NOT NULL AND s.player_id IS NOT NULL AND p.player_id IS NOT NULL
    THEN 1 ELSE 0 END AS verified
FROM first_gift t
LEFT JOIN gift_codes g ON g.code=t.code AND g.first_seen_event_id=t.event_id
  AND g.source='tdlib-staging' AND g.status='active'
LEFT JOIN operations o ON o.operation_id=t.operation_id AND o.trigger_ref=g.code
  AND o.type='code_distribution_run' AND o.trigger_kind='discovered_code'
LEFT JOIN operation_players_snapshot s ON s.operation_id=o.operation_id AND s.player_id=?1
LEFT JOIN players p ON p.player_id=s.player_id AND p.state=?2
  AND julianday(p.created_at)<=julianday('${after82}')
  AND julianday(COALESCE(p.state_updated_at,p.created_at))<=julianday('${after82}')`;

export type Selection =
  { status: "waiting" | "blocked" } | { status: "ready"; event: TdlibCodeEvent };

function expiresAt(event: TdlibCodeEvent): number {
  return Date.parse(event.published_at) + 48 * 60 * 60_000;
}

function eligible(event: unknown, now: Date): event is TdlibCodeEvent {
  return (
    Number.isFinite(now.getTime()) &&
    isBridgePost(event, after82, now) &&
    Number(event.message_id) > lastMessage &&
    Date.parse(event.published_at) <= now.getTime() &&
    isFreshTdlibCode(event, now) &&
    now.getTime() < expiresAt(event)
  );
}

export function selectNextGift(rows: unknown, now: Date): Selection {
  if (Array.isArray(rows) && rows.length === 0) return { status: "waiting" };
  if (!Array.isArray(rows) || rows.length !== 1 || !rows[0] || typeof rows[0] !== "object")
    return { status: "blocked" };
  const { chat_id, message_id, code, published_at, accepted_at, verified } = rows[0];
  const event: unknown = { chat_id, message_id, code, published_at };
  if (
    verified !== 1 ||
    !eligible(event, now) ||
    typeof accepted_at !== "string" ||
    !(Date.parse(accepted_at) >= Date.parse(event.published_at)) ||
    !(Date.parse(accepted_at) <= now.getTime())
  )
    return { status: "blocked" };
  return { status: "ready", event };
}

export type AttemptResult = "success" | "already_redeemed" | "uncertain" | "blocked" | "spent";
export interface SingleAttempt {
  readonly player: PlayerRef;
  readonly client: RestClient;
  readonly now: () => Date;
  readonly check: () => Promise<Selection>;
  // Must persist a window-wide latch. Never key the claim by the gift alone.
  readonly reserve: (event: TdlibCodeEvent) => Promise<boolean>;
}

export async function redeemNextGift(
  pinned: TdlibCodeEvent,
  input: SingleAttempt,
): Promise<AttemptResult | "recheck"> {
  const {
    player: { playerId, state },
    now,
    client,
  } = input;
  // This catch is deliberately limited to reads before the exclusive marker.
  const current = await input.check().catch(() => null);
  if (!current || current.status === "waiting") return "recheck";
  // Inbox verification can finish after the timestamp check in selectNextGift.
  const checkedAt = now();
  if (
    current.status !== "ready" ||
    !eligible(current.event, checkedAt) ||
    !/^\d{1,20}$/.test(playerId) ||
    !/^\d{1,10}$/.test(state) ||
    current.event.chat_id !== pinned.chat_id ||
    current.event.message_id !== pinned.message_id ||
    current.event.published_at !== pinned.published_at ||
    current.event.code !== pinned.code
  )
    return "blocked";
  const { code } = current.event;
  const deadlineMs = Math.min(checkedAt.getTime() + 30_000, expiresAt(current.event));
  if (!(await input.reserve(current.event))) return "spent";
  try {
    const provider = createReservedRestProvider(client, { playerId, state, code, now, deadlineMs });
    const result = await provider.redeem(
      { playerId, state },
      code,
      `redeem:v1:${playerId}:${code}`,
    );
    return result.outcome === "success" || result.outcome === "already_redeemed"
      ? result.outcome
      : "uncertain";
  } catch {
    return "uncertain";
  }
}
