# One-time gift code preparation (#69)

[Scope and limits](../../docs/whiteout-provider-decision.md#19-one-new-telegram-code-for-a-separate-account-69)

Run `npm run test:one-shot` for the synthetic suite. It also exercises the Task 12 probe with a
dummy signature and in-memory responses for success, already claimed and contradictory
results. No private Task 12 driver state is involved. Run `npm run one-shot:status` on the
designated Windows host to check local state. The CLI can check status and lock reviewed
metadata. Neither command contacts the game, signs a request, starts a listener or edits staging.
The separate supervised form recorder consumes a real local claim. A successful rehearsal
cannot establish whether an actual game request would be accepted.

## Private state

All worktrees on the designated computer use one directory under the owner's local application
data, `wos-rewards-service/one-shot-69`. Keep the selected account, state, private checksum and
evidence there. The read-only owner file and its separately recorded checksum guard against
accidental edits before candidate selection. They do not authenticate a person with write access
to both files. Never copy the directory to another machine, reset it or use a new directory
to recover from an uncertain attempt. Do not reuse Task 12 files.

## Select the first post

1. Review the complete channel history from the approval check, 2026-12-27T22:20:34Z, through
   a fresh UTC second. Find the earliest distinct original `New Gift Code` with `Status: VALID`.
   Exclude quotes, edits, forwards, old codes and reactions. Preserve code casing. If the source
   is incomplete or the identity is uncertain, stop and resolve the gap for that same interval.
2. Read all receipts in that interval from the main staging D1 database. Bind the same UTC
   second as `?1`. Check unpublished or delayed entries independently. Ordering by arrival or
   prefiltering on status can hide an earlier post.

```sql
SELECT t.chat_id, t.message_id, t.code, t.published_at, t.status, t.event_id, t.operation_id, o.operation_id AS matched_operation_id
FROM tdlib_code_events t
LEFT JOIN gift_codes g ON g.code = t.code AND g.source = 'tdlib-staging'
  AND g.first_seen_event_id = t.event_id AND g.status = 'active'
LEFT JOIN operations o ON o.operation_id = t.operation_id AND o.trigger_ref = g.code
  AND o.type = 'code_distribution_run' AND o.trigger_kind = 'discovered_code'
WHERE t.chat_id = '-1002321668147'
  AND julianday(t.published_at) > julianday('2026-12-27T22:20:34Z')
  AND julianday(t.published_at) <= julianday(?1)
ORDER BY julianday(t.published_at), CAST(t.message_id AS INTEGER)
```

3. Only after matching the source to its raw TDLib identity, prepare local `review.json`.
   Use `from` and `through` as UTC seconds with Z. Set `complete` and `originalValid` to true
   only after verifying both facts. `first` holds the channel's `chat_id`, raw TDLib
   `message_id` as a decimal string, `published_at` and `code`. A public permalink suffix
   is not the raw ID. `receipts` contains the full query result array. Preserve rows with
   null matches. Selection checks the event identity and requires the first new receipt
   to match an active Telegram gift and its distribution. The locked operation ID must
   still match on a fresh review. Keep raw messages,
   credentials and player identifiers out of the review. The tool trusts the reviewer's
   completeness and originality checks. A D1 receipt alone cannot establish those facts.
4. Run `node dist/task69/experiments/task69/driver.js --select` after the build. Selection
   requires evidence less than five minutes old and a post within the TDLib 48-hour intake
   window. These are local safety limits. Refresh stale evidence over the same interval
   start. Never skip a disputed, expired or previously locked first candidate.
5. Selection stops here. The existing cloud watch is read-only. Do not point the staging
   consumer at the private target.

## Supervised submission for the locked pair only

1. Follow [the one approved scope](../../docs/whiteout-provider-decision.md#one-supervised-gift-code-center-submission).
   Check the private candidate against the exact approved values. Refresh the original
   review interval and repeat selection for that same candidate. Stop on any discrepancy.
2. Check the [official form](https://wos-giftcode.centurygame.com/) and prepare Player ID,
   State and Gift Code. Verify all three before confirming. Do not send on a challenge or
   any unexpected prerequisite. No direct API, request replay or login is in scope.
3. Only for that one actual attempt, run
   `node dist/task69/experiments/task69/driver.js --record-form` in an interactive terminal.
   This consumes the claim. Only after the claim prompt appears, confirm the verified form
   once while the prompt is active. If interrupted, stop. Never repeat a click.
4. Within two minutes enter only `form_success` or `form_already_redeemed` for that exact
   unambiguous page result. Otherwise enter `unknown`. The recorder stores no page text
   and performs no network requests. The website controls its internal handling.
   A timeout or missing result leaves the attempt consumed. Verify mail independently.

## Single-use accounting

The guard requires an explicit one-request provider for this scope, with retries and
redirects disabled. The default staging provider cannot consume the claim. A returned
`mock-receipt:` requires verification even if an adapter reports success. These checks
prevent accidental misconfiguration. They do not authenticate a provider.

The guard requires the same candidate and account on a fresh check. It exclusively
creates and flushes `attempt.json` before one provider invocation. Even an empty marker
consumes the local budget. A timeout, thrown error, rejected result or missing evidence can
never trigger another invocation. A retryable result requires verification. There is no
automatic retry, second player, status lookup or verification submission.

An existing `stop.json` prevents new claims. A stop after dispatch cannot cancel the in-flight
request. Keep the marker and sanitized `result.json` if available. Report an unknown outcome
when evidence is absent, and distinguish an already claimed code from a new application.
Request in-game confirmation separately. The local guard cannot prevent retries inside an
external provider, another machine or independent actions by a player. Any future direct
transport must independently guarantee one physical submission with no redirects or retries.
