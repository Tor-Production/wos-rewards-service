# Isolated 48-hour Telegram pilot

The Windows listener watches new posts from [WOS Rewards](https://t.me/wosrewards) through the spare account. The pilot ends after the first qualifying post or 48 hours. On 2026-12-02 the operator reported that the author permits automated reading. The channel described its content as official Whiteout Survival gift-code rewards. A signed-in TDLib pinned-message search returned zero results. Its public post [479](https://t.me/wosrewards/479) matched the parser in a local format check.

## Where the code goes

The listener sends the gift code, publication time, numeric channel and message ID to `wos-rewards-tdlib-pilot-staging`. The Worker and its SQLite-backed Durable Object, dedicated jobs queue, dead-letter queue and bearer are scoped to this pilot. The existing staging D1 account had reached its database limit. This Worker uses the project's TDLib validation and `MockWhiteoutProvider` with a synthetic player. It has no Discord credentials or bindings to the existing staging service.

The server saves one post and acknowledges it after enqueueing the job. If the acknowledgement is lost, the listener retries the same post. A second post cannot replace it. The queue consumer records the mock outcome. A durable alarm recovers an interrupted queue send. An authenticated status read reports the original window, accepted post count and completed mock count.

## Start and observe

1. Use the signed-in Windows profile and pinned Python dependencies from the [private pilot](tdlib-windows-pilot.md). Install this checkout's dependencies with `npm ci` and run `npm run check`. The isolated Worker tests can also be run with `npm run test:tdlib-pilot`.
2. Create `wos-rewards-tdlib-pilot-jobs` and `wos-rewards-tdlib-pilot-dlq` in the intended account. Inspect `wrangler.tdlib-pilot.jsonc` for their bindings. The configuration has no Cron.
3. For the first deployment, set `$start` to a UTC time a few minutes ahead, in `YYYY-MM-DDTHH:MM:SSZ` format. Use the same value for both commands. The helper provisions a separate DPAPI-protected credential and accepts only a fresh pilot Worker. The configured start and the persisted window fix the deadline across restarts.

```powershell
.\.wrangler\tdlib-venv\Scripts\python.exe -I -B scripts\tdlib_pilot_stage.py deploy --started-at $start
.\.wrangler\tdlib-venv\Scripts\python.exe -E -s -B -u tdlib\listener.py pilot --started-at $start
```

4. Look for `Pilot ready` and the UTC bounds. The listener can open the channel up to ten minutes before the window starts. The phone can go offline after sign-in. Keep the PC awake and online. A restart under the same Windows user with the original start value preserves queued work. Telegram updates can be missed while the PC is asleep or offline.
5. Read the authenticated status from the same account. The helper prints counters, timestamps and the source message ID. Compare the regular staging Worker and its Discord delivery setting with the baseline without sending a Discord test message.

```powershell
.\.wrangler\tdlib-venv\Scripts\python.exe -I -B scripts\tdlib_pilot_stage.py status
```

`completed` with one accepted post and one mock success proves the full transfer. `accepted` records the first post while dispatch or mock processing is pending. If `queued_at` is present but completion is delayed, inspect the pilot jobs and dead-letter queues. After one hour of queue submission failures, the Worker makes a final attempt and records `dispatch_failed` if that attempt also fails. The accepted post and failure timestamp remain available for inspection. `expired` with zero accepted posts means the window ended without a qualifying transfer. The isolated resources retain the result for review.
