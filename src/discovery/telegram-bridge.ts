import { isValidCreatedAt } from "../ingest/timestamp";
import { isFreshTdlibCode, type TdlibCodeEvent } from "./tdlib";

export const telegramChannel = "-1002321668147";

export type BridgeResult = "accepted" | "duplicate" | "rejected" | "unavailable";

/** The only capability shared with the hosted listener's Worker. */
export interface TelegramReceiver {
  acceptTelegram(event: TdlibCodeEvent, after: string): Promise<BridgeResult>;
}

/** One UTC second identifies the rollout. Empty, malformed and future values stay off. */
export function isActiveBridge(after: unknown, now: Date): after is string {
  return (
    typeof after === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(after) &&
    isValidCreatedAt(after, now) &&
    Date.parse(after) <= now.getTime()
  );
}

export function isBridgeCandidate(
  event: unknown,
  after: unknown,
  now: Date,
): event is TdlibCodeEvent {
  return (
    isActiveBridge(after, now) &&
    isFreshTdlibCode(event, now) &&
    event.chat_id === telegramChannel &&
    Date.parse(event.published_at) > Date.parse(after)
  );
}
