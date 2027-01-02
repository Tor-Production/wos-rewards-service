import { afterEach, expect, it, vi } from "vitest";

vi.mock("node:os", () => ({ homedir: () => "empty-home" }));
vi.mock("node:fs", () => ({ existsSync: () => false }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

it.each(["--watch", "--check", "--stop", "--status"])(
  "stays closed with no local markers for %s",
  async (flag) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubGlobal("process", { ...process, argv: ["node", "driver.mjs", flag] });
    await import("./driver");
    expect(log).toHaveBeenCalledExactlyOnceWith(
      flag === "--status"
        ? JSON.stringify({
            status: "closed",
            localReservation: false,
            localResult: false,
            localStop: false,
          })
        : "closed",
    );
  },
);
