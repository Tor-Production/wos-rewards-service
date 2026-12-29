import { after72, record, requireMatch } from "../task69/selection.js";
import type { SingleSubmissionProvider } from "../task69/guard.js";

// The status endpoint is an early signal only. It lists at most 20 recent receipts.
// Even on an overflow or out-of-order delivery, never pick a code from that list.
export function checkIntake(report: unknown) {
  const { recent, accepted_events } = record(report);
  requireMatch(Array.isArray(recent) && Number.isSafeInteger(accepted_events));
  // At the approval check the receiver had ten events, ending with post 497.
  const baseline = recent.some((item) => {
    const row = record(item);
    return (
      row.message_id === "521142272" &&
      row.code === "WOS2027" &&
      row.published_at === "2026-12-29T06:32:52Z"
    );
  });
  if (!baseline || accepted_events !== 10 || recent.length !== 10) return "review_history";
  for (const item of recent) {
    const published = record(item).published_at;
    requireMatch(typeof published === "string" && Number.isFinite(Date.parse(published)));
    if (Date.parse(published) > Date.parse(after72)) return "review_history";
  }
  return "waiting_for_first_code";
}

// The local recorder has no game transport. The operator confirms the official form
// once, only after the guard consumes the durable claim and requests an observation.
export function formObservation(observe: () => Promise<string>): SingleSubmissionProvider {
  return {
    scope: "wos-72",
    maxRequests: 1,
    automaticRetries: 0,
    redirect: "error",
    async redeem() {
      const answer = await observe();
      if (answer === "form_success") return { outcome: "success" };
      if (answer === "form_already_redeemed") return { outcome: "already_redeemed" };
      return { outcome: "uncertain", reasonCode: "outcome_uncertain" };
    },
  };
}
