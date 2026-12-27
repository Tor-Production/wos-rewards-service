# Continuous Telegram intake in staging

The signed-in Linux process watches the public WOS Rewards channel (`-1002321668147`). It accepts the same announcement format as the [Windows pilot](tdlib-isolated-pilot.md). The host keeps the Telegram session, the last fully scanned message ID and the SQLite delivery outbox on persistent disk. The freshness window is 48 hours.

The listener checks recent history at startup, on reconnect and hourly. An empty or repeated continuation page leaves the saved position intact. The listener retries that boundary after a minute. If the boundary stays stuck, it delivers verified posts in message order and continues checking both older and newer history. Before delivery it processes queued Telegram updates so a closed session, lost membership or newly protected channel stops forwarding.

The dedicated Worker `wos-rewards-tdlib-live-staging` uses its own Durable Object, jobs queue and dead-letter queue. It records Telegram message IDs and codes and runs the mock provider on a synthetic player. The ordinary Discord staging service continues to serve its own traffic.

## Prepare the host

1. Create one free Python background app with no public web address and a persistent `/data` volume. Set its start command to `python -u hosted.py`. Build the upload with `python scripts/package_hosted_tdlib.py` from the repository root. Upload `.wrangler/tdlib-hosted.zip` to **Files → Your code** in FadeHost and deploy it. Only the Python modules and dependency manifests belong in the deployment archive.
2. Supply `TDLIB_API_ID`, `TDLIB_API_HASH`, `TDLIB_DATABASE_KEY` and `TDLIB_INGEST_SECRET` through the host's private secret settings or in the app-owned file `/data/wos-tdlib/credentials.json`. That file uses a JSON object with string values keyed by the same names. Use a fresh standard-base64 encoding of 32 random bytes for the hosted database encryption key. The staging bearer must match the dedicated Worker. Keep the four values stable across restarts. Open the persistent data folder, separate from **Your code**, when uploading the private file.
3. On first launch, use the spare Telegram account on the phone and scan the current image in the app's private `/data/wos-tdlib/login.png` through **Settings → Devices → Link Desktop Device**. The image refreshes until Telegram acknowledges the login. The signed-in account must already belong to the selected channel.
4. The default first launch starts with new posts. For a deliberate replay within the freshness window, set `TDLIB_START_AT` to the earliest permitted UTC publication time before the first authorized run. The listener keeps its original baseline and cursor across restarts.

## Verify delivery

Use the dedicated bearer's authenticated `GET /tdlib-status` to read the message ID, accepted time and mock completion. For a two-post test, compare each receipt with the corresponding Telegram announcement, then restart the host and confirm that the counters and original message IDs persist. The account owner's PC and phone can be offline after sign-in. The host needs its own working Telegram connection and HTTPS access to the staging receiver.

After the first successful history scan, the Linux log reports the process's peak resident memory through startup and catch-up in MiB. The FadeHost plan limit applies to the whole app.

On the Windows account that provisioned the receiver, `python scripts/tdlib_live_stage.py status` prints these receipts using its dedicated DPAPI-protected key. For a fresh environment, create the jobs and dead-letter queues named in `wrangler.tdlib-live.jsonc` before running `python scripts/tdlib_live_stage.py deploy`. The command verifies the project's Cloudflare account and checks that the Worker name is available before accessing the local key. An explicit Wrangler account selection must match the staging account.

Run the Python test suite in a virtual environment after installing `tdlib/requirements-hosted.txt`. Run `npm run test:tdlib-live` to exercise the isolated receiver with workerd or `npm run check` for the full Worker checks.

For the hosting limits and outbound connectivity, see [FadeHost's free app plan](https://www.fadehost.com/docs/app-free-plan/) and [outbound firewall documentation](https://www.fadehost.com/docs/app-firewall/).

## Connect to main staging

[Task #65](https://github.com/Tor-Production/wos-rewards-service/issues/65) adds a private service binding from the dedicated Worker to `wos-rewards-service-staging`. Both checked-in configurations keep it **off**. FadeHost keeps the same URL, credentials and cursor. The public `/tdlib-code` route on main staging stays disabled.

1. At intake the dedicated Worker checks the exact channel, message, code and publication time. It marks only the first occurrence of a code eligible for forwarding. Posts published at or before the activation second, old queue jobs, reposts of previously seen codes and codes first received while disabled stay isolated. Code comparisons preserve case. Never clear the inbox, rewind the listener or import the old receipts.
2. The existing queue completes the isolated synthetic mock and passes the four event fields and activation time through `PRIMARY_STAGING` to `TelegramStaging.acceptTelegram`. The receiver checks the matching activation, source, 48-hour freshness window and staging configuration again. It accepts no provider, destination or player list from the sender.
3. One D1 batch records the Telegram receipt and, for a new code, adds an active gift code and freezes the registered player snapshot. Known codes retain their status, including withdrawn ones. Later registrations still include active codes. Registration reports that include a TDLib code carry the **STAGING MOCK** label even if the integration has since stopped.
4. Main staging's Cron and fanout queue run `MockWhiteoutProvider`. The final report goes to `DISCORD_MVP_ADMIN_CHANNEL_ID`. Each part starts with **Telegram · STAGING MOCK**. The isolated synthetic player never joins that snapshot. No in-game reward is claimed.

### Rollout after approval

1. Confirm the target account, both current staging versions and the existing `0012_tdlib_code_events.sql` migration. Record the dedicated status counters, both queue backlogs and any held Discord deliveries. Leave existing holds intact. No new D1 migration, bot token, TDLib login or queue is required.
2. Keep main staging on `ENVIRONMENT=staging`, `PROVIDER_MODE=mock`, `PRODUCTION_REDEMPTION_ENABLED=false` and `DISCORD_DELIVERY_ENABLED=true`. Leave all its other discovery sources disabled, including the Windows TDLib and RSSHub pilots. Only the dedicated Worker needs the hosted listener's bearer.
3. Choose one **future** UTC activation time in `YYYY-MM-DDTHH:mm:ssZ` format. Supply the same `TDLIB_BRIDGE_AFTER` value to both deployments. Deploy main staging first (`wrangler.jsonc`, environment `staging`), then the existing dedicated Worker (`wrangler.tdlib-live.jsonc`, no environment override). The dedicated Worker's service binding targets the named entrypoint exported by the first deployment. Preserve existing secrets and the Durable Object namespace. The provisioning helper refuses to overwrite an existing Worker.
4. Verify both versions and the matching setting before the chosen time. If the rollout misses the window, use a fresh future time on both. There is no backfill. Subsequent deployments must preserve the approved value to continue forwarding.

### Verify and stop

Use `python scripts/tdlib_live_stage.py status` after the next qualifying post. `mock_successes` counts isolated completions. The independent counters `bridge_pending`, `bridge_accepted`, `bridge_duplicate` and `bridge_rejected` track the handoff outcome for each eligible code. Only the original post shows a non-null `bridge_status`. A duplicate reply can also mean D1 committed before an earlier reply was lost.

`oldest_pending` lists incomplete isolated mocks. Check `oldest_bridge_pending` separately for the 20 oldest unconfirmed handoffs, including those outside the recent posts list. Each entry identifies the original message, code and activation time. To reconcile a specific pending handoff, add `AND t.message_id = ?1` to the query below and bind the original message ID as text.

Match the original message ID to the D1 receipt. Verify one operation for a new code, the expected number of mock results, a delivered summary and the corresponding Discord admin message. Check that held deliveries and the counts for earlier codes are unchanged. This read-only query shows recent outcomes without player details.

```sql
SELECT t.message_id, t.status, t.operation_id, o.expected_count, o.summary_state,
       (SELECT COUNT(*) FROM operation_players_snapshot p
          JOIN redemptions r ON r.player_id = p.player_id AND r.code = t.code
         WHERE p.operation_id = t.operation_id AND r.provider_receipt LIKE 'mock-receipt:%') AS mock_results
FROM tdlib_code_events t
LEFT JOIN operations o ON o.operation_id = t.operation_id
WHERE t.chat_id = '-1002321668147'
ORDER BY t.accepted_at DESC LIMIT 10;
```

If the receiver is unavailable or the settings differ, the dedicated queue retries after 60 seconds, up to five retries, then uses `wos-rewards-tdlib-live-dlq`. Inspect pending handoffs there and reconcile against D1 before considering a retry. After 48 hours the receiver only checks for an existing final receipt matching the channel, message ID, code and publication timestamp. It reports a duplicate for an exact match and rejects an unknown expired post. Never change the timestamp or activation on a queued event.

To stop new admissions, clear `TDLIB_BRIDGE_AFTER` on main staging first, then on the dedicated Worker. Keep the current queue consumer in place to recognize in-flight jobs. Check D1 for calls already in progress and allow accepted operations to finish. Clearing the setting preserves ordinary Discord traffic, existing holds and isolated intake. Use a new future activation time to restart.
