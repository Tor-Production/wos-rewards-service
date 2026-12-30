import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import type { PlayerRef } from "../../src/domain/whiteout-provider";
import {
  after82,
  firstGiftQuery,
  redeemNextGift,
  selectNextGift,
} from "../../src/telegram-rest/next-gift";
import { claimFiles } from "./files";
import { sendOnce } from "./transport";
import { verifyInbox } from "./inbox";

const directory = join(homedir(), "AppData/Local/wos-rewards-service/rest-82");
const files = claimFiles(directory);
const hash = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const now = () => new Date();
const run = promisify(execFile);

// This fingerprint includes a private random nonce. Editing scope or moving
// the cutoff can never silently switch the player or allow a second attempt.
function approved(): PlayerRef {
  const input = readFileSync(join(directory, "approval.json"), "utf8");
  if (
    process.platform !== "win32" ||
    hash(input) !== "5bcec7d61ba2cb15d7ba2179779831e942285123f867178a314bb66191b7fce6"
  )
    throw Error("invalid_scope");
  const { scope, after, maxRequests, playerId, state } = JSON.parse(input);
  if (
    scope !== "rest-82" ||
    after !== after82 ||
    maxRequests !== 1 ||
    !/^\d{1,20}$/.test(playerId) ||
    !/^\d{1,10}$/.test(state)
  )
    throw Error("invalid_scope");
  return { playerId, state };
}

async function check(probe = false) {
  const { playerId, state } = approved();
  const sql = firstGiftQuery.replaceAll("?1", `'${playerId}'`).replaceAll("?2", `'${state}'`);
  const { stdout } = await run(
    process.execPath,
    [
      resolve("node_modules/wrangler/bin/wrangler.js"),
      "d1",
      "execute",
      "STAGING_DB",
      "--env",
      "staging",
      "--remote",
      "--json",
      "--command",
      sql,
    ],
    {
      windowsHide: true,
      timeout: 60000,
      maxBuffer: 256000,
      env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
    },
  );
  const response = JSON.parse(stdout);
  if (
    !Array.isArray(response) ||
    response.length !== 1 ||
    response[0]?.success !== true ||
    !Array.isArray(response[0].results)
  )
    throw Error("registry_unavailable");
  const selection = selectNextGift(response[0].results, now());
  if (!probe && selection.status !== "ready") return selection;
  const intake = await run("python", [resolve("scripts/tdlib_live_stage.py"), "status"], {
    windowsHide: true,
    timeout: 45000,
    maxBuffer: 256000,
  });
  return verifyInbox(selection, JSON.parse(intake.stdout));
}

// Same in-memory public protocol input as #78, additionally verified against
// the source-content digest in §16. Never execute or persist the source.
async function signer() {
  const source = await fetch(
    "https://raw.githubusercontent.com/justncodes/wos-giftcode/4356d49368ecda16f4a0f0028de75a296da9dc9b/redeem_codes.py",
    { redirect: "error", signal: AbortSignal.timeout(15000) },
  );
  if (!source.ok) throw Error("signer_unavailable");
  const body = await source.text();
  if (hash(body) !== "dfed6b68f312eaaabee766f9202bb47a7ceac44a58fc01222994e8f4f743ae75")
    throw Error("source_mismatch");
  const material = /^WOS_ENCRYPT_KEY = "([^"\r\n]+)"$/m.exec(body)?.[1];
  if (!material) throw Error("signer_unavailable");
  return async (canonical: string) =>
    createHash("md5")
      .update(canonical + material)
      .digest("hex");
}

function report(status: string) {
  const temp = join(directory, `heartbeat-${process.pid}.tmp`);
  writeFileSync(temp, JSON.stringify({ pid: process.pid, status, at: now().toISOString() }));
  renameSync(temp, join(directory, "heartbeat.json"));
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 1 || !["--check", "--watch", "--stop"].includes(args[0]!)) return "disabled";
  if (args[0] === "--stop") {
    files.stop();
    return files.spent() ? "spent" : "stopped";
  }
  if (files.disabled() || files.spent()) return "closed";
  const player = approved();
  const sign = await signer();
  if (args[0] === "--check") return "preflight_" + (await check(true)).status;

  while (!files.disabled() && !files.spent()) {
    // Only an unavailable registry read can be retried, before any provider
    // invocation. No game error ever re-enters the polling loop.
    const selection = await check().catch(() => null);
    if (selection?.status === "blocked") {
      files.finish("blocked");
      return "blocked";
    }
    if (selection?.status === "ready") {
      if (!files.pin(selection.event)) return "pin_conflict_or_closed";
      const result = await redeemNextGift(selection.event, {
        player,
        check,
        now,
        client: { sign, send: sendOnce },
        reserve: files.reserve,
      });
      if (result === "recheck") {
        report("rechecking");
        await sleep(60_000);
        continue;
      }
      files.finish(result);
      return result;
    }
    report(selection ? "waiting" : "registry_unavailable");
    await sleep(180_000);
  }
  return "closed";
}

try {
  const status = await main();
  if (process.argv[2] === "--watch") report(status);
  else console.log(status);
} catch {
  if (process.argv[2] === "--watch") {
    try {
      report(files.spent() ? "uncertain" : "preflight_failed");
    } catch {
      /* private storage unavailable */
    }
  } else console.log("preflight_failed");
  process.exitCode = 1;
}
