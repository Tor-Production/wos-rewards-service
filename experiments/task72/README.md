# Next original gift after WOS2027 (#72)

The [scope](../../docs/whiteout-provider-decision.md#next-gift-after-wos2027-72) covers only
the private target in the fixed Windows application-data directory
`wos-rewards-service/one-shot-72`. Keep that directory outside Git. Never reset an attempt,
change paths for a new worktree, copy state to another host, or use the #69 directory.
The private owner checksum detects accidental changes. The operator must independently
check the approved player, State and exact code before confirmation.

## Detect and select

Run `npm run test:one-shot` for offline tests and a fresh build. From this worktree use
`node dist/task69/experiments/task72/driver.js` with one of the options below.

- `--status` checks only local files. `closed` always means stop, even on an interrupted attempt.
- `--probe` reads the dedicated staging Worker's sanitized receipt summary once if waiting.
  The initial ten receipts end at WOS2027. A changed or incomplete window signals
  `review_history`. An unavailable receiver is an error. No code is selected from this list.
  Public history must also be checked independently in case the listener missed a post.
- `--select` locks a candidate from a fresh private `review.json`. It cannot contact the game.

Review [the public channel](https://t.me/s/wosrewards) starting at posts 497 and 498.
Use the first original New Gift Code marked VALID published **strictly after
2026-12-29T16:00:13Z**. Exclude earlier gifts, reposts, quotes, forwards and edits.
Preserve exact case. Match the original to the hosted receipt by code, publication time
and raw TDLib message ID. A public permalink number is not the raw message ID.

Run [the read-only query](review.sql) in `wos-rewards-service-staging` with the current
UTC second as `?1`. Use only the #72 directory and driver. Write a private `review.json`
with `from` set to `2026-12-29T16:00:13Z`, `through` set to that same current UTC
second in ISO format with Z, and `receipts` set to all query rows. Preserve null matches,
duplicates and pending events. In `first`, supply the independently verified `chat_id`,
raw `message_id` as a decimal string, `code` and `published_at`. Set `complete` and
`originalValid` to true only after reviewing both sources. If uncertain, hold that post.
Do not skip it or substitute a later announcement. Refresh evidence older than five minutes.
The post itself must be less than 48 hours old. This local cutoff is not a game expiry.

## Supervised handoff only

The read-only checks end at selection. Only for a separately authorized confirmation,
recheck the locked candidate, the official site, all three visible fields and the fresh
review. Stop before claiming on any discrepancy, challenge or unexpected prerequisite.
In an interactive terminal, `--record-form` consumes the claim **before** displaying the
prompt. Only while that prompt is active, confirm the verified form once. Never repeat
the click. Within two minutes report only `form_success` or `form_already_redeemed`
for an explicit matching site result. Enter `unknown` otherwise. A limit message, timeout
or interruption leaves the claim consumed. In-game mail is separate evidence.
The recorder cannot click, inspect a browser, or send game requests.

The continuous hosted listener and mock Discord path remain independent of this machine.
The local handoff requires the designated computer to be awake. A cloud notification
cannot access the private local claim or trigger a game action.
