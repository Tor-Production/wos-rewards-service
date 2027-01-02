import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { claimFiles } from "./files";
import { rehearse } from "./rehearsal";

let directory: string;
const gift = {
  chat_id: "-1002321668147",
  message_id: "524288000",
  published_at: "2026-12-30T23:00:00Z",
  code: "TestGift82",
};
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "rest82-test-"));
});
afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});
it("pins one receipt, consumes one durable slot and never reopens it", async () => {
  const a = claimFiles(directory),
    b = claimFiles(directory);
  expect(a.pin(gift)).toBe(true);
  expect(await b.reserve({ ...gift, code: "Other82" })).toBe(false);
  expect(await Promise.all([a.reserve(gift), b.reserve(gift)])).toEqual([true, false]);
  expect(await claimFiles(directory).reserve(gift)).toBe(false);
});
it("treats a partial reservation write as spent", async () => {
  writeFileSync(join(directory, "reserved.json"), "");
  expect(await claimFiles(directory).reserve(gift)).toBe(false);
});
it("honors stop even when the gift was pinned", async () => {
  const a = claimFiles(directory);
  expect(a.pin(gift)).toBe(true);
  expect(a.stop()).toBe(true);
  expect(await claimFiles(directory).reserve(gift)).toBe(false);
});
it("only the reservation owner can commit the final observation", async () => {
  const a = claimFiles(directory),
    b = claimFiles(directory);
  expect(await a.reserve(gift)).toBe(true);
  b.finish("blocked");
  b.finish("uncertain");
  a.finish("success");
  expect(JSON.parse(readFileSync(join(directory, "result.json"), "utf8")).outcome).toBe("success");
});

function fixture() {
  return {
    files: claimFiles(directory),
    now: () => new Date("2026-12-30T23:00:03Z"),
    player: { playerId: "123456", state: "789" },
    readInbox: async () => ({
      accepted_events: 12,
      bridge_pending: 0,
      recent: [
        { ...gift, original_message_id: gift.message_id, bridge_status: "accepted" },
        { message_id: "523239424" },
      ],
    }),
    readRegistry: async () => ({ status: "ready" as const, event: gift }),
    client: {
      sign: vi.fn(async () => "a".repeat(32)),
      send: vi.fn(async () => new Response("private response")),
    },
  };
}

it("blocks a State change during the inbox read before reserving", async () => {
  const f = fixture();
  let registeredState = f.player.state;
  const outcome = await rehearse(gift, {
    ...f,
    readInbox: async () => {
      const receipts = await f.readInbox();
      registeredState = "123";
      return receipts;
    },
    readRegistry: async () =>
      registeredState === f.player.state ? f.readRegistry() : { status: "blocked" },
  });
  expect(outcome).toBe("blocked");
  expect(f.files.spent()).toBe(false);
  expect(f.client.sign).not.toHaveBeenCalled();
  expect(f.client.send).not.toHaveBeenCalled();
});

it.each([
  ["signing", null],
  ["transport", null],
  ["response", 403],
  ["response", 200],
] as const)(
  "records only phase %s and HTTP status %s on uncertainty",
  async (phase, httpStatus) => {
    const f = fixture();
    if (phase === "signing") f.client.sign.mockRejectedValueOnce(Error("private input"));
    if (phase === "transport") f.client.send.mockRejectedValueOnce(Error("private request"));
    if (httpStatus)
      f.client.send.mockResolvedValueOnce(new Response("private body", { status: httpStatus }));
    expect(await rehearse(gift, f)).toBe("uncertain");
    expect(await rehearse(gift, fixture())).toBe("spent");
    expect(f.client.send).toHaveBeenCalledTimes(phase === "signing" ? 0 : 1);
    expect(JSON.parse(readFileSync(join(directory, "result.json"), "utf8"))).toEqual({
      at: expect.any(String),
      outcome: "uncertain",
      phase,
      httpStatus,
    });
  },
);
