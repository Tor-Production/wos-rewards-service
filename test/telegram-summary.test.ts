import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { acceptRegistrationEvent } from "../src/ingest/acceptance";
import { parseRegistration } from "../src/ingest/registration-parser";
import { expandPage, openTdlibDistribution } from "../src/operations/distribution";
import { RUNTIME_FOOTER, summaryPage } from "../src/operations/summary";
import { FIXTURE_NOW, makeEvent, seedCodes, testConfig } from "./support/fixtures";

const stamp = FIXTURE_NOW.toISOString();
const event = {
  chat_id: "-1001234567890",
  message_id: "1",
  code: "Test_Code",
  published_at: stamp,
};

it("keeps later mixed-source registration results labelled as simulations", async () => {
  const db = env.THROUGHPUT_DB;
  const manual = "M".repeat(31) + "_";
  await seedCodes(db, [manual]);
  await db
    .prepare(
      "INSERT INTO gift_codes(code,status,discovered_at,source) VALUES (?1,'active',?2,'tdlib-staging')",
    )
    .bind("From_Telegram", stamp)
    .run();
  const registration = makeEvent({ content: "123 7 New Player" });
  const config = testConfig();
  const result = await acceptRegistrationEvent({
    db,
    config,
    event: registration,
    parsed: parseRegistration(registration.content, config.defaultState),
    acceptanceClass: "normal",
    now: FIXTURE_NOW,
    attemptRunId: "local",
  });
  expect(result.kind).toBe("accepted_valid");
  // Changing availability after the snapshot must not change the summary.
  await db.prepare("UPDATE gift_codes SET status='expired' WHERE code='From_Telegram'").run();
  await db.prepare("UPDATE operation_items SET status='success'").run();
  for (let step = 0; step < 6; step++) await summaryPage(db, stamp);
  const content = await db
    .prepare("SELECT content FROM discord_output_deliveries")
    .first<string>("content");
  expect(content).toContain("STAGING MOCK\nNew Player\n2 simulated successes");
  expect(content).toContain("From\\_Telegram — mock success");
  expect(content).toContain(`${"M".repeat(31)}\\_ — mock success`);
  expect(content).not.toMatch(/applied/i);
});

it("labels every capped Telegram summary chunk and includes one final registration footer", async () => {
  const db = env.STAGING_DB;
  const config = testConfig({ discordMessageMaxLength: 500, summaryMaxChunks: 2 });
  const ids = Array.from({ length: 12 }, (_, i) => String(i + 10));
  await db
    .prepare(
      "INSERT INTO players(player_id,state,display_name,created_at,updated_at) SELECT value,'0',?1,?2,?2 FROM json_each(?3)",
    )
    .bind("漢😀_*".repeat(12), stamp, JSON.stringify(ids))
    .run();
  await openTdlibDistribution(db, config, event, FIXTURE_NOW, "bridge");
  await expandPage(db, stamp);
  await db.prepare("UPDATE operation_items SET status='success'").run();
  for (let step = 0; step < 6; step++) await summaryPage(db, stamp);
  const rows = (
    await db
      .prepare("SELECT content,channel_id FROM discord_output_deliveries ORDER BY chunk_index")
      .all<{ content: string; channel_id: string }>()
  ).results;
  expect(rows).toHaveLength(2);
  for (const { content, channel_id } of rows) {
    expect(channel_id).toBe(config.discordMvpAdminChannelId);
    expect(content.length).toBeLessThanOrEqual(500);
    expect(content).toContain("Telegram · STAGING MOCK\nCode Test\\_Code\n12 simulated successes");
    expect(content).toContain(" — mock success");
    expect(content).not.toMatch(/applied/i);
  }
  expect(rows[0]!.content).not.toContain(RUNTIME_FOOTER);
  expect(rows[1]!.content).toContain("more not listed");
  expect(rows[1]!.content.split(RUNTIME_FOOTER)).toHaveLength(2);
});

it("also identifies the simulation when the Telegram player snapshot is empty", async () => {
  const db = env.PHASE4_DB;
  await openTdlibDistribution(db, testConfig(), event, FIXTURE_NOW, "bridge");
  await expandPage(db, stamp);
  for (let step = 0; step < 3; step++) await summaryPage(db, stamp);
  const content = await db
    .prepare("SELECT content FROM discord_output_deliveries")
    .first("content");
  expect(content).toContain("Telegram · STAGING MOCK\nCode Test\\_Code\n0 simulated successes");
  expect(content).toContain(RUNTIME_FOOTER);
});
