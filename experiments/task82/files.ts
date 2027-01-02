import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TdlibCodeEvent } from "../../src/discovery/tdlib";
import type { AttemptResult } from "../../src/telegram-rest/next-gift";

export type Observation = {
  phase: "reserved" | "signing" | "transport" | "response";
  httpStatus: number | null;
};

function exclusive(file: string, record: unknown): boolean {
  let fd: number;
  try {
    fd = openSync(file, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  // A partial or empty marker also consumes the attempt. Never remove it.
  try {
    writeFileSync(fd, JSON.stringify(record));
    fsyncSync(fd);
    return true;
  } finally {
    closeSync(fd);
  }
}

export function claimFiles(directory: string) {
  let owner = false;
  const path = (name: string) => join(directory, name + ".json");
  const disabled = () =>
    existsSync(path("stop")) || existsSync(path("result")) || existsSync(path("blocked"));
  const spent = () => existsSync(path("reserved"));
  const pin = (event: TdlibCodeEvent) => {
    if (disabled() || spent()) return false;
    return (
      exclusive(path("gift"), event) || readFileSync(path("gift"), "utf8") === JSON.stringify(event)
    );
  };
  return {
    disabled,
    spent,
    pin,
    reserve: async (event: TdlibCodeEvent) => {
      if (!pin(event) || disabled()) return false;
      if (!exclusive(path("reserved"), { at: new Date().toISOString(), message: event.message_id }))
        return false;
      owner = !disabled();
      return owner;
    },
    stop: () => exclusive(path("stop"), { at: new Date().toISOString() }),
    finish: (outcome: AttemptResult, observation?: Observation) => {
      if (outcome === "blocked") {
        if (!spent()) exclusive(path("blocked"), { at: new Date().toISOString() });
      } else if (owner && outcome !== "spent") {
        exclusive(path("result"), {
          at: new Date().toISOString(),
          outcome,
          phase: observation?.phase,
          httpStatus: observation?.httpStatus,
        });
      }
    },
  };
}
