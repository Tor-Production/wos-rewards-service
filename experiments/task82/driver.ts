import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// #82 was consumed on 2026-12-31. This command is permanently read-only,
// including on a machine with no private directory or incomplete markers.
// The historical --watch command must never load a signer or a transport.
if (process.argv[2] === "--status") {
  const directory = join(homedir(), "AppData/Local/wos-rewards-service/rest-82");
  const has = (name: string) => existsSync(join(directory, name + ".json"));
  console.log(
    JSON.stringify({
      status: "closed",
      localReservation: has("reserved"),
      localResult: has("result"),
      localStop: has("stop"),
    }),
  );
} else {
  console.log("closed");
}
