import type { AppConfig } from "../config";
import { errorResponse, manualCodeResponse } from "../http/responses";
import { verifyIngestionAuth } from "../ingest/auth";
import { isValidCreatedAt } from "../ingest/timestamp";
import { isGiftCode, readBoundedEvent } from "../manual-code/transport";
import { openTdlibDistribution } from "../operations/distribution";

export interface TdlibSourceConfig {
  readonly chatId: string;
  readonly secret: string;
}

export interface TdlibCodeEvent {
  readonly chat_id: string;
  readonly message_id: string;
  readonly code: string;
  readonly published_at: string;
}

function isChatId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^-[1-9]\d{0,15}$/.test(value) &&
    Number.isSafeInteger(Number(value))
  );
}

export function loadTdlibSource(
  source: Record<string, unknown>,
  issues: string[],
): TdlibSourceConfig | null {
  const enabled = source.TDLIB_SOURCE_ENABLED;
  if (enabled === undefined || enabled === false || enabled === "false") return null;
  if (enabled !== true && enabled !== "true") {
    issues.push("TDLIB_SOURCE_ENABLED must be true or false");
    return null;
  }
  const chatId = source.TDLIB_CHANNEL_ID;
  const secret = source.TDLIB_INGEST_SECRET;
  if (!isChatId(chatId)) {
    issues.push("TDLIB_CHANNEL_ID must be the negative decimal TDLib chat ID");
    return null;
  }
  if (
    typeof secret !== "string" ||
    !/^[\x21-\x7e]{32,256}$/.test(secret) ||
    secret === source.INGESTION_SHARED_SECRET ||
    secret === source.DISCORD_BOT_TOKEN
  ) {
    issues.push(
      "TDLIB_INGEST_SECRET must be a dedicated bearer secret of 32 to 256 visible ASCII characters",
    );
    return null;
  }
  return { chatId, secret };
}

export function isTdlibCodePayload(value: unknown, now: Date): value is TdlibCodeEvent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const event = value as Record<string, unknown>;
  if (
    Object.keys(event).length !== 4 ||
    !isChatId(event.chat_id) ||
    typeof event.message_id !== "string" ||
    !/^[1-9]\d{0,15}$/.test(event.message_id) ||
    !Number.isSafeInteger(Number(event.message_id)) ||
    !isGiftCode(event.code) ||
    !isValidCreatedAt(event.published_at, now) ||
    !event.published_at.endsWith("Z")
  )
    return false;
  return true;
}

export function isFreshTdlibCode(value: unknown, now: Date): value is TdlibCodeEvent {
  if (!isTdlibCodePayload(value, now)) return false;
  const age = now.getTime() - Date.parse(value.published_at);
  return age >= -60_000 && age <= 48 * 60 * 60_000;
}

export async function readTdlibCode(
  request: Request,
  source: TdlibSourceConfig | null,
  now: Date,
): Promise<Response | TdlibCodeEvent> {
  if (!source) return errorResponse("not_found");
  if (!(await verifyIngestionAuth(request, source.secret))) return errorResponse("unauthorized");
  const event = await readBoundedEvent(request, 1024, (value): value is TdlibCodeEvent =>
    isFreshTdlibCode(value, now),
  );
  if (!event) return errorResponse("invalid_request");
  if (event.chat_id !== source.chatId) return errorResponse("forbidden");
  return event;
}

export async function handleTdlibCode(
  request: Request,
  db: D1Database,
  config: AppConfig,
): Promise<Response> {
  const now = new Date();
  const event = await readTdlibCode(request, config.tdlibSource, now);
  if (event instanceof Response) return event;
  try {
    const result = await openTdlibDistribution(db, config, event, now);
    return manualCodeResponse(result.kind === "accepted" ? "accepted" : "duplicate");
  } catch {
    return errorResponse("unavailable");
  }
}
