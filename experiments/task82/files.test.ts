import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { claimFiles } from "./files";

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
