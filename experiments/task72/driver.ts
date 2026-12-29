import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { oneShot } from "../task69/guard.js";
import { requireMatch } from "../task69/selection.js";
import { checkIntake, formObservation } from "./readiness.js";

const root = "C:/Users/morta/AppData/Local/wos-rewards-service/one-shot-72";
const args = process.argv.slice(2);

function review() {
  const file = join(root, "review.json");
  const stat = lstatSync(file);
  requireMatch(stat.isFile() && stat.size <= 65536);
  return JSON.parse(readFileSync(file, "utf8")) as unknown;
}

async function observe() {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await terminal.question(
      "Claim consumed. Confirm the verified form once. Enter form_success, form_already_redeemed or unknown. ",
      { signal: AbortSignal.timeout(120_000) },
    );
  } finally {
    terminal.close();
  }
}

try {
  requireMatch(process.platform === "win32" && lstatSync(root).isDirectory() && args.length <= 1);
  const guard = oneShot(root, "wos-72");
  const mode = args[0] ?? "--status";
  if (mode === "--probe" && guard.status() === "waiting_for_first_code") {
    // Resolve the existing status helper from the built entry point, not the caller's cwd.
    const helper = fileURLToPath(
      new URL("../../../../scripts/tdlib_live_stage.py", import.meta.url),
    );
    const data = execFileSync("python", [helper, "status"], {
      timeout: 20_000,
      windowsHide: true,
      encoding: "utf8",
      maxBuffer: 65536,
      stdio: ["ignore", "pipe", "pipe"],
    });
    console.log(JSON.stringify({ status: checkIntake(JSON.parse(data) as unknown) }));
  } else {
    if (mode === "--select") guard.select(review(), Date.now());
    else if (mode === "--record-form") {
      requireMatch(process.stdin.isTTY === true && process.stdout.isTTY === true);
      const outcome = await guard.submit(review(), formObservation(observe));
      console.log(JSON.stringify({ source: "supervised_form", outcome, mailConfirmed: false }));
    } else requireMatch(mode === "--status" || mode === "--probe");
    console.log(JSON.stringify({ status: guard.status() }));
  }
} catch {
  console.error("Scope #72 blocked or interrupted. Check the claim. Do not submit or retry.");
  process.exitCode = 1;
}
