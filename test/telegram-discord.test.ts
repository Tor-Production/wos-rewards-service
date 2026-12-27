import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";

import { TelegramStaging } from "../src/index";
import { contentHash } from "../src/ingest/identity";
import { RUNTIME_FOOTER } from "../src/operations/summary";
import { queueWork, scheduledWork } from "../src/runtime/handlers";
import { RecordingQueue, seedOperation, seedPlayer } from "./support/fixtures";

// An older pilot summary would be dispatchable if the per-delivery hold were lost.
async function seedHeldSummary(stamp: string) {
  const db = env.STAGING_DB;
  await seedOperation(db, "pilot", { type: "code_distribution_run", now: new Date(stamp) });
  await db.batch([
    db.prepare(
      "UPDATE operations SET state='awaiting_summary',summary_state='built',summary_chunk_total=1,summary_build_cursor=1 WHERE operation_id='pilot'",
    ),
    db
      .prepare(
        `INSERT INTO discord_output_deliveries
        (delivery_id,delivery_group,operation_id,channel_id,output_type,chunk_index,chunk_total,
        content,content_hash,has_footer,nonce,blocked_at,created_at,updated_at,available_at)
      VALUES ('held','sum:pilot','pilot',?1,'distribution_summary',1,1,?2,?3,1,'pilot',?4,?4,?4,?4)`,
      )
      .bind(
        env.DISCORD_MVP_ADMIN_CHANNEL_ID,
        RUNTIME_FOOTER,
        await contentHash(RUNTIME_FOOTER),
        stamp,
      ),
  ]);
}

it("delivers one Telegram mock summary to staging admins and leaves prior pilot output on hold", async () => {
  const db = env.STAGING_DB;
  const after = new Date(Date.now() - 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  await seedHeldSummary(after);
  await seedPlayer(db, "101", "7", "Player @everyone");
  await seedPlayer(db, "202", "8");
  const queue = new RecordingQueue();
  const bindings = {
    ...env,
    TDLIB_BRIDGE_AFTER: after,
    DISCORD_DELIVERY_ENABLED: true,
    DISCORD_BOT_TOKEN: "synthetic-test-token",
    CODE_FANOUT_JOBS_QUEUE: queue,
  } as unknown as Env;
  const receiver = new TelegramStaging(createExecutionContext(), bindings);
  const event = {
    chat_id: "-1002321668147",
    message_id: "501",
    code: "STAGE65",
    published_at: new Date().toISOString(),
  };
  expect(await receiver.acceptTelegram(event, after)).toBe("accepted");

  const sent: { url: string; method: string; body: { content: string } }[] = [];
  const clock = new Date();
  const now = () => clock;
  const fetcher = async (request: Request) => {
    sent.push({ url: request.url, method: request.method, body: await request.json() });
    return Response.json({ id: "623456789012345678" });
  };
  const tick = () => scheduledWork(bindings, { now, fetcher });
  await tick();
  const messages = queue.bodies.map((body) => ({ body, ack: vi.fn(), retry: vi.fn() }));
  expect(messages).toHaveLength(2);
  await queueWork({ queue: "wos-rewards-code-fanout-jobs-staging", messages }, bindings, { now });
  for (const message of messages) {
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
  }
  for (let pass = 0; pass < 10 && !sent.length; pass++) await tick();
  expect(sent).toHaveLength(1);
  expect(await receiver.acceptTelegram(event, after)).toBe("duplicate");
  await tick();

  expect(queue.bodies).toHaveLength(2);
  expect(
    (
      await db
        .prepare("SELECT expected_count,summary_state FROM operations WHERE trigger_ref=?1")
        .bind(event.code)
        .all()
    ).results,
  ).toEqual([{ expected_count: 2, summary_state: "delivered" }]);
  expect(
    (
      await db
        .prepare(
          "SELECT player_id,status,provider_receipt FROM redemptions WHERE code=?1 ORDER BY player_id",
        )
        .bind(event.code)
        .all()
    ).results,
  ).toEqual(
    ["101", "202"].map((player_id) => ({
      player_id,
      status: "success",
      provider_receipt: expect.stringMatching(/^mock-receipt:/),
    })),
  );
  expect(sent).toMatchObject([
    {
      url: `https://discord.com/api/v10/channels/${env.DISCORD_MVP_ADMIN_CHANNEL_ID}/messages`,
      method: "POST",
      body: { enforce_nonce: true, allowed_mentions: { parse: [] } },
    },
  ]);
  const content = sent[0]!.body.content;
  expect(content).toContain("Telegram");
  expect(content).toContain("STAGING MOCK");
  expect(content).toContain(event.code);
  expect(content).toContain("Player \\@everyone");
  expect(content).toContain("ID 202");
  expect(content.split(RUNTIME_FOOTER)).toHaveLength(2);
  expect(
    await db
      .prepare(
        "SELECT status,attempts,blocked_at FROM discord_output_deliveries WHERE delivery_id='held'",
      )
      .first(),
  ).toEqual({ status: "pending", attempts: 0, blocked_at: after });
});
