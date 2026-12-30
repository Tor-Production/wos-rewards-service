import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { dispatchOutput } from "../src/discord/delivery";
import { telegramChannel } from "../src/discovery/telegram-bridge";
import { expandPage, openTdlibDistribution } from "../src/operations/distribution";
import { RUNTIME_FOOTER, summaryPage } from "../src/operations/summary";
import { FIXTURE_NOW, seedPlayer, testConfig } from "./support/fixtures";

const stamp = FIXTURE_NOW.toISOString();
const config = testConfig({ discordMessageMaxLength: 500, summaryMaxChunks: 2 });
const gift = "Mixed_Case-21";

// Each case owns a separate local ledger. Only the renderer is under test here.
async function prepare(db: D1Database, code = gift) {
  const event = { chat_id: telegramChannel, message_id: "21", published_at: stamp, code };
  await openTdlibDistribution(db, config, event, FIXTURE_NOW, "bridge");
  await db
    .prepare(
      `UPDATE operations SET summary_context=json_patch(summary_context,
      '{"telegramMock":null,"telegramRest":true}')`,
    )
    .run();
  await expandPage(db, stamp);
}

it("sends API statuses separately with no mentions or second delivery", async () => {
  const db = env.PHASE4_DB;
  await seedPlayer(db, "301", "7", "Ice_*");
  await seedPlayer(db, "302", "7");
  await seedPlayer(db, "303", "7", "@everyone");
  await seedPlayer(db, "304", "7", "Snow");
  await prepare(db);
  await db
    .prepare(
      `UPDATE operation_items SET status=CASE player_id
       WHEN '301' THEN 'success' WHEN '302' THEN 'already_redeemed' ELSE 'permanent_failure' END,
       reason_code=CASE player_id WHEN '303' THEN 'outcome_uncertain' WHEN '304' THEN 'code_invalid' END`,
    )
    .run();
  for (let step = 0; step < 6; step++) await summaryPage(db, stamp);
  const discord = vi.fn(async (_request: Request) => Response.json({ id: "321" }));
  await dispatchOutput(db, config, () => FIXTURE_NOW, discord);
  await dispatchOutput(db, config, () => FIXTURE_NOW, discord);
  expect(discord).toHaveBeenCalledOnce();
  const request = discord.mock.calls[0]![0];
  expect(request.url).toBe(
    `https://discord.com/api/v10/channels/${config.discordMvpAdminChannelId}/messages`,
  );
  expect(await request.json()).toEqual({
    allowed_mentions: { parse: [] },
    enforce_nonce: true,
    nonce: expect.stringMatching(/^.+$/),
    content: [
      "Telegram · REST (staging)",
      "Code `Mixed_Case-21`",
      "1 API success, 1 already redeemed, 1 failed, 1 needs verification, 0 unfinished.",
      "(part 1/1)",
      "Ice\\_\\* — API success",
      "ID 302 — already redeemed",
      "\\@everyone — verification needed",
      "Snow — failed",
      RUNTIME_FOOTER,
    ].join("\n"),
  });
});

it("preserves the entire gift on every capped chunk and the footer only on the last", async () => {
  const db = env.THROUGHPUT_DB;
  const code = "Aa-" + "_".repeat(61);
  const ids = Array.from({ length: 12 }, (_, i) => String(i + 10));
  await db
    .prepare(
      "INSERT INTO players(player_id,state,display_name,created_at,updated_at) SELECT value,'7',?1,?2,?2 FROM json_each(?3)",
    )
    .bind("漢😀_*".repeat(12), stamp, JSON.stringify(ids))
    .run();
  await prepare(db, code);
  await db.prepare("UPDATE operation_items SET status='already_redeemed'").run();
  for (let step = 0; step < 7; step++) await summaryPage(db, stamp);
  const rows = (
    await db
      .prepare("SELECT content FROM discord_output_deliveries ORDER BY chunk_index")
      .all<{ content: string }>()
  ).results;
  expect(rows).toHaveLength(2);
  for (const { content } of rows) {
    expect(content.length).toBeLessThanOrEqual(500);
    expect(content).toContain(
      `Telegram · REST (staging)\nCode \`${code}\`\n0 API successes, 12 already redeemed`,
    );
    expect(content).toContain(" — already redeemed");
    expect(content).not.toMatch(/mock|simulat|applied/i);
  }
  expect(rows[0]!.content).not.toContain(RUNTIME_FOOTER);
  expect(rows[1]!.content).toContain("more not listed");
  expect(rows[1]!.content.split(RUNTIME_FOOTER)).toHaveLength(2);
});

it("rejects conflicting sources or changed gift identity before building an empty report", async () => {
  const db = env.STAGING_DB;
  await prepare(db);
  const ctx = JSON.parse(
    (await db.prepare("SELECT summary_context FROM operations").first<string>("summary_context"))!,
  );
  const write = (changes: Record<string, unknown>) =>
    db
      .prepare("UPDATE operations SET summary_context=?1")
      .bind(JSON.stringify({ ...ctx, ...changes }))
      .run();
  for (const changes of [
    { telegramMock: true },
    { code: gift.toLowerCase() },
    { code: "`@everyone" },
  ]) {
    await write(changes);
    await expect(summaryPage(db, stamp)).rejects.toThrow("summary_context_invalid");
  }
  expect((await db.prepare("SELECT 1 FROM discord_output_deliveries").all()).results).toHaveLength(
    0,
  );
  await write({});
  for (let step = 0; step < 3; step++) await summaryPage(db, stamp);
  expect(
    await db.prepare("SELECT content FROM discord_output_deliveries").first("content"),
  ).toContain("0 API successes, 0 already redeemed, 0 failed, 0 need verification, 0 unfinished.");
});
