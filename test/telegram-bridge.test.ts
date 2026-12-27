import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config";
import { telegramChannel } from "../src/discovery/telegram-bridge";
import worker, { TelegramStaging } from "../src/index";
import { openTdlibDistribution } from "../src/operations/distribution";
import { seedCodes, uniqueId } from "./support/fixtures";

function utc(offset: number) {
  return new Date(Date.now() + offset).toISOString().replace(/\.\d{3}Z$/, "Z");
}

const after = utc(-3600_000);
const active = {
  ...env,
  TDLIB_BRIDGE_AFTER: after,
  DISCORD_DELIVERY_ENABLED: true,
  DISCORD_BOT_TOKEN: "synthetic-test-only",
} as Env;

function receiver(overrides: Record<string, unknown> = {}) {
  return new TelegramStaging(createExecutionContext(), { ...active, ...overrides });
}

function post() {
  return {
    chat_id: telegramChannel,
    message_id: ((BigInt(uniqueId()) % BigInt(Number.MAX_SAFE_INTEGER)) + 1n).toString(),
    code: `Bridge_${uniqueId()}`,
    published_at: utc(-1000),
  };
}

async function receipt(code: string) {
  return env.STAGING_DB.prepare("SELECT status,operation_id FROM tdlib_code_events WHERE code=?1")
    .bind(code)
    .first();
}

describe("private Telegram staging RPC", () => {
  it("is off by default even over RPC and does not expose the bridge over HTTP", async () => {
    const data = post();
    expect(await exports.TelegramStaging.acceptTelegram(data, after)).toBe("unavailable");
    for (const route of ["/tdlib-code", "/acceptTelegram"]) {
      const response = await worker.fetch(
        new Request("https://fixture.invalid" + route, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(data),
        }),
        active,
        createExecutionContext(),
      );
      expect(response.status).toBe(404);
    }
    expect(await receipt(data.code)).toBeNull();
  });

  it("requires the identical active UTC second on both Workers", async () => {
    const data = post();
    for (const cutoff of [
      undefined,
      "",
      "2026-02-29T00:00:00Z",
      "2026-02-01T00:00:00+00:00",
      after.replace("Z", ".000Z"),
      utc(10_000),
    ]) {
      const rpc = receiver({ TDLIB_BRIDGE_AFTER: cutoff });
      expect(await rpc.acceptTelegram(data, after)).toBe("unavailable");
      expect(await rpc.acceptTelegram(data, cutoff as string)).toBe("unavailable");
    }
    expect(await receiver().acceptTelegram(data, utc(-7200_000))).toBe("unavailable");
    expect(await receipt(data.code)).toBeNull();
  });

  it("refuses other environments, real providers, disabled output and competing sources", async () => {
    const data = post();
    for (const overrides of [
      { ENVIRONMENT: "production" },
      { PROVIDER_MODE: "real" },
      { PRODUCTION_REDEMPTION_ENABLED: true },
      { DISCORD_DELIVERY_ENABLED: false },
      { DISCORD_BOT_TOKEN: "" },
      { TDLIB_SOURCE_ENABLED: true },
      { COMMUNITY_JSON_SOURCE_ENABLED: true },
      { RSS_SOURCE_ENABLED: true },
      { TELEGRAM_SOURCE_ENABLED: true },
      { CODE_DISCOVERY_ENABLED: true },
    ]) {
      expect(await receiver(overrides).acceptTelegram(data, after)).toBe("unavailable");
    }
    expect(await receipt(data.code)).toBeNull();
  });

  it("rechecks the pinned channel, minimal payload, strict cutoff and freshness at receipt", async () => {
    const data = post();
    const rpc = receiver();
    for (const invalid of [
      { ...data, chat_id: "-1002321668148" },
      { ...data, message_id: "01" },
      { ...data, code: "bad code" },
      { ...data, text: "ignored" },
      { ...data, published_at: utc(-3601_000) },
      { ...data, published_at: after },
      { ...data, published_at: utc(120_000) },
    ]) {
      expect(await rpc.acceptTelegram(invalid, after)).toBe("rejected");
    }
    const earlier = utc(-72 * 3600_000);
    expect(
      await receiver({ TDLIB_BRIDGE_AFTER: earlier }).acceptTelegram(
        { ...data, published_at: utc(-49 * 3600_000) },
        earlier,
      ),
    ).toBe("rejected");
    expect(await receipt(data.code)).toBeNull();
    expect(await rpc.acceptTelegram({ ...data, published_at: utc(-3599_000) }, after)).toBe(
      "accepted",
    );
  });

  it("reconciles only the exact D1 receipt after a lost reply crosses the 48-hour limit", async () => {
    const activation = utc(-72 * 3600_000);
    const rpc = receiver({ TDLIB_BRIDGE_AFTER: activation });
    const data = { ...post(), published_at: utc(-48 * 3600_000 - 30_000) };
    // Main staging committed with 30 seconds to spare, then the reply was lost.
    const original = await openTdlibDistribution(
      env.STAGING_DB,
      loadConfig(active),
      data,
      new Date(Date.now() - 60_000),
      "bridge",
    );
    expect(original.kind).toBe("accepted");
    expect(await rpc.acceptTelegram(data, activation)).toBe("duplicate");
    for (const changed of [
      { ...data, code: post().code },
      { ...data, message_id: post().message_id },
      { ...data, published_at: utc(-49 * 3600_000) },
    ]) {
      expect(await rpc.acceptTelegram(changed, activation)).toBe("rejected");
    }
    expect(
      await env.STAGING_DB.prepare("SELECT COUNT(*) AS n FROM tdlib_code_events WHERE code=?1")
        .bind(data.code)
        .first("n"),
    ).toBe(1);
    expect(await receipt(data.code)).toEqual({
      status: "accepted",
      operation_id: original.kind === "accepted" ? original.operationId : null,
    });
  });

  it("keeps one operation for concurrent retries, edits and a second post with the same code", async () => {
    const data = post();
    const rpc = receiver();
    const send = () => rpc.acceptTelegram(data, after);
    expect((await Promise.all([send(), send()])).sort()).toEqual(["accepted", "duplicate"]);
    const edited = post();
    expect(await rpc.acceptTelegram({ ...data, code: edited.code }, after)).toBe("duplicate");
    expect(await receipt(edited.code)).toBeNull();
    expect(await rpc.acceptTelegram({ ...post(), code: data.code }, after)).toBe("duplicate");
    expect(
      await env.STAGING_DB.prepare("SELECT COUNT(*) AS n FROM operations WHERE trigger_ref=?1")
        .bind(data.code)
        .first("n"),
    ).toBe(1);
  });

  it("leaves known codes and withdrawn community codes unchanged", async () => {
    const db = env.STAGING_DB;
    const known = post();
    await seedCodes(db, [known.code]);
    const old = post();
    const source = "community-json-wosc-staging";
    await db.batch([
      db
        .prepare(
          `INSERT OR IGNORE INTO community_json_source_state(source_id,next_fetch_at,updated_at)
        VALUES (?1,?2,?2)`,
        )
        .bind(source, after),
      db
        .prepare(
          `INSERT INTO community_json_code_observations
        (source_id,code,first_source_updated_at,first_source_seen_at,first_observed_at,baseline,source_active)
        VALUES (?1,?2,?3,?3,?3,0,0)`,
        )
        .bind(source, old.code, after),
      db
        .prepare(
          `INSERT INTO gift_codes(code,status,discovered_at,source)
        VALUES (?1,'disabled',?2,?3)`,
        )
        .bind(old.code, after, source),
    ]);
    for (const event of [known, old]) {
      expect(await receiver().acceptTelegram(event, after)).toBe("duplicate");
      expect(await receipt(event.code)).toEqual({ status: "duplicate_code", operation_id: null });
    }
    expect(
      await db
        .prepare("SELECT status FROM gift_codes WHERE code=?1")
        .bind(old.code)
        .first("status"),
    ).toBe("disabled");
  });

  it("signals transient database failures for queue retry without losing the code", async () => {
    const data = post();
    const offline = receiver({ STAGING_DB: null });
    expect(await offline.acceptTelegram(data, after)).toBe("unavailable");
    expect(await receipt(data.code)).toBeNull();
    expect(await receiver().acceptTelegram(data, after)).toBe("accepted");
  });
});
