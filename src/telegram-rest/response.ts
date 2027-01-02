import type { RedeemResult } from "../domain/whiteout-provider";
import { classify, parseEnvelope } from "../providers/observed-envelope";
import type { RestObservation, RestReason } from "./diagnostics";

const limit = 16_384;
const uncertain: RedeemResult = { outcome: "uncertain", reasonCode: "outcome_uncertain" };

interface ObservedOutcome {
  readonly result: RedeemResult;
  readonly observation: RestObservation;
}

function bodyFailure(reason: RestReason): ObservedOutcome {
  return { result: uncertain, observation: { phase: "body", reason } };
}

function validate(bytes: Uint8Array): ObservedOutcome {
  const body = parseEnvelope(bytes);
  if (!body || typeof body !== "object")
    return { result: uncertain, observation: { phase: "validation", reason: "invalid_envelope" } };
  const { result, fields } = classify({ status: 200, body });
  // Keep only bounded integers and the classifier's allowlisted message, never server text.
  const safe = {
    ...(fields.code !== undefined &&
      fields.code >= 0 &&
      fields.code <= 999 && { code: fields.code }),
    ...(fields.err_code !== undefined &&
      fields.err_code >= 0 &&
      fields.err_code <= 99999 && { errCode: fields.err_code }),
    ...(fields.msg !== undefined && { msg: fields.msg }),
  };
  const report = (reason: RestReason, value: RedeemResult = uncertain): ObservedOutcome => ({
    result: value,
    observation: { phase: "validation", reason, ...safe },
  });
  if (result === "challenge" || result === "rate_limit") return report(result);
  if (result === "auth_failed") return report("auth_or_challenge");
  // Never accept success on the basis of a normalized message or an extended schema.
  if (
    Object.keys(body).some((key) => !["code", "msg", "err_code", "data"].includes(key)) ||
    !("msg" in body) ||
    typeof body.msg !== "string" ||
    fields.code === undefined ||
    fields.err_code === undefined ||
    ("data" in body && (!Array.isArray(body.data) || body.data.length !== 0))
  )
    return report("unexpected_schema");
  if (
    typeof result !== "string" &&
    (result.outcome === "success" || result.outcome === "already_redeemed")
  ) {
    if (body.msg !== "SUCCESS" && body.msg !== "RECEIVED" && body.msg !== "RECEIVED.")
      return report("unexpected_schema");
    return report(result.outcome, result);
  }
  return report("unknown_response");
}

/** Read only a bounded successful response. Neither a refusal nor a broken
 * connection establishes that a gift was unapplied. No server text escapes. */
export async function readRestOutcome(
  response: Response,
  signal?: AbortSignal,
): Promise<ObservedOutcome> {
  if (response.status !== 200 || response.redirected) {
    void response.body?.cancel().catch(() => {});
    if (response.redirected) return bodyFailure("redirect");
    const { result } = classify({ status: response.status, body: null });
    return bodyFailure(
      result === "redirect" || result === "auth_or_challenge" || result === "rate_limit"
        ? result
        : "http_unresolved",
    );
  }
  const reader = response.body?.getReader();
  if (!reader) return bodyFailure("missing_body");
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });
  const bytes = new Uint8Array(limit);
  let size = 0;
  try {
    if (signal?.aborted) {
      cancel();
      return bodyFailure("timeout");
    }
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > limit) {
        cancel();
        return bodyFailure("body_too_large");
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
    if (signal?.aborted) return bodyFailure("timeout");
    return validate(bytes.subarray(0, size));
  } catch {
    // A broken stream may be the only evidence left after a successful POST.
    return bodyFailure("body_read_failed");
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}
