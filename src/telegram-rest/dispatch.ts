import type { RedemptionJobBody } from "../domain/queue-jobs";
import { isRedemptionJobBody } from "../domain/queue-jobs";
import type { WhiteoutProvider, RedeemResult } from "../domain/whiteout-provider";
import { telegramChannel } from "../discovery/telegram-bridge";
import { consume, type Delivery } from "../redemption/consumer";
import { mutableOperation } from "../runtime/db";
import { restDiagnostics } from "./diagnostics";
import type { RestScope } from "./intake";
import { createReservedRestProvider, type RestClient } from "./provider";

const unknown: RedeemResult = { outcome: "uncertain", reasonCode: "outcome_uncertain" };

// A lease prevents simultaneous deliveries from consuming two logical jobs for
// one rate slot. Its expiry never releases an unresolved physical submission.
const canSend = `w.singleton=1 AND w.starts_at=?1 AND w.stopped=0 AND w.ends_ms>?2
  AND NOT EXISTS(SELECT 1 FROM rest_attempts WHERE outcome='unresolved' OR completed_ms>?3)
  AND (SELECT COUNT(*) FROM rest_attempts)<w.max_requests`;

async function reserve(scope: RestScope, job: RedemptionJobBody, state: string, token: string) {
  const { registry, ledger, after } = scope;
  const stillRegistered = await registry
    .prepare("SELECT 1 FROM players WHERE player_id=?1 AND state=?2")
    .bind(job.player_id, state)
    .first();
  if (!stillRegistered) return false;
  const time = scope.now().getTime();
  // The consumer has already established the current invocation and dispatch
  // hold. Revalidate the exact job, private scope, source and budget together.
  const result = await ledger
    .prepare(
      `INSERT INTO rest_attempts(player_id,code,operation_id,reserved_ms,attempt_id)
    SELECT r.player_id,r.code,t.operation_id,?4,b.attempt_id
    FROM rest_window w JOIN tdlib_code_events t ON t.operation_id=?5
    JOIN gift_codes g ON g.code=t.code AND g.first_seen_event_id=t.event_id
    JOIN operations o ON o.operation_id=t.operation_id AND o.trigger_ref=t.code
    JOIN operation_players_snapshot s ON s.operation_id=o.operation_id AND s.player_id=?6
    JOIN rest_grants a ON a.player_id=s.player_id AND a.state=?7 AND a.revoked=0
    JOIN redemptions r ON r.player_id=a.player_id AND r.code=t.code
    JOIN outbox_jobs b ON b.operation_id=o.operation_id AND b.item_key=s.player_id
    WHERE ${canSend} AND w.lease=?8 AND w.lease_until_ms>?2 AND r.invocation_expires_at>?11
    AND t.chat_id=?9 AND t.code=?10 AND t.status='accepted'
    AND julianday(t.published_at)>julianday(w.starts_at)
    AND g.source='telegram-rest' AND g.status='active' AND o.type='code_distribution_run'
    AND o.trigger_kind='discovered_code' AND o.frozen_at IS NULL AND o.deadline_at>?11
    AND b.job_id=?12 AND b.attempt_id=?13 AND b.type='distribution'
    AND r.status='in_progress' AND r.current_attempt_id=b.attempt_id AND r.attempt_state=a.state
    AND r.current_invocation_token=?8 AND r.dispatch_hold_token=?8
    AND r.dispatch_hold_generation=r.budget_generation AND r.provider_invocations=1
    AND r.provider_invocation_limit=1 ON CONFLICT DO NOTHING`,
    )
    .bind(
      after,
      time + scope.config.providerTimeoutSeconds * 1000,
      time - 60000,
      time,
      job.operation_id,
      job.player_id,
      state,
      token,
      telegramChannel,
      job.code,
      new Date(time + scope.config.providerTimeoutSeconds * 1000).toISOString(),
      job.job_id,
      job.attempt_id,
    )
    .run();
  return result.meta.changes === 1;
}

export async function dispatchRestJob(scope: RestScope, message: Delivery, client: RestClient) {
  const { ledger, config, now, after } = scope;
  const job = message.body;
  if (!isRedemptionJobBody(job)) {
    message.ack();
    return;
  }
  const token = crypto.randomUUID();
  const time = now().getTime();
  const claimed = await ledger
    .prepare(
      `UPDATE rest_window AS w SET lease=?4, lease_until_ms=?5
    WHERE ${canSend} AND (w.lease IS NULL OR w.lease_until_ms<=?6)`,
    )
    .bind(
      after,
      time + config.providerTimeoutSeconds * 1000,
      time - 60000,
      token,
      time + config.redemptionLeaseSeconds * 1000,
      time,
    )
    .run();
  if (!claimed.meta.changes) {
    // A delivery may wait for a live lease or the rate gate. After a lost
    // response, keep the remaining players unfinished without cycling to DLQ.
    const until = time + config.providerTimeoutSeconds * 1000;
    const delay = await ledger
      .prepare(
        `SELECT 1 FROM rest_window w JOIN operations o ON o.operation_id=?5
      JOIN operation_items i ON i.operation_id=o.operation_id AND i.item_key=?6
      JOIN outbox_jobs b ON b.operation_id=o.operation_id AND b.item_key=i.item_key
      WHERE w.starts_at=?1 AND w.stopped=0 AND ${mutableOperation}
      AND o.frozen_at IS NULL AND o.deadline_at>?7 AND i.status IN ('pending','in_progress')
      AND i.player_id=?3 AND i.code=?4 AND i.job_id=b.job_id AND b.type='distribution'
      AND b.job_id=?8 AND b.attempt_id=?9
      AND ((w.lease IS NOT NULL AND w.lease_until_ms>?10)
        OR NOT EXISTS(SELECT 1 FROM rest_attempts WHERE outcome='unresolved'))
      AND w.ends_ms>?2 AND NOT EXISTS(SELECT 1 FROM rest_attempts WHERE player_id=?3 AND code=?4)
      AND (SELECT COUNT(*) FROM rest_attempts)<w.max_requests`,
      )
      .bind(
        after,
        until,
        job.player_id,
        job.code,
        job.operation_id,
        job.item_key,
        new Date(until).toISOString(),
        job.job_id,
        job.attempt_id,
        time,
      )
      .first();
    if (delay) message.retry({ delaySeconds: 60 });
    else message.ack();
    return;
  }

  // The queue timer starts before reservation. Propagate it to the signer
  // guard, request and response reader even if the provider clock lags.
  const deadline = new AbortController();
  let diagnostics: ReturnType<typeof restDiagnostics> | undefined;
  const guarded: WhiteoutProvider = {
    async redeem(player, code, key) {
      if (
        code !== job.code ||
        player.playerId !== job.player_id ||
        key !== `redeem:v1:${job.player_id}:${job.code}`
      )
        return unknown;
      const start = now().getTime();
      if (!(await reserve(scope, job, player.state, token)))
        return { outcome: "permanent", reasonCode: "scope_rejected" };
      if (deadline.signal.aborted) return unknown;
      diagnostics = restDiagnostics(ledger, job.attempt_id, now);
      // The consumer's timeout includes the D1 reservation. Never restart the
      // clock for signing or for a slow response body.
      const provider = createReservedRestProvider(client, {
        playerId: job.player_id,
        state: player.state,
        code: job.code,
        deadlineMs: start + config.providerTimeoutSeconds * 1000,
        now,
        signal: deadline.signal,
        observe: diagnostics.observe,
      });
      return provider.redeem(player, code, key);
    },
  };
  try {
    await consume(message, "distribution", {
      db: ledger,
      config,
      now,
      provider: guarded,
      token: () => token,
      onProviderTimeout() {
        deadline.abort();
        diagnostics?.stop("timeout");
      },
    }).finally(async () => {
      diagnostics?.stop("unresolved");
      await diagnostics?.flush();
    });
    if (deadline.signal.aborted && !diagnostics) {
      // The reservation might have committed before its reply timed out.
      // Only the current lease owner can annotate that otherwise silent gap.
      await ledger
        .prepare(
          `UPDATE rest_attempts SET reason='timeout', observed_ms=max(reserved_ms,?2)
        WHERE attempt_id=?1 AND outcome='unresolved' AND reason IS NULL
        AND EXISTS(SELECT 1 FROM rest_window WHERE lease=?3)`,
        )
        .bind(job.attempt_id, now().getTime(), token)
        .run();
    }
    // Reopen the rate gate only after durable, terminal local evidence. A lost
    // acknowledgement, process crash or ambiguous reply leaves the circuit open.
    await ledger
      .prepare(
        `UPDATE rest_attempts AS d SET outcome=r.status,completed_ms=?6 FROM redemptions r
        WHERE d.player_id=r.player_id AND d.code=r.code AND d.operation_id=?1 AND d.player_id=?2
        AND d.code=?3 AND d.outcome='unresolved' AND r.status IN ('success','already_redeemed')
        AND r.dispatch_hold_token IS NULL AND r.last_attempt_id=?4
        AND EXISTS(SELECT 1 FROM rest_window WHERE lease=?5)`,
      )
      .bind(job.operation_id, job.player_id, job.code, job.attempt_id, token, now().getTime())
      .run();
  } finally {
    await ledger
      .prepare("UPDATE rest_window SET lease=NULL,lease_until_ms=NULL WHERE lease=?1")
      .bind(token)
      .run();
  }
}
