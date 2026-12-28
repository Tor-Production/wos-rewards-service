import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { supervisedForm } from "./form.js";
import { oneShot } from "./guard.js";
import { requireMatch } from "./selection.js";

// Private files must remain outside version control and be shared by all local worktrees.
// The terminal can record a supervised form submission. It cannot contact the game.
const root = "C:/Users/morta/AppData/Local/wos-rewards-service/one-shot-69";
const recording = process.argv.length === 3 && process.argv[2] === "--record-form";
try {
  requireMatch(process.platform === "win32" && lstatSync(root).isDirectory());
  const guard = oneShot(root);
  const args = process.argv.slice(2);
  if (recording || (args.length === 1 && args[0] === "--select")) {
    const file = join(root, "review.json");
    const stat = lstatSync(file);
    requireMatch(stat.isFile() && stat.size <= 65536);
    const evidence: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (recording) {
      requireMatch(process.stdin.isTTY === true && process.stdout.isTTY === true);
      const form = supervisedForm(async () => {
        const terminal = createInterface({ input: process.stdin, output: process.stdout });
        try {
          return await terminal.question(
            "Claim consumed. Confirm the verified form once. Enter form_success, form_already_redeemed or unknown. ",
            { signal: AbortSignal.timeout(120_000) },
          );
        } finally {
          terminal.close();
        }
      });
      const outcome = await guard.submit(evidence, form);
      console.log(JSON.stringify({ source: "supervised_form", outcome, mailConfirmed: false }));
    } else guard.select(evidence, Date.now());
  } else requireMatch(args.length === 0);
  console.log(JSON.stringify({ status: guard.status(), liveEnabled: false }));
} catch {
  console.error(
    recording
      ? "Recording blocked or interrupted. Check the claim. Do not submit or retry."
      : "One-shot preparation blocked. No submission.",
  );
  process.exitCode = 1;
}
