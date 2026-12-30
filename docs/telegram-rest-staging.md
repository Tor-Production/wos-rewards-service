# Telegram REST distribution in staging

[Issue #21](https://github.com/Tor-Production/wos-rewards-service/issues/21) has a local
Workers implementation. The deployed Telegram bridge still routes new codes to the main
staging mock service. This branch supplies no selectable game adapter, network destination,
signing material, Wrangler binding or live activation. See the
[provider decision](whiteout-provider-decision.md#23-isolated-telegram-distribution-for-21).

## Reproduce the local tests

From a checkout with the lockfile dependencies installed, run

```sh
npm run test:worker -- test/telegram-rest-service.test.ts test/telegram-rest-summary.test.ts
npm run test:probe
npm run check
```

The Worker tests use two local databases, the existing hosted queue handler, a simulated
inbox, a recording distribution queue and a recording Discord transport. The injected
`WhiteoutProvider` builds a synthetic POST in memory. The serializer and envelope parser
are shared with the experimental client. The probe suite also uses a loopback HTTP server.
These tests exercise neither game authentication nor live Discord delivery.

## Processing rules

- The private [service](../src/telegram-rest/service.ts) accepts only the configured
  `@wosrewards` channel and a matching activation timestamp. The hosted listener owns
  the original-post filter. Reject stale or future posts and anything at or before
  the cutoff. Preserve code case. Suppress repeat message IDs, repeat codes and codes
  already known to the main registry, including disabled codes.
- The main database supplies registration and known-code reads only. Intersect registrations
  that existed by publication with explicit player and State grants. Freeze that roster at
  admission. Verify registration and State again before reservation. A change in the registry
  after that read cannot cancel an already reserved request across the two databases.
  Revoke the ledger grant to block future reservations.
- Only the isolated ledger owns REST operations, outbox jobs, attempts, observations,
  verification holds and reports. A mock result cannot satisfy a REST redemption.
  Admission reserves room for the whole roster within a fixed total budget.
- A durable reservation precedes the provider call. One player and code can consume one
  attempt. Only one request may be outstanding. Wait at least 60 seconds after a confirmed
  outcome before another request. These are local ceilings, not publisher quota information.
  Queue delivery may resume after temporary contention. A game submission is never retried.
- Only the observed success and already-redeemed envelopes confirm an outcome. A timeout,
  lost response, 429, challenge, redirect, unexpected payload or interrupted reservation
  stops further submissions across the window. Keep the hold even after lease expiry.
  The final report distinguishes API success, already redeemed, failure, verification
  needed and unfinished players. API success alone does not verify in-game mail.

## Proposed first live window

This procedure requires a separate approval. There is no live launch command in this change.

1. Resolve [#20](https://github.com/Tor-Production/wos-rewards-service/issues/20) for the
   intended scope and record the contract, operator scope and authorization under
   [§4](whiteout-provider-decision.md#4-required-authorization-and-evidence-before-adding-a-real-provider).
   Review a single-POST provider with a bounded timeout and no redirects, automatic retries,
   extra lookups, form fallback or challenge handling. Approve the staging resources,
   deployment, secret handling and exact live attempt separately.
2. Use a private staging receiver with its own D1, distribution queue, dead-letter queue
   and minute schedule. Bind the main staging registry for reads. On the **new empty ledger
   only**, apply the standard migrations in order and then
   [0013](../rest-migrations/0013_rest_scope.sql). Never apply this migration to the registry
   or a mock ledger. The migration alone creates no grants and opens no window.
3. Pin one consenting registered player and State in `rest_grants`. Exclude synthetic
   registrations. Set one singleton `rest_window` with `max_requests=1`, `starts_at` at a
   new UTC second in ISO format ending in `Z`, and `ends_ms` as Unix milliseconds no later
   than 48 hours afterwards. The schema caps any window at ten requests and the receiver
   accepts at most ten active grants. A larger trial needs its own scope decision.
4. Drain old handoffs before changing the private `PRIMARY_STAGING` destination. Give both
   sides the same fresh `TDLIB_BRIDGE_AFTER`. Route a new event to exactly one destination.
   Keep registration available. Use the dedicated queue for `consume`, its DLQ for
   `deadLetter` and the schedule for expansion, recovery, summary and admin Discord delivery.
5. For the first eligible post, reconcile one event, one operation, one snapshot entry,
   at most one reservation and one logical Discord report with mentions disabled. Check
   the API outcome and mail separately. Never replay an unresolved pair.
6. To stop early, first set `stopped=1` on the singleton and confirm the write. Check
   already reserved work, including any live lease. Keep the schedule and delivery
   available through the final report. Then detach the receiver and restore the mock
   destination with a new cutoff. Preserve the ledger, including unresolved attempts.
   Do not reset the window, delete claims or import queued events into a new run.
