import type { RedeemResult } from "../domain/whiteout-provider";
import { classify, parseEnvelope } from "../providers/observed-envelope";

const limit = 16_384;
const uncertain: RedeemResult = { outcome: "uncertain", reasonCode: "outcome_uncertain" };

/** Read only a bounded successful response. Neither a refusal nor a broken
 * connection establishes that a gift was unapplied. No server text escapes. */
export async function readRestOutcome(
  response: Response,
  signal?: AbortSignal,
): Promise<RedeemResult> {
  const reader = response.body?.getReader();
  if (!reader) return uncertain;
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });
  const bytes = new Uint8Array(limit);
  let size = 0;
  try {
    if (signal?.aborted || response.status !== 200 || response.redirected) {
      cancel();
      return uncertain;
    }
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > limit) {
        cancel();
        return uncertain;
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
    if (signal?.aborted) return uncertain;
    const body = parseEnvelope(bytes.subarray(0, size));
    // Only the observed fields can confirm a submission. Extra data may carry
    // an instruction or challenge that changes the meaning of a success code.
    if (
      !body ||
      typeof body !== "object" ||
      Object.keys(body).some((key) => !["code", "msg", "err_code", "data"].includes(key)) ||
      !("msg" in body) ||
      (body.msg !== "SUCCESS" && body.msg !== "RECEIVED" && body.msg !== "RECEIVED.") ||
      ("data" in body && (!Array.isArray(body.data) || body.data.length !== 0))
    )
      return uncertain;
    const { result } = classify({ status: response.status, body });
    if (
      typeof result !== "string" &&
      (result.outcome === "success" || result.outcome === "already_redeemed")
    )
      return result;
  } catch {
    // A broken stream may be the only evidence left after a successful POST.
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
  return uncertain;
}
