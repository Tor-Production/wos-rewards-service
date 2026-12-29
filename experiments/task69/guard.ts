import { closeSync, fsyncSync, openSync, readFileSync, writeFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { WhiteoutProvider } from "../../src/domain/whiteout-provider.js";
import { lockedPost, record, requireMatch, selectFirst, type Scope } from "./selection.js";

// Explicit opt-in prevents accidentally passing the default staging provider.
// The transport must independently enforce these limits.
export interface SingleSubmissionProvider extends WhiteoutProvider {
  readonly scope: Scope;
  readonly maxRequests: 1;
  readonly automaticRetries: 0;
  readonly redirect: "error";
}

// A partial file also closes this step. Never replace or truncate it on recovery.
function createOnce(file: string, value: unknown) {
  const fd = openSync(file, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function present(path: string) {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function readText(file: string) {
  const stat = lstatSync(file);
  requireMatch(stat.isFile() && stat.size <= 65536);
  return readFileSync(file, "utf8");
}

// The CLI uses exactly one per-user directory across worktrees. Tests use disposable directories.
export function oneShot(directory: string, reference: Scope = "wos-69") {
  requireMatch(reference === "wos-69" || reference === "wos-72");
  const path = (name: string) => join(directory, name + ".json");
  const owner = () => {
    const raw = readText(path("owner"));
    requireMatch(
      createHash("sha256").update(raw).digest("hex") === readText(join(directory, "owner.sha256")),
    );
    const value = record(JSON.parse(raw) as unknown);
    requireMatch(
      value.reference === reference && value.maxSubmissions === 1 && value.automaticRetries === 0,
    );
    const { playerId, state } = value;
    requireMatch(typeof playerId === "string" && /^[1-9]\d{0,19}$/.test(playerId));
    requireMatch(typeof state === "string" && /^[1-9]\d{0,9}$/.test(state));
    return { playerId, state };
  };

  const stopped = () => present(path("stop")) || present(path("result"));
  const closed = () => present(path("attempt")) || stopped();
  const selection = (evidence: unknown, now: number) => ({
    reference,
    player: owner(),
    post: selectFirst(evidence, now, reference),
  });
  const check = (evidence: unknown, now: number) => {
    requireMatch(!closed());
    const approved = selection(evidence, now);
    requireMatch(readText(path("candidate")) === JSON.stringify(approved));
    return approved;
  };

  return {
    status() {
      if (closed()) return "closed";
      const player = owner();
      if (!present(path("candidate"))) return "waiting_for_first_code";
      const raw = readText(path("candidate"));
      const post = lockedPost(record(JSON.parse(raw) as unknown).post, reference);
      requireMatch(raw === JSON.stringify({ reference, player, post }));
      return "candidate_locked";
    },
    select(evidence: unknown, now: number) {
      requireMatch(!closed());
      const approved = selection(evidence, now);
      if (!present(path("candidate"))) createOnce(path("candidate"), approved);
      check(evidence, now);
    },
    // No network implementation is selected here. A permitted transport must also guarantee
    // one physical submission per invocation. This boundary never retries or follows up.
    async submit(
      evidence: unknown,
      provider: SingleSubmissionProvider,
      clock: () => number = Date.now,
    ) {
      const redeem = provider.redeem;
      requireMatch(
        provider.scope === reference &&
          provider.maxRequests === 1 &&
          provider.automaticRetries === 0 &&
          provider.redirect === "error" &&
          typeof redeem === "function",
      );
      const approved = check(evidence, clock());
      createOnce(path("attempt"), {
        reference,
        at: new Date(clock()).toISOString(),
        budgetConsumed: true,
      });
      let outcome: "success" | "already_redeemed" | "verification_required" =
        "verification_required";
      try {
        // The exclusive durable claim precedes any possible effect, even on process loss.
        requireMatch(JSON.stringify(selection(evidence, clock())) === JSON.stringify(approved));
        requireMatch(readText(path("candidate")) === JSON.stringify(approved));
        const { player, post } = approved;
        requireMatch(!stopped());
        const result = await redeem.call(
          provider,
          player,
          post.code,
          "redeem:v1:" + player.playerId + ":" + post.code,
        );
        if (result.outcome === "success" || result.outcome === "already_redeemed") {
          const receipt = result.providerReceipt;
          if (
            receipt === undefined ||
            (typeof receipt === "string" && !receipt.startsWith("mock-receipt:"))
          ) {
            outcome = result.outcome;
          }
        }
      } catch {
        // A lost response, crash or unexpected provider error must never release the claim.
      }
      createOnce(path("result"), { reference, outcome, at: new Date(clock()).toISOString() });
      return outcome;
    },
  };
}
