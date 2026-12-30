# One automatic REST attempt for #82

[§25](../../docs/whiteout-provider-decision.md#25-one-automatic-rest-attempt-for-82)
records the scope of this single-use Windows job. The real REST adapter comes from
#81. The default application continues running its mock distribution and Discord
reports. No real result is inferred from that simulation.

## Inputs and ordering

The private, randomized approval file pins the registered player, State, cutoff and
one-request budget. The repository stores just a digest of that record. The existing
Wrangler login reads the main staging ledger every three minutes while the PC is awake.
The query selects the earliest original non-duplicate event in the approved channel
after the cutoff, before joining the operation, source, registration or frozen roster.
A missing match blocks the attempt. The post must be at most 48 hours old.

Before pinning the candidate, the listener checks the dedicated TDLib inbox through
the existing status helper. It waits for pending handoffs, requires the baseline
of 11 receipts ending in message 499 to remain visible, and compares the earliest
new original receipt against D1. A repost cannot qualify. If the available history
no longer covers the baseline, the job stops. This checks the order of received
events. The receiver cannot prove the absence of a post the upstream listener missed.

## Dispatch and stop

The job stores a private event pin and repeats the read checks. It then creates
and flushes an exclusive reservation before signing. A failed read can be retried
before reservation. Never replay a reserved request. Only the owner can write the
result. The Node transport issues one fixed HTTPS POST using the §24 body and
headers, with a 30-second deadline and no redirects, browser identity or cookies.
The §16 public source is hash-checked in memory at startup and never executed.

Local state lives under the Windows home directory in
`AppData/Local/wos-rewards-service/rest-82`. The heartbeat records the last check,
process ID and status. `reserved.json` alone means the budget is spent even if the
file is empty or the outcome is missing. Check `result.json` for API success, an
already-redeemed response or an uncertain result. Never erase or reset the markers.

- `npm run test:rest-82` builds the driver and runs offline transport and storage tests.
- `npm run test:worker -- test/next-gift-rest.test.ts` tests staging selection and the
  single-use gate against local D1. Neither test command launches the listener.
- The built entry point defaults to disabled. On the approved machine `--check`
  checks readiness without contacting the game. Only `--watch` can spend the
  approval. Use exactly one watcher and keep its worktree available.
- `node dist/task82/driver.mjs --stop` persists a local stop. Confirm any existing
  reservation separately. The runner exits on its next check. A stop cannot cancel
  a request already dispatched.

The listener pauses during sleep. On wake it checks the persisted staging history.
A PC restart or sign-out ends the process. Before any handoff, stop the old owner,
verify the reservation and pin, and never arm a second owner for a spent scope.
