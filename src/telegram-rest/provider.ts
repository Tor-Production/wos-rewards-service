import type { PlayerRef, RedeemResult, WhiteoutProvider } from "../domain/whiteout-provider";
import { isGiftCode } from "../manual-code/transport";
import { prepareForm } from "../providers/observed-envelope";
import type { RestObservation, RestReason } from "./diagnostics";
import { readRestOutcome } from "./response";

const endpoint = "https://wos-giftcode-api.centurygame.com/api/gift_code";
const uncertain: RedeemResult = { outcome: "uncertain", reasonCode: "outcome_uncertain" };
const failureByPhase: Record<RestObservation["phase"], RestReason> = {
  reserved: "invalid_scope",
  signing: "signing_failed",
  transport: "transport_failed",
  body: "body_read_failed",
  validation: "invalid_envelope",
};

/** Both capabilities are mandatory. No global fetch or secret lookup fallback. */
export interface RestClient {
  readonly sign: (canonical: string) => Promise<string>;
  readonly send: (request: Request) => Promise<Response>;
}

interface Reservation extends PlayerRef {
  readonly code: string;
  readonly deadlineMs: number;
  readonly now: () => Date;
  readonly observe?: (event: RestObservation) => void;
  readonly signal?: AbortSignal;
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
      const signal = reservation.signal
        ? AbortSignal.any([reservation.signal, controller.signal])
        : controller.signal;
      let phase: RestObservation["phase"] = "reserved";
      const record = (event: RestObservation) => {
        if (signal.aborted) return;
        phase = event.phase;
        try {
          reservation.observe?.(event);
        } catch {
          // Diagnostics must never change a redemption result or start a second request.
        }
      };
      const fail = (reason: RestReason) => {
        record({ phase, reason });
        return uncertain;
      };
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
          remaining > 60_000
        )
          return fail("invalid_scope");
        if (remaining <= 0 || signal.aborted) return fail("timeout");

        const active = () => {
          const time = now().getTime();
          return !signal.aborted && time >= started && time < deadlineMs;
        };
        const submit = async (): Promise<RedeemResult> => {
          record({ phase: "signing" });
          const form = prepareForm({ playerId, state }, code, started);
          const body = form.encode(await sign(form.canonical));
          if (!active()) return fail("timeout");
          if (!body) return fail("signing_failed");
          const request = new Request(endpoint, {
            method: "POST",
            redirect: "manual",
            signal,
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              Accept: "application/json, text/plain, */*",
            },
            body,
          });
          record({ phase: "transport" });
          if (!active()) return fail("timeout");
          const response = await send(request);
          if (!active()) {
            void response.body?.cancel().catch(() => {});
            return fail("timeout");
          }
          // A synthetic network error (status 0) is not an HTTP response.
          const status = response.status;
          if (!Number.isInteger(status) || status < 100 || status > 599) {
            void response.body?.cancel().catch(() => {});
            return fail("transport_failed");
          }
          record({ phase: "body", httpStatus: status });
          const { result, observation } = await readRestOutcome(response, signal);
          if (!active()) return fail("timeout");
          record(observation);
          return result;
        };
        // One deadline includes signing, transport and the complete body. A
        // dependency that ignores cancellation cannot hold the queue forever.
        const expired = new Promise<RedeemResult>((resolve) => {
          timer = setTimeout(() => {
            resolve(fail("timeout"));
            controller.abort();
          }, remaining);
        });
        return await Promise.race([expired, submit()]);
      } catch {
        return fail(failureByPhase[phase]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        controller.abort();
      }
    },
  };
}
