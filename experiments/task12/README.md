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
invokes live mode. Tests use synthetic inputs and a placeholder signer. They replace the
HTTPS request function with either an in-memory double or a local HTTP connection.
The root Workers suite excludes this Node-only experiment directory.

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

## Completed first application

The [separate #78 test](../../docs/whiteout-provider-decision.md#22-single-direct-rest-submission-for-78)
returned HTTP 200 and SUCCESS/20000 once via the direct client. The new claim is spent.
Its temporary live command was retired. The remaining scope tests use synthetic data,
a fake signer and an injected transport. Never reuse a claim to check in-game mail.

## Local HTTP integration

`npm run test:probe` includes the [loopback cases](probe.test.ts). Each creates a temporary
HTTP server bound to `127.0.0.1` on a system-assigned port. Only the test redirects the
socket there. The existing provider checks the attempt marker and makes one POST. The
receiver checks the path, form fields, content type and byte count. A second provider
using the same marker must stop before opening a socket.

Any status other than 200 ends the request at the headers. This preserves a 403, 429 or
503 even when the body is oversized or incomplete. For HTTP 200, the client accepts only
a complete UTF-8 JSON object of at most 16,384 bytes with unique top-level keys.
The top-level status fields must use integer literals. A fractional or exponential
value can round to a recognized status during JSON parsing and give a false result.
An unresolved response consumes the attempt. The tests do not exercise TLS, live signing
or the game's acceptance of a new code.

The harness digest includes the [shared serializer and envelope checks](../../src/providers/observed-envelope.ts)
used by the [local Telegram distribution tests](../../docs/telegram-rest-staging.md).
Historical digests and consumed authorizations remain tied to their original revisions.

## Local one-player rehearsal

Run `npm run test:rehearsal` from the repository root. This runs the response and Telegram
report tests in local Workers. The full Worker suite also runs them.
The Workers test imports the existing probe with an in-memory transport, a dummy signature and
synthetic inputs. It never loads the live driver or reads a private authorization file. The
historical [Postman confirmation and follow-up](../../docs/whiteout-provider-decision.md#17-task-15-consolidated-observed-contract-and-evidence-matrix--2026-09-18)
supply the two positive response examples. The HTTP status for the Postman body is simulated.

Each probe scenario starts with two fresh local D1 databases. The first records a mock Telegram
distribution for two synthetic players. The second runs an independent distribution. The
consumer rejects altered payloads and stale queue attempts. A valid job for another player,
a change in code casing, or a state change after fanout reaches the probe's scope check and
stops before the attempt marker or transport. The consumer conservatively holds the exception
for verification. A fresh provider receives duplicate deliveries so its in-memory state cannot
hide a replay. The tests check calls directly as well as the stored results.

| Simulated response                                          | Expected local result                                     |
| ----------------------------------------------------------- | --------------------------------------------------------- |
| SUCCESS / 20000                                             | Success, with no receipt copied from the simulation       |
| RECEIVED / 40008                                            | Already redeemed, stored with its own status              |
| TIME ERROR / 40007 or CDK NOT FOUND / 40014                 | Permanent `code_expired` or `code_invalid` in the fixture |
| SAME TYPE EXCHANGE, USER INFO ERROR or TOO FREQUENT         | Held for verification without a retry                     |
| Lost reply, malformed body, challenge or conflicting fields | Held for verification, with no automatic retry            |
| HTTP 307, 403, 429 or 503                                   | Held even if the body looks successful                    |
| Explicitly retryable mock failure at the one-call limit     | Retry budget exhausted                                    |

The expiry and invalid-code examples come from historical community fixtures. Their local
classification does not establish how the game handles those conditions. Each test checks
the number of simulated submissions, a fresh consumer delivery, the stored reason, the
verification hold and the absence of a scheduled retry.

## Mixed Telegram report

The [mixed test](../../test/redemption-rehearsal.test.ts) opens a synthetic Telegram
distribution for five players. It runs fanout, the outbox, the consumer, the frozen summary
and Discord delivery. An injected in-memory transport captures the exact Discord request.

| Simulated player | Input                            | Local report                                               |
| ---------------- | -------------------------------- | ---------------------------------------------------------- |
| 101              | New success                      | Mock success                                               |
| 102              | Already received                 | Mock success, with a separate already-redeemed count in D1 |
| 103              | Expired fixture                  | Failed                                                     |
| 104              | Claim limit observed on the form | Verification needed                                        |
| 105              | Lost response                    | Verification needed                                        |

The form case uses the existing observation mapper with a synthetic callback. The website's
claim-limit message does not establish an API error number, a rate limit or prior redemption.
The report therefore shows two simulated successes, one failure and two cases for review.
It escapes names and codes, disables mentions and identifies the simulation in every part.

The simulated Discord receiver initially returns HTTP 429. After the delay it accepts one
report with the same content and nonce. A repeated Telegram event, another post with the
same code and redelivered jobs cannot start a second distribution or invoke a provider again.
The separate chunking tests cover capped and empty reports.

The test does not connect either database to a remote Worker, send a Discord message or redeem
a gift. A local grant limit cannot establish upstream replay safety or bound all network requests.
The original experiment remains disabled. The [provider requirements](../../docs/whiteout-provider-decision.md#4-required-authorization-and-evidence-before-adding-a-real-provider)
still apply to service integration.
