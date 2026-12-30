import type { PlayerRef, RedeemResult, WhiteoutProvider } from "../domain/whiteout-provider";
import { isGiftCode } from "../manual-code/transport";
import { prepareForm } from "../providers/observed-envelope";
import { readRestOutcome } from "./response";

const endpoint = "https://wos-giftcode-api.centurygame.com/api/gift_code";
const uncertain: RedeemResult = { outcome: "uncertain", reasonCode: "outcome_uncertain" };

/** Both capabilities are mandatory. No global fetch or secret lookup fallback. */
export interface RestClient {
  readonly sign: (canonical: string) => Promise<string>;
  readonly send: (request: Request) => Promise<Response>;
}

interface Reservation extends PlayerRef {
  readonly code: string;
  readonly deadlineMs: number;
  readonly now: () => Date;
}

/** Implements the existing #78 wire format. The material stays with the caller. */
export function createRestSigner(material: string): RestClient["sign"] {
  if (typeof material !== "string" || !material.trim()) throw new Error("rest_signer_unavailable");
  return async (canonical) => {
    const input = new TextEncoder().encode(canonical + material);
    const digest = await crypto.subtle.digest("MD5", input);
    return Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, "0")).join("");
  };
}

/** Construct only after the durable reservation. This instance is bound to
 * one exact pair and State, even if two callers enter before signing finishes. */
export function createReservedRestProvider(
  client: RestClient,
  reservation: Reservation,
): WhiteoutProvider {
  const { playerId, state, code, deadlineMs, now } = reservation;
  const { sign, send } = client;
  let used = false;
  return {
    async redeem(player, gift, key) {
      if (used) return uncertain;
      used = true;
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const started = now().getTime();
        const remaining = deadlineMs - started;
        if (
          typeof playerId !== "string" ||
          !/^\d{1,20}$/.test(playerId) ||
          typeof state !== "string" ||
          !/^\d{1,10}$/.test(state) ||
          !isGiftCode(code) ||
          player.playerId !== playerId ||
          player.state !== state ||
          gift !== code ||
          key !== `redeem:v1:${playerId}:${code}` ||
          !Number.isSafeInteger(deadlineMs) ||
          !Number.isSafeInteger(started) ||
          remaining <= 0 ||
          remaining > 60_000
        )
          return uncertain;

        const active = () => {
          const time = now().getTime();
          return !controller.signal.aborted && time >= started && time < deadlineMs;
        };
        const submit = async (): Promise<RedeemResult> => {
          const form = prepareForm({ playerId, state }, code, started);
          const body = form.encode(await sign(form.canonical));
          if (!body || !active()) return uncertain;
          const response = await send(
            new Request(endpoint, {
              method: "POST",
              redirect: "manual",
              signal: controller.signal,
              headers: {
                "Content-Type": "application/x-www-form-urlencoded",
                Accept: "application/json, text/plain, */*",
              },
              body,
            }),
          );
          if (!active()) {
            void response.body?.cancel().catch(() => {});
            return uncertain;
          }
          const outcome = await readRestOutcome(response, controller.signal);
          return active() ? outcome : uncertain;
        };
        // One deadline includes signing, transport and the complete body. A
        // dependency that ignores cancellation cannot hold the queue forever.
        const expired = new Promise<RedeemResult>((resolve) => {
          timer = setTimeout(() => {
            controller.abort();
            resolve(uncertain);
          }, remaining);
        });
        return await Promise.race([expired, submit()]);
      } catch {
        return uncertain;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        controller.abort();
      }
    },
  };
}
