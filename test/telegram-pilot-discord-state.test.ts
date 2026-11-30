/// <reference types="vite/client" />
import { env } from "cloudflare:workers";
import { beforeEach, expect, it, vi } from "vitest";
import readDiscordState from "../scripts/telegram-pilot-discord-state.sql?raw";
import { loadConfig } from "../src/config";
import { acceptRegistrationEvent } from "../src/ingest/acceptance";
import { parseRegistration } from "../src/ingest/registration-parser";
import { scheduledWork } from "../src/runtime/handlers";
import { makeEvent } from "./support/fixtures";

const db = env.STAGING_DB;
const state = () => db.prepare(readDiscordState).first();

beforeEach(async () => {
  await db.batch([
    db.prepare("DELETE FROM discord_output_deliveries"),
    db.prepare("DELETE FROM processed_events"),
    db.prepare("DELETE FROM dispatch_control"),
  ]);
});

it.each([
  { status: 200, pending: 0, sent: 1 },
  { status: 503, pending: 1, sent: 0 },
])(
  "accounts for an older Discord dispatch that settles with HTTP $status during hold",
  async ({ status, pending, sent }) => {
    const now = new Date("2026-11-30T12:00:00Z");
    const event = makeEvent({ content: "bad-player-id" });
    const config = loadConfig(env);
    expect(config).toMatchObject({ discordDeliveryEnabled: false, telegramSource: null });
    const accepted = await acceptRegistrationEvent({
      db,
      config,
      event,
      parsed: parseRegistration(event.content, config.defaultState),
      acceptanceClass: "normal",
      now,
      attemptRunId: crypto.randomUUID(),
    });
    expect(accepted.kind).toBe("accepted_invalid");
    expect(await state()).toEqual({
      pending: 1,
      pending_attempted: 0,
      claimed: 0,
      sent: 0,
      dispatcher_claimed: 0,
    });

    const inFlight = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Response>();
    const fetcher = vi.fn(() => {
      inFlight.resolve();
      return response.promise;
    });
    const oldTick = scheduledWork(
      { ...env, DISCORD_DELIVERY_ENABLED: true, DISCORD_BOT_TOKEN: "offline-fixture" },
      { now: () => now, fetcher },
    );
    await inFlight.promise;
    const runHold = () =>
      scheduledWork(env, { now: () => new Date(now.getTime() + 60_000), fetcher });
    try {
      await runHold();
      expect(await state()).toEqual({
        pending: 0,
        pending_attempted: 0,
        claimed: 1,
        sent: 0,
        dispatcher_claimed: 1,
      });
    } finally {
      response.resolve(Response.json({ id: "88000001", channel_id: event.channel_id }, { status }));
      await oldTick;
    }
    const drained = {
      pending,
      pending_attempted: pending,
      claimed: 0,
      sent,
      dispatcher_claimed: 0,
    };
    expect(await state()).toEqual(drained);
    await runHold();
    expect(await state()).toEqual(drained);
    expect(fetcher).toHaveBeenCalledTimes(1);
  },
);
