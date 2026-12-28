# Task 12 local experiment

This is a local caller against the live game, isolated from the deployed service.
Authorization and community contract: [provider decision §16](../../docs/whiteout-provider-decision.md#16-task-12--bounded-local-live-experiment-2026-09-18).

Offline verification, from the repository root:

```powershell
npm run test:probe
node dist/task12/experiments/task12/driver.js
node dist/task12/experiments/task12/driver.js --digest
npm run check
npm run test:mvp
git diff --check
```

Default driver execution prints an offline notice and does no network I/O. No npm script
invokes live mode. Tests inject synthetic signers/transports; the native HTTPS tests replace
the socket API. The root Workers suite excludes this Node-only experiment directory.

The explicit `--live` mode reads the original fixed private `authorization.json`; it takes no pair,
endpoint, marker, path, or run-ID command-line overrides. The manifest requires reference,
playerId, state, code, consent, unredeemed, reserved, startsAt, cutoff, expiry (`unknown` or
an ISO UTC instant), harnessDigest and checksPassed. It is an operator-recorded artifact,
not a way to generate consent. All times must be explicit UTC instants. A fresh build and
passing focused tests must precede recording the digest and dispatch. No new authorization
is inferred from editing these files or supplying an arbitrary manifest.

One native HTTPS POST has a 30-second deadline, no retry and no redirect handling. The
signing material is fetched from pinned public source in memory; the source is never run.
No browser automation, header rotation, cookies or user credentials are used. A fixed exclusive marker
is durably created before dispatch. Never remove it, change its path, or bypass the disable
latch. The driver records allowlisted evidence and disables itself after attempt or abort.
`requests` counts transport dispatches; an interrupted socket cannot prove server receipt.
An absent result after an interrupted process remains unresolved with the marker consumed.

The exact fixed private paths are in the provider decision. Keep them outside version
control and preserve them across process/worktree restarts. Only the approved pair may be
sent. Additional accounts, state lookup, corrections or retries beyond the separately
recorded scopes are excluded.
API success and human in-game mail confirmation are separate evidence. SAME TYPE EXCHANGE
is not proof that this exact code was applied. No result establishes production readiness.

The user's subsequent explicit duplicate-check authorization has one additional fixed scope:
`--live-replay`, reference `task12-20260918-already-applied-check`, private directory
`C:/Users/morta/AppData/Local/wos-rewards-service/task12-20260918-replay-check`.
It requires the original consumed/disabled records, the exact original pair/state, and
`unredeemed: false` plus `alreadyAppliedConfirmed: true`. This is not a generic rearm command:
there is no arbitrary run ID or path, and its own consumed marker/disable latch block reuse.
Both scopes are now consumed. The replay returned HTTP 200, RECEIVED/40008 (already redeemed).
The fixed headers and form order match the inspected user-supplied Postman collection;
there is no header rotation or challenge handling. Prior live evidence pins the original
header shape and must not be rewritten to describe the updated request.

## Local one-player rehearsal

Run `npm run test:worker -- test/redemption-rehearsal.test.ts` from the repository root.
The Workers test imports the existing probe with an in-memory transport, a dummy signature and
synthetic inputs. It never loads the live driver or reads a private authorization file. The
historical [Postman confirmation and follow-up](../../docs/whiteout-provider-decision.md#17-task-15-consolidated-observed-contract-and-evidence-matrix--2026-09-18)
supply the two positive response examples. The HTTP status for the Postman body is simulated.

Each scenario starts with two fresh local D1 databases. The first records a mock Telegram
distribution for two synthetic players. The second runs a single-player distribution. The
consumer rejects altered payloads and stale queue attempts. A valid job for another player,
a change in code casing, or a state change after fanout reaches the probe's scope check and
stops before the attempt marker or transport. The consumer conservatively holds the exception
for verification. A fresh provider receives duplicate deliveries so its in-memory state cannot
hide a replay. The tests check calls directly as well as the stored results.

| Simulated response                                           | Expected local result                               |
| ------------------------------------------------------------ | --------------------------------------------------- |
| SUCCESS / 20000                                              | Success, with no receipt copied from the simulation |
| RECEIVED / 40008                                             | Already redeemed, stored with its own status        |
| Lost response, HTTP 403 or 429, contradictory success fields | Held for verification, with no automatic retry      |
| Explicitly retryable mock failure at the one-call limit      | Retry budget exhausted                              |

The test does not connect either database to a remote Worker, send a Discord message or redeem
a gift. A local grant limit cannot establish upstream replay safety or bound all network requests.
The original experiment remains disabled. The [provider requirements](../../docs/whiteout-provider-decision.md#4-required-authorization-and-evidence-before-adding-a-real-provider)
still apply to service integration.
