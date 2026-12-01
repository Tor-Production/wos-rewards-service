import { env, exports } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { TdlibPilotWindow } from "../src/tdlib-pilot";

const bearer = "synthetic-isolated-runtime-test-credential";
const source = "-1002321668147";
const stub = () => env.PILOT_WINDOW.getByName("wosrewards-48h-v1");

function sample(message_id: string) {
  return {
    chat_id: source,
    message_id,
    code: "SYNTHETIC" + message_id,
    published_at: new Date().toISOString(),
  };
}
function post(value: ReturnType<typeof sample>, credential = bearer) {
  return exports.default.fetch("https://pilot.invalid/tdlib-code", {
    method: "POST",
    headers: { authorization: "Bearer " + credential, "content-type": "application/json" },
    body: JSON.stringify(value),
  });
}

describe("isolated staging TDLib pilot", () => {
  it("limits routes, authenticates status and enforces the channel and publication floor", async () => {
    for (const route of ["/ingest", "/manual-code", "/discovered-code"]) {
      expect(
        (await exports.default.fetch("https://pilot.invalid" + route, { method: "POST" })).status,
      ).toBe(404);
    }
    expect((await exports.default.fetch("https://pilot.invalid/pilot-status")).status).toBe(401);
    expect((await exports.default.fetch("https://pilot.invalid/health")).status).toBe(200);
    expect((await post(sample("120"), "wrong")).status).toBe(401);
    expect((await post({ ...sample("121"), chat_id: "-10001" })).status).toBe(403);
    const initial = await stub().status();
    expect(initial.ends_at! - initial.starts_at!).toBe(48 * 3600);
    const historical = {
      ...sample("122"),
      published_at: new Date((initial.starts_at! - 1) * 1000).toISOString(),
    };
    expect((await post(historical)).status).toBe(410);
  });

  it("admits one concurrent post, permits its exact replay across eviction, and executes one mock job", async () => {
    const first = sample("200");
    const other = sample("201");
    const responses = await Promise.all([post(first), post(other)]);
    expect(responses.map((r) => r.status).sort()).toEqual([202, 410]);
    const winner = responses[0]!.status === 202 ? first : other;
    expect(await responses.find((r) => r.status === 202)!.json()).toEqual({ status: "accepted" });
    await evictDurableObject(stub());
    expect(await (await post(winner)).json()).toEqual({ status: "duplicate" });
    expect((await post({ ...winner, code: "CHANGED" })).status).toBe(410);
    expect((await post({ ...winner, message_id: "202" })).status).toBe(410);
    await Promise.all([stub().redeem(winner.message_id), stub().redeem(winner.message_id)]);
    const response = await exports.default.fetch("https://pilot.invalid/pilot-status", {
      headers: { authorization: "Bearer " + bearer },
    });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({
      state: "completed",
      accepted_events: 1,
      mock_successes: 1,
      message_id: winner.message_id,
      queued_at: expect.any(Number),
    });
    const receipt = await runInDurableObject(
      stub(),
      (_instance, state) =>
        state.storage.sql.exec("SELECT mock_receipt FROM pilot_window").one().mock_receipt,
    );
    expect(receipt).toBe("mock-receipt:tdlib-pilot:" + winner.message_id + ":900000000000000001");
  });

  it("recovers an accepted post after the first queue send fails, without reopening intake", async () => {
    const recovery = env.PILOT_WINDOW.getByName("queue-send-outage");
    const result = await runInDurableObject(recovery, async (_instance, state) => {
      let sends = 0;
      const queue = new Proxy(env.PILOT_JOBS, {
        get(target, key) {
          if (key !== "send") return Reflect.get(target, key);
          return async () => {
            sends++;
            if (sends === 1) throw new Error("synthetic queue outage");
          };
        },
      });
      const pilot = new TdlibPilotWindow(state, {
        PILOT_WINDOW: env.PILOT_WINDOW,
        PILOT_JOBS: queue,
        PILOT_START_UNIX: String(Math.floor(Date.now() / 1000) - 30),
        TDLIB_INGEST_SECRET: bearer,
        TDLIB_CHANNEL_ID: source,
        TDLIB_SOURCE_ENABLED: "true",
      });
      const event = sample("400");
      await expect(pilot.accept(event)).rejects.toThrow("synthetic queue outage");
      const alarm = await state.storage.getAlarm();
      const before = await pilot.status();
      const competitor = await pilot.accept(sample("401"));
      await pilot.alarm();
      const after = await pilot.status();
      const duplicate = await pilot.accept(event);
      return { sends, alarm, before, competitor, after, duplicate };
    });
    expect(result).toMatchObject({
      sends: 2,
      alarm: expect.any(Number),
      competitor: "closed",
      duplicate: "duplicate",
      before: { accepted_events: 1, queued_at: null },
      after: { accepted_events: 1, queued_at: expect.any(Number) },
    });
  });

  it("expires at the absolute deadline and cannot reopen a persisted window by changing the binding", async () => {
    const fresh = env.PILOT_WINDOW.getByName("expired-fixture");
    const states = await runInDurableObject(fresh, async (_instance, state) => {
      const make = (start: number) =>
        new TdlibPilotWindow(state, {
          PILOT_WINDOW: env.PILOT_WINDOW,
          PILOT_JOBS: env.PILOT_JOBS,
          PILOT_START_UNIX: String(start),
          TDLIB_INGEST_SECRET: bearer,
          TDLIB_CHANNEL_ID: source,
          TDLIB_SOURCE_ENABLED: "true",
        });
      const now = Math.floor(Date.now() / 1000);
      const past = make(now - 48 * 3600);
      const result = await past.accept(sample("300"));
      const expired = await past.status();
      const moved = make(now);
      return {
        result,
        expired: expired.state,
        reopened: await moved.accept(sample("301")),
        after: await moved.status(),
      };
    });
    expect(states).toMatchObject({
      result: "closed",
      expired: "expired",
      reopened: "closed",
      after: { state: "disabled", accepted_events: 0 },
    });
  });
});
