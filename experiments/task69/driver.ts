import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { oneShot } from "./guard.js";
import { requireMatch } from "./selection.js";

// Private files must remain outside version control and be shared by all local worktrees.
// This command only checks the private scope or locks a reviewed candidate. No live flag.
const root = "C:/Users/morta/AppData/Local/wos-rewards-service/one-shot-69";
try {
  requireMatch(process.platform === "win32" && lstatSync(root).isDirectory());
  const guard = oneShot(root);
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--select") {
    const file = join(root, "review.json");
    const stat = lstatSync(file);
    requireMatch(stat.isFile() && stat.size <= 65536);
    guard.select(JSON.parse(readFileSync(file, "utf8")) as unknown, Date.now());
  } else requireMatch(args.length === 0);
  console.log(JSON.stringify({ status: guard.status(), liveEnabled: false }));
} catch {
  console.error("One-shot preparation blocked. No submission.");
  process.exitCode = 1;
}
