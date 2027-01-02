import { isObservedMessage } from "../providers/observed-envelope";

export type RestReason =
  | "invalid_scope"
  | "signing_failed"
  | "transport_failed"
  | "timeout"
  | "redirect"
  | "rate_limit"
  | "auth_or_challenge"
  | "http_unresolved"
  | "missing_body"
  | "body_too_large"
  | "body_read_failed"
  | "invalid_envelope"
  | "unexpected_schema"
  | "unknown_response"
  | "challenge"
  | "success"
  | "already_redeemed"
  | "interrupted"
  | "unresolved";

export interface RestObservation {
  phase: "reserved" | "signing" | "transport" | "body" | "validation";
  reason?: RestReason;
  httpStatus?: number;
  code?: number;
  errCode?: number;
  msg?: string;
}

// Per invocation only. Writes are ordered, bounded by the number of provider
// phases and drained by the queue handler. Diagnostic I/O must neither extend
// the POST deadline nor trigger another provider call.
export function restDiagnostics(db: D1Database, attempt: string, now: () => Date) {
  let latest: RestObservation = { phase: "reserved" };
  let writes = Promise.resolve();
  let failed = false;
  const observe = (event: RestObservation) => {
    if (latest.reason) return;
    const snapshot = { ...latest, ...event };
    latest = snapshot;
    const at = now().getTime();
    writes = writes
      .then(async () => {
        const { phase, reason, httpStatus, code, errCode, msg } = snapshot;
        const result = await db
          .prepare(
            `UPDATE rest_attempts SET phase=?2,reason=?3,observed_ms=max(reserved_ms,?4),
        http_status=?5,api_code=?6,err_code=?7,api_msg=?8
        WHERE attempt_id=?1 AND outcome='unresolved' AND reason IS NULL`,
          )
          .bind(
            attempt,
            phase,
            reason ?? null,
            at,
            httpStatus ?? null,
            code ?? null,
            errCode ?? null,
            isObservedMessage(msg) ? msg : null,
          )
          .run();
        if (result.meta.changes !== 1) failed = true;
      })
      .catch(() => {
        failed = true;
      });
  };
  return {
    observe,
    stop(reason: "timeout" | "unresolved") {
      observe({ phase: latest.phase, reason });
    },
    async flush() {
      await writes;
      if (failed) console.warn("rest_diagnostic_write_failed");
    },
  };
}
