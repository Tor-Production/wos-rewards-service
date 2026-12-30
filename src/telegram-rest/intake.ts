import type { AppConfig } from "../config";
import { isBridgePost, type BridgeResult } from "../discovery/telegram-bridge";
import { isFreshTdlibCode } from "../discovery/tdlib";
import { deterministicUuid } from "../ingest/identity";

export interface RestScope {
  readonly registry: D1Database;
  readonly ledger: D1Database;
  readonly after: string;
  readonly config: AppConfig;
  readonly now: () => Date;
}

interface Registered {
  player_id: string;
  state: string;
  display_name: string | null;
}

// Only the private Telegram service binding may supply events. The roster and
// destination always come from trusted storage, never the message or a queue.
export async function acceptRestPost(
  scope: RestScope,
  event: unknown,
  after: string,
): Promise<BridgeResult> {
  const { registry, ledger, config } = scope;
  const now = scope.now();
  if (after !== scope.after) return "unavailable";
  if (!isBridgePost(event, after, now) || Date.parse(event.published_at) > now.getTime())
    return "rejected";
  const { code, chat_id, message_id, published_at } = event;
  const eventId = `tdlib:${chat_id}:${message_id}`;
  const seen = () =>
    ledger
      .prepare("SELECT 1 FROM tdlib_code_events WHERE event_id=?1 OR code=?2")
      .bind(eventId, code)
      .first();
  if (await seen()) return "duplicate";
  if (!isFreshTdlibCode(event, now)) return "rejected";
  // Never import historical mock codes, including withdrawn ones. Do not read
  // mock redemption results or bring their terminal/repair state across.
  if (await registry.prepare("SELECT 1 FROM gift_codes WHERE code=?1").bind(code).first())
    return "duplicate";
  const grants = await ledger
    .prepare("SELECT player_id,state FROM rest_grants WHERE revoked=0 ORDER BY player_id LIMIT 11")
    .all<{ player_id: string; state: string }>();
  if (!grants.results.length || grants.results.length > 10) return "rejected";
  const players = (
    await registry
      .prepare(
        `
    SELECT p.player_id,p.state,p.display_name FROM players p JOIN json_each(?1) j
    ON p.player_id=json_extract(j.value,'$.player_id') AND p.state=json_extract(j.value,'$.state')
    WHERE julianday(p.created_at)<=julianday(?2)
      AND julianday(COALESCE(p.state_updated_at,p.created_at))<=julianday(?2)
    ORDER BY p.player_id
  `,
      )
      .bind(JSON.stringify(grants.results), published_at)
      .all<Registered>()
  ).results;
  if (!players.length) return "rejected";

  const stamp = now.toISOString();
  const operation = await deterministicUuid(`telegram-rest:${code}`);
  const context = JSON.stringify({
    version: 1,
    code,
    channelId: config.discordMvpAdminChannelId,
    telegramRest: true,
    maxLength: config.discordMessageMaxLength,
    maxChunks: config.summaryMaxChunks,
  });
  const acceptance = crypto.randomUUID();
  const roster = JSON.stringify(players);
  // All inserts depend on this transaction's receipt. A racing duplicate can
  // acknowledge the winner but cannot replace its snapshot or start another run.
  const admitted =
    "EXISTS(SELECT 1 FROM tdlib_code_events WHERE event_id=?1 AND acceptance_id=?2 AND status='pending')";
  try {
    const result = await ledger.batch([
      ledger
        .prepare(
          `INSERT INTO tdlib_code_events(event_id,acceptance_id,chat_id,message_id,code,published_at,accepted_at,status)
        SELECT ?1,?2,?3,?4,?5,?6,?7,'pending' FROM rest_window w
        WHERE w.starts_at=?8 AND w.stopped=0 AND w.ends_ms>?9 AND w.ends_ms<=?10
        AND NOT EXISTS(SELECT 1 FROM rest_attempts WHERE outcome='unresolved')
        AND NOT EXISTS(SELECT 1 FROM gift_codes WHERE code=?5)
        AND (SELECT COUNT(*) FROM rest_grants g JOIN json_each(?11) j
          ON g.player_id=json_extract(j.value,'$.player_id') AND g.state=json_extract(j.value,'$.state')
          WHERE g.revoked=0)=json_array_length(?11)
        AND (SELECT COALESCE(SUM(expected_count),0) FROM operations)+json_array_length(?11)<=w.max_requests
        ON CONFLICT DO NOTHING`,
        )
        .bind(
          eventId,
          acceptance,
          chat_id,
          message_id,
          code,
          published_at,
          stamp,
          after,
          now.getTime() + config.providerTimeoutSeconds * 1000,
          Date.parse(after) + 48 * 3600000,
          roster,
        ),
      ledger
        .prepare(
          `INSERT INTO gift_codes(code,status,discovered_at,source,first_seen_event_id)
        SELECT ?3,'active',?4,'telegram-rest',?1 WHERE ${admitted}`,
        )
        .bind(eventId, acceptance, code, stamp),
      ledger
        .prepare(
          `INSERT INTO players(player_id,state,display_name,created_at,updated_at)
        SELECT json_extract(j.value,'$.player_id'),json_extract(j.value,'$.state'),json_extract(j.value,'$.display_name'),?4,?4
        FROM json_each(?3) j WHERE ${admitted} ON CONFLICT(player_id) DO NOTHING`,
        )
        .bind(eventId, acceptance, roster, stamp),
      ledger
        .prepare(
          `INSERT INTO operations(operation_id,type,trigger_kind,trigger_ref,snapshot_at,expected_count,deadline_at,created_at,updated_at,summary_context)
        SELECT ?3,'code_distribution_run','discovered_code',?4,?5,?6,?7,?5,?5,?8 WHERE ${admitted}`,
        )
        .bind(
          eventId,
          acceptance,
          operation,
          code,
          stamp,
          players.length,
          new Date(now.getTime() + config.operationDeadlineSeconds * 1000).toISOString(),
          context,
        ),
      ledger
        .prepare(
          `INSERT INTO operation_players_snapshot(operation_id,player_id,display_name)
        SELECT ?3,json_extract(j.value,'$.player_id'),json_extract(j.value,'$.display_name')
        FROM json_each(?4) j WHERE ${admitted}`,
        )
        .bind(eventId, acceptance, operation, roster),
      ledger
        .prepare(
          `UPDATE tdlib_code_events SET status='accepted',operation_id=?3
        WHERE event_id=?1 AND acceptance_id=?2 AND status='pending'`,
        )
        .bind(eventId, acceptance, operation),
      // Inspect contention in the same transaction as admission. A completed
      // request between two D1 calls must not turn a temporary wait into a loss.
      ledger
        .prepare(
          `SELECT 1 FROM rest_window WHERE stopped=0 AND starts_at=?1 AND lease IS NOT NULL
          AND lease_until_ms>?2 AND ends_ms>?3
          AND EXISTS(SELECT 1 FROM rest_attempts WHERE outcome='unresolved')`,
        )
        .bind(after, now.getTime(), now.getTime() + config.providerTimeoutSeconds * 1000),
    ]);
    if (result.at(-2)?.meta.changes === 1) return "accepted";
    if (result.at(-1)?.results.length) return "unavailable";
  } catch {
    // A lost commit acknowledgement is reconciled by the durable receipt below.
    return (await seen()) ? "duplicate" : "unavailable";
  }
  return (await seen()) ? "duplicate" : "rejected";
}
