import type { PlayerRef, RedeemResult } from "../domain/whiteout-provider.js";

export interface WireResponse {
  status: number;
  body: unknown;
}
export interface ObservedFields {
  code?: number;
  err_code?: number;
  msg?: string;
}

/** Callers validate scope and inputs before serialization. Signing stays outside the codec. */
export function prepareForm(player: PlayerRef, code: string, nowMs: number) {
  const fields = {
    cdk: code,
    fid: player.playerId,
    kid: player.state,
    time: String(Math.floor(nowMs / 1000)),
  };
  const canonical = Object.entries(fields)
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  return {
    canonical,
    encode(signature: string): string | null {
      if (typeof signature !== "string" || !/^[a-f0-9]{32}$/.test(signature)) return null;
      return new URLSearchParams({
        sign: signature,
        fid: fields.fid,
        cdk: fields.cdk,
        kid: fields.kid,
        time: fields.time,
      }).toString();
    },
  };
}

/** The original Node experiment has a synchronous signer. */
export function serializeForm(
  player: PlayerRef,
  code: string,
  nowMs: number,
  sign: (canonical: string) => string,
): string | null {
  const form = prepareForm(player, code, nowMs);
  return form.encode(sign(form.canonical));
}

/** The caller limits response bytes before buffering. A malformed body yields no envelope. */
export function parseEnvelope(bytes: Uint8Array): unknown {
  let text: string;
  let envelope: unknown;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    envelope = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof envelope !== "object" || envelope === null || Array.isArray(envelope)) return null;

  // JSON.parse keeps the last duplicate key, potentially replacing a failure with success.
  // Count top-level members in the validated JSON, skipping strings and nested values.
  // Comparing counts also catches equivalent spellings such as "code" and "\u0063ode".
  let depth = 0;
  let members = 0;
  for (const match of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:\s*)?|[{}[\]]/g)) {
    const [token, quoted, separator] = match;
    if (token === "{" || token === "[") depth++;
    else if (token === "}" || token === "]") depth--;
    else if (quoted && separator && depth === 1) {
      members++;
      const key: unknown = JSON.parse(quoted);
      if (key === "code" || key === "err_code") {
        // JSON.parse can round 1e-400 to 0 or a fraction to a known error code.
        // Check the actual status token before interpreting the parsed number.
        const value = text.slice(match.index + token.length);
        if (!/^-?\d+\s*[,}]/.test(value)) return null;
      }
    }
  }
  return members === Object.keys(envelope).length ? envelope : null;
}

const messages = new Set([
  "SUCCESS",
  "RECEIVED",
  "SAME TYPE EXCHANGE",
  "TIME ERROR",
  "CDK NOT FOUND",
  "USER INFO ERROR",
  "TOO FREQUENT",
  "SIGN ERROR",
  "NOT LOGIN",
  "TIMEOUT RETRY",
  "USED",
  "STOVE_LV ERROR",
  "RECHARGE_MONEY ERROR",
  "RECHARGE_MONEY_VIP ERROR",
  "role not exist",
]);
export function isObservedMessage(value: unknown): value is string {
  return typeof value === "string" && messages.has(value);
}
export function classify(response: WireResponse): {
  fields: ObservedFields;
  result: RedeemResult | string;
} {
  const fields: ObservedFields = {};
  // Preserve the HTTP stop reason even when an edge/server returns non-JSON.
  // A 403 does not tell us whether authentication, a challenge, or another rule rejected it.
  const httpFailure =
    response.status >= 300 && response.status < 400
      ? "redirect"
      : response.status === 429
        ? "rate_limit"
        : response.status === 401 || response.status === 403
          ? "auth_or_challenge"
          : response.status !== 200
            ? "http_unresolved"
            : undefined;
  const b = response.body;
  if (typeof b !== "object" || b === null || Array.isArray(b))
    return { fields, result: httpFailure ?? "unexpected_schema" };
  const row = b as Record<string, unknown>;
  if (Number.isSafeInteger(row.code)) fields.code = row.code as number;
  if (Number.isSafeInteger(row.err_code)) fields.err_code = row.err_code as number;
  const msg = typeof row.msg === "string" ? row.msg.replace(/\.+$/, "") : "";
  if (isObservedMessage(msg)) fields.msg = msg;
  if (httpFailure) return { fields, result: httpFailure };
  if (/captcha|challenge/i.test(msg) || Object.keys(row).some((k) => /captcha|challenge/i.test(k)))
    return { fields, result: "challenge" };
  if (fields.code === 0 && msg === "SUCCESS" && fields.err_code === 20000)
    return { fields, result: { outcome: "success" } };
  if (fields.code !== 1) return { fields, result: "unknown_response" };
  if (msg === "RECEIVED" && fields.err_code === 40008)
    return { fields, result: { outcome: "already_redeemed" } };
  if (msg === "TIME ERROR" && fields.err_code === 40007)
    return { fields, result: { outcome: "permanent", reasonCode: "code_expired" } };
  if (msg === "CDK NOT FOUND" && fields.err_code === 40014)
    return { fields, result: { outcome: "permanent", reasonCode: "code_invalid" } };
  if (msg === "USER INFO ERROR" && fields.err_code === 40020)
    return { fields, result: "state_rejected" };
  if (msg === "SAME TYPE EXCHANGE" && fields.err_code === 40011)
    return { fields, result: "same_type_unresolved" };
  if (msg === "TOO FREQUENT" && fields.err_code === 40019) return { fields, result: "rate_limit" };
  if (/sign error/i.test(msg) || msg === "NOT LOGIN") return { fields, result: "auth_failed" };
  return { fields, result: "unknown_response" };
}
