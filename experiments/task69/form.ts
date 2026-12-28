import type { SingleSubmissionProvider } from "./guard.js";

// Only the guarded caller initiates this handoff. No API, browser driver or retry loop.
// The observation is an operator report from the official form, never proof of in-game mail.
export function supervisedForm(observe: () => Promise<string>): SingleSubmissionProvider {
  return {
    scope: "wos-69",
    maxRequests: 1,
    automaticRetries: 0,
    redirect: "error",
    async redeem() {
      const observation = await observe();
      if (observation === "form_success") return { outcome: "success" };
      if (observation === "form_already_redeemed") return { outcome: "already_redeemed" };
      return { outcome: "uncertain", reasonCode: "outcome_uncertain" };
    },
  };
}
