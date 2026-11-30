import type { AppConfig } from "../config";
import { deterministicUuid } from "../ingest/identity";
import { logTelegramFetchOutcome } from "../runtime/scheduled-lane-log";
import {
  fetchTelegram,
  TELEGRAM_SOURCE,
  type TelegramPost,
  type TelegramSourceConfig,
} from "./telegram";

const SEND_WINDOW_MS = 60_000;
const PILOT_DURATION_MS = 48 * 60 * 60 * 1_000;
const PILOT_MAX_ATTEMPTS = 12;

interface SourceState {
  next_fetch_at: string;
  fetch_token: string | null;
  pilot_ends_at: string | null;
  pilot_attempts: number;
  stopped: number;
  baseline_at: string | null;
  high_water_post_id: number;
  snapshot_token: string | null;
  snapshot_at: string | null;
  pending_snapshot_json: string | null;
}

/** No fetch or D1 work while disabled. Each tick requests one feed or processes one durable post. */
export async function runTelegramSource(
  db: D1Database,
  config: AppConfig,
  now: Date,
  fetcher: typeof fetch = fetch,
  clock: () => Date = () => new Date(),
): Promise<void> {
  if (!config.telegramSource) return;
  const stamp = now.toISOString();
  await db
    .prepare(
      "INSERT INTO telegram_source_state(source_id,next_fetch_at) VALUES (?1,?2) ON CONFLICT DO NOTHING",
    )
    .bind(TELEGRAM_SOURCE, stamp)
    .run();
  const state = await db
    .prepare(
      `SELECT next_fetch_at,fetch_token,pilot_ends_at,pilot_attempts,stopped,baseline_at,high_water_post_id,
              snapshot_token,snapshot_at,pending_snapshot_json
       FROM telegram_source_state WHERE source_id=?1`,
    )
    .bind(TELEGRAM_SOURCE)
    .first<SourceState>();
  if (!state || state.stopped) return;
  if (state.pending_snapshot_json !== null) {
    await reconcileOne(db, config, state, state.pending_snapshot_json, stamp);
  } else if (
    state.fetch_token === null &&
    state.next_fetch_at <= stamp &&
    state.pilot_attempts < PILOT_MAX_ATTEMPTS &&
    (state.pilot_ends_at === null || state.pilot_ends_at > stamp)
  ) {
    await poll(db, config.telegramSource, config.environment, now, fetcher, clock);
  }
}

async function poll(
  db: D1Database,
  source: TelegramSourceConfig,
  environment: AppConfig["environment"],
  now: Date,
  fetcher: typeof fetch,
  clock: () => Date,
): Promise<void> {
  const token = crypto.randomUUID();
  const reservedAt = now.getTime();
  const sendDeadline = reservedAt + SEND_WINDOW_MS;
  const pollGapMs = source.minPollSeconds * 1_000;
  // A possibly sent request can have received an access denial or an arbitrarily long
  // Retry-After. Elapsed time alone cannot release it when its outcome was never saved.
  const releaseUnsent = () =>
    db
      .prepare(
        "UPDATE telegram_source_state SET fetch_token=NULL WHERE source_id=?1 AND fetch_token=?2",
      )
      .bind(TELEGRAM_SOURCE, token)
      .run();
  let pilotEndsAt: string | null;
  try {
    // Spend one attempt before the GET. Keeping the charge on an unsent request also makes a
    // lost acknowledgement safe. The first pilot response that can be reconciled is a baseline.
    pilotEndsAt = await db
      .prepare(
        `UPDATE telegram_source_state SET fetch_token=?1,pilot_attempts=pilot_attempts+1,
           initialized=CASE WHEN pilot_ends_at IS NULL THEN 0 ELSE initialized END,
           baseline_at=CASE WHEN pilot_ends_at IS NULL THEN NULL ELSE baseline_at END,
           pilot_ends_at=COALESCE(pilot_ends_at,?4)
         WHERE source_id=?2 AND stopped=0 AND next_fetch_at<=?3 AND snapshot_token IS NULL AND fetch_token IS NULL
           AND pilot_attempts<?5 AND (pilot_ends_at IS NULL OR pilot_ends_at>?3)
         RETURNING pilot_ends_at`,
      )
      .bind(
        token,
        TELEGRAM_SOURCE,
        now.toISOString(),
        new Date(reservedAt + PILOT_DURATION_MS).toISOString(),
        PILOT_MAX_ATTEMPTS,
      )
      .first<string>("pilot_ends_at");
  } catch (error) {
    // The claim may have committed before a lost acknowledgement. No GET was issued here.
    await releaseUnsent();
    throw error;
  }
  if (pilotEndsAt === null) return;
  const sendAt = clock().getTime();
  if (!(sendAt >= reservedAt && sendAt < Math.min(sendDeadline, Date.parse(pilotEndsAt)))) {
    await releaseUnsent();
    return;
  }

  const result = await fetchTelegram(source, fetcher, clock);
  const finished = new Date(Math.max(sendAt, clock().getTime()));
  const wait = Math.max(pollGapMs, (result.retryAfterSeconds ?? 0) * 1_000);
  const retry = new Date(finished.getTime() + wait);
  const validRetry = retry.getUTCFullYear() <= 9999;
  const stop = result.kind === "access_denied" || result.retryAfterInvalid || !validRetry;
  const receivedAt = finished.toISOString();
  let snapshot: string | null = null;
  if (result.kind === "ok" && !stop) {
    const currentPosts = result.posts.filter((post) => post.sourcePublishedAt <= receivedAt);
    // A genuinely empty feed can establish a baseline. An entirely future-dated feed cannot.
    if (currentPosts.length > 0 || result.posts.length === 0)
      snapshot = JSON.stringify(currentPosts);
  }
  logTelegramFetchOutcome(
    result.retryAfterInvalid || !validRetry
      ? "retry_after_invalid"
      : result.kind === "ok" && snapshot === null
        ? "error"
        : result.kind,
    environment,
  );
  const nextFetchAt = validRetry
    ? retry.toISOString()
    : new Date(finished.getTime() + pollGapMs).toISOString();
  const saved = await db
    .prepare(
      `UPDATE telegram_source_state SET next_fetch_at=MAX(next_fetch_at,?2),stopped=MAX(stopped,?3),fetch_token=NULL,
         pending_snapshot_json=CASE WHEN stopped=0 THEN ?4 END,
         snapshot_token=CASE WHEN stopped=0 AND ?4 IS NOT NULL THEN ?1 END,
         snapshot_at=CASE WHEN stopped=0 AND ?4 IS NOT NULL THEN ?5 END
       WHERE source_id=?6 AND fetch_token=?1`,
    )
    .bind(token, nextFetchAt, stop ? 1 : 0, snapshot, receivedAt, TELEGRAM_SOURCE)
    .run();
  // A reviewed recovery may have replaced this owner. Carry any source restriction forward
  // without erasing the current owner's token, changing its snapshot, or shortening its gate.
  if (!saved.meta.changes && (stop || result.retryAfterSeconds != null)) {
    await db
      .prepare(
        `UPDATE telegram_source_state SET stopped=MAX(stopped,?1),next_fetch_at=MAX(next_fetch_at,?2)
       WHERE source_id=?3`,
      )
      .bind(stop ? 1 : 0, nextFetchAt, TELEGRAM_SOURCE)
      .run();
  }
}

// Every write in the batch uses the same (snapshot, predecessor ID). Concurrent or delayed
// reconciliation can neither replay a post nor advance a different snapshot's watermark.
const currentSnapshot = `EXISTS (SELECT 1 FROM telegram_source_state
    WHERE source_id='${TELEGRAM_SOURCE}' AND stopped=0 AND snapshot_token=?1 AND high_water_post_id=?2)`;

async function reconcileOne(
  db: D1Database,
  config: AppConfig,
  state: SourceState,
  snapshot: string,
  stamp: string,
): Promise<void> {
  const token = state.snapshot_token;
  const seen = state.high_water_post_id;
  // Only the validated, bounded, ascending output of fetchTelegram is persisted.
  const posts: TelegramPost[] = JSON.parse(snapshot);
  const post = posts.find((candidate) => candidate.postId > seen);
  if (!post) {
    await db
      .prepare(
        `UPDATE telegram_source_state SET initialized=1,baseline_at=COALESCE(baseline_at,snapshot_at),
         snapshot_token=NULL,pending_snapshot_json=NULL,snapshot_at=NULL
       WHERE source_id=?3 AND snapshot_token=?1 AND high_water_post_id=?2 AND stopped=0`,
      )
      .bind(token, seen, TELEGRAM_SOURCE)
      .run();
    return;
  }

  const advance = db
    .prepare(
      `UPDATE telegram_source_state SET high_water_post_id=?3
     WHERE source_id=?4 AND snapshot_token=?1 AND high_water_post_id=?2 AND stopped=0`,
    )
    .bind(token, seen, post.postId, TELEGRAM_SOURCE);
  // Telegram IDs are channel-local. An unseen old post in a partial/empty baseline must
  // not become new evidence merely because its ID exceeds all previously delivered IDs.
  if (state.baseline_at !== null && post.sourcePublishedAt <= state.baseline_at) {
    await advance.run();
    return;
  }
  const baseline = state.baseline_at === null;
  const statements = [
    db
      .prepare(
        `INSERT INTO telegram_post_observations(source_id,post_id,code,source_published_at,first_observed_at,baseline)
     SELECT ?3,?4,?5,?6,?7,?8 WHERE ${currentSnapshot}`,
      )
      .bind(
        token,
        seen,
        TELEGRAM_SOURCE,
        post.postId,
        post.code,
        post.sourcePublishedAt,
        state.snapshot_at,
        baseline ? 1 : 0,
      ),
  ];

  if (!baseline && post.code !== null) {
    const code = post.code;
    const marker = `telegram:wosrewards:${post.postId}`;
    const operationId = await deterministicUuid(`distribution:${code}`);
    const deadline = new Date(
      Date.parse(stamp) + config.operationDeadlineSeconds * 1_000,
    ).toISOString();
    const context = JSON.stringify({
      version: 1,
      code,
      channelId: config.discordMvpAdminChannelId,
      maxLength: config.discordMessageMaxLength,
      maxChunks: config.summaryMaxChunks,
    });
    const firstCode = `EXISTS (SELECT 1 FROM gift_codes
      WHERE code=?3 AND source='${TELEGRAM_SOURCE}' AND first_seen_event_id=?4)`;
    statements.push(
      db
        .prepare(
          `INSERT INTO gift_codes(code,status,discovered_at,source,first_seen_event_id)
         SELECT ?3,'active',?5,'${TELEGRAM_SOURCE}',?4 WHERE ${currentSnapshot}
           AND NOT EXISTS (SELECT 1 FROM telegram_post_observations WHERE code=?3 AND post_id<>?6)
         ON CONFLICT(code) DO NOTHING`,
        )
        .bind(token, seen, code, marker, stamp, post.postId),
      db
        .prepare(
          `INSERT INTO operations(operation_id,type,trigger_kind,trigger_ref,snapshot_at,expected_count,
           deadline_at,created_at,updated_at,summary_context)
         SELECT ?5,'code_distribution_run','discovered_code',?3,?6,
           CASE WHEN p.n<=2000 THEN p.n ELSE -1 END,?7,?6,?6,?8
         FROM (SELECT COUNT(*) n FROM players) p WHERE ${currentSnapshot} AND ${firstCode}`,
        )
        .bind(token, seen, code, marker, operationId, stamp, deadline, context),
      db
        .prepare(
          `INSERT INTO operation_players_snapshot(operation_id,player_id,display_name)
         SELECT ?5,player_id,display_name FROM players
         WHERE ${currentSnapshot} AND ${firstCode} ORDER BY player_id`,
        )
        .bind(token, seen, code, marker, operationId),
    );
  }
  await db.batch([...statements, advance]);
}
