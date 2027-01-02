import { dispatchOutput, type DiscordTransport } from "../discord/delivery";
import { isActiveBridge, type TelegramReceiver } from "../discovery/telegram-bridge";
import type { QueueProducer } from "../domain/queue-jobs";
import { expandPage } from "../operations/distribution";
import { recover } from "../operations/recovery";
import { summaryPage } from "../operations/summary";
import { dispatchOutbox } from "../outbox/dispatcher";
import { consumeDlq, type Delivery } from "../redemption/consumer";
import { budgetDatabase } from "../runtime/db";
import { dispatchRestJob } from "./dispatch";
import { acceptRestPost, type RestScope } from "./intake";
import type { RestClient } from "./provider";

export interface TelegramRestDependencies extends RestScope {
  readonly client: RestClient;
  readonly distribution: QueueProducer;
  readonly discord: DiscordTransport;
}
export interface TelegramRestService extends TelegramReceiver {
  scheduled(): Promise<void>;
  consume(message: Delivery): Promise<void>;
  deadLetter(message: Delivery): Promise<void>;
}

// No public route or environment switch. An explicitly isolated worker must
// supply the signer and transport. There is no fallback to the mock consumer.
export async function createTelegramRestService(
  input: TelegramRestDependencies,
): Promise<TelegramRestService> {
  const { after, ledger, registry, now, distribution, discord } = input;
  const config = {
    ...input.config,
    providerMaxInvocations: 1,
    providerMaxRetries: 0,
    redemptionMaxReeval: 0,
  };
  if (
    config.environment !== "staging" ||
    config.productionRedemptionEnabled ||
    config.codeDiscoveryEnabled ||
    !config.discordDeliveryEnabled ||
    !isActiveBridge(after, now()) ||
    ledger === registry ||
    typeof input.client?.sign !== "function" ||
    typeof input.client?.send !== "function" ||
    !distribution ||
    !discord
  )
    throw new Error("rest_scope_invalid");

  const client = { sign: input.client.sign, send: input.client.send };
  const primary = await registry
    .prepare("SELECT 1 FROM sqlite_master WHERE name='rest_window'")
    .first();
  const control = await ledger
    .prepare("SELECT ends_ms FROM rest_window WHERE starts_at=?1")
    .bind(after)
    .first<{ ends_ms: number }>();
  const start = Date.parse(after);
  if (
    primary ||
    !control ||
    !Number.isSafeInteger(control.ends_ms) ||
    control.ends_ms <= start ||
    control.ends_ms > start + 48 * 3600000
  )
    throw new Error("rest_isolation_invalid");
  const scope = { after, ledger, registry, config, now };
  return {
    async acceptTelegram(event, activation) {
      try {
        return await acceptRestPost(scope, event, activation);
      } catch {
        return "unavailable";
      }
    },
    consume: (message) => dispatchRestJob(scope, message, client),
    deadLetter: (message) => consumeDlq(message, { db: ledger, now }),
    async scheduled() {
      const db = budgetDatabase(ledger, 44);
      const time = now();
      const stamp = time.toISOString();
      // An expired or halted run still owes a final report. A reservation
      // without a result blocks every later send, including other players.
      const gate = await db
        .prepare(
          `SELECT stopped,ends_ms,lease_until_ms,
          EXISTS(SELECT 1 FROM rest_attempts WHERE outcome='unresolved') AS uncertain
        FROM rest_window WHERE starts_at=?1`,
        )
        .bind(after)
        .first<{
          stopped: number;
          ends_ms: number;
          lease_until_ms: number | null;
          uncertain: number;
        }>();
      if (!gate) throw new Error("rest_window_missing");
      const cutoff = time.getTime() + config.providerTimeoutSeconds * 1000;
      if (gate.stopped || gate.ends_ms <= cutoff || gate.uncertain) {
        if (!gate.lease_until_ms || gate.lease_until_ms <= time.getTime()) {
          // A crash can leave only an intermediate phase. Preserve its time
          // and any HTTP evidence without inventing a response or allowing replay.
          if (gate.uncertain)
            await db
              .prepare(
                `UPDATE rest_attempts SET reason='interrupted'
              WHERE outcome='unresolved' AND reason IS NULL AND EXISTS (
                SELECT 1 FROM rest_window WHERE starts_at=?1 AND (lease IS NULL OR lease_until_ms<=?2)
              )`,
              )
              .bind(after, time.getTime())
              .run();
          await db
            .prepare(
              `UPDATE operations SET deadline_at=?1 WHERE deadline_at>?1 AND frozen_at IS NULL
            AND EXISTS(SELECT 1 FROM rest_window WHERE starts_at=?4 AND (lease IS NULL OR lease_until_ms<=?2)
              AND (stopped=1 OR ends_ms<=?3 OR EXISTS(SELECT 1 FROM rest_attempts WHERE outcome='unresolved')))`,
            )
            .bind(stamp, time.getTime(), cutoff, after)
            .run();
        }
      } else {
        await expandPage(db, stamp);
        await dispatchOutbox({
          db,
          config,
          now: time,
          source: { kind: "fair", limit: 1 },
          queues: {
            distribution,
            registration: {
              async sendBatch() {
                throw new Error("registration_route_forbidden");
              },
            },
          },
        });
      }
      await recover(db, config, stamp);
      await summaryPage(db, stamp);
      await dispatchOutput(db, config, now, discord);
    },
  };
}
