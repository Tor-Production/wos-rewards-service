# Telegram staging pilot for @wosrewards

The pilot observes whether a newly published announcement reaches the Worker through the selected
RSSForever route and starts one mock distribution. The first accepted feed establishes a baseline.
The first durable reservation starts one 48-hour window for up to 12 attempts, with at least four
hours between GETs. An unsent reservation still consumes one attempt. Re-enabling the flag preserves
the original window, count, cooldown and any unresolved request.
[Pilot preparation](https://github.com/Tor-Production/wos-rewards-service/issues/57) ·
[Staging baseline and run record](https://github.com/Tor-Production/wos-rewards-service/issues/58) ·
[Source and announcement contract](whiteout-provider-decision.md#telegram-channel-via-rsshub)

## Source conditions

On 2026-11-30 the RSSForever operator described a free public service with limited capacity.
We found no published terms covering this Telegram route at the proposed cadence. The deployed
RSSHub route reads the public Telegram channel page when given `includeReply=0`. Telegram restricts
third-party scraping and describes limited forms of authorized access to channel content. The
earlier HTTP 200 responses established that the feed worked. Recurring access through this route
remains unconfirmed. Before activation, record the applicable basis for both the relay subscription
and its upstream access, or separately qualify a publisher-provided feed. No extra probe is needed
to decide that question.
[RSSForever operator](https://github.com/stilleshan/rssforever#readme) ·
[Deployed RSSHub route](https://github.com/DIYgod/RSSHub/blob/575f71abdeb94b3bb0a4fda3c3ae00d14f7715fd/lib/routes/telegram/channel.ts#L153-L200) ·
[Telegram terms](https://telegram.org/tos) · [Telegram content licensing](https://telegram.org/tos/content-licensing)

## Rehearsal

Run from the reviewed checkout with dependencies installed from the lockfile. The commands use
`wrangler.jsonc` and its existing staging Worker, D1, queues and minutely Cron. Hold disables
both Telegram and Discord delivery. The pilot changes only Telegram to true. The configuration
validator rejects an enabled pilot if Discord delivery, Follow, community JSON or the other RSS
source is enabled. The staging provider must be mock and production redemption must be off.

```sh
npm run d1:migrate:local
npm run test:worker -- test/telegram-pilot.test.ts test/telegram-poll-recovery.test.ts test/telegram-pilot-discord-state.test.ts
npm exec -- wrangler deploy --env staging --dry-run --var DISCORD_DELIVERY_ENABLED:false --var TELEGRAM_SOURCE_ENABLED:false
npm exec -- wrangler deploy --env staging --dry-run --var DISCORD_DELIVERY_ENABLED:false --var TELEGRAM_SOURCE_ENABLED:true
```

## Staging cutover

1. Refresh the active staging version and traffic split, source and delivery flags, migration
   journal, Cron health, all three queue depths and consumer states. Record operation/item counts,
   mock provider invocations, outbox status, Discord delivery status, and active gift codes. Record
   the original version ID and the Discord counts from the query below. Start observing
   `telegram_fetch_outcome` and `scheduled_lane_failed` for the Telegram lane. Investigate
   unexplained pending work before cutover.
2. Confirm the reviewed migration range against the live journal. At preparation, staging had
   only `0001`–`0008`. A normal D1 migration run would apply **0009, 0010 and 0011**.
   `0009` modifies the independent RSS state for #55. Activation requires a rollout decision
   covering the full pending range and temporary suspension of normal Discord delivery.
   Before migration, verify any older RSS- or Telegram-enabled versions and their in-flight
   invocations have stopped. Refuse an unexpected journal range. Keep the #55 feed off throughout.
   [RSS migration prerequisites](whiteout-provider-decision.md#bounded-staging-rss-pilot)
3. After the agreed migrations, verify the journal, earlier observations, cooldowns and any
   unresolved requests or pending snapshots. For a fresh Telegram source, a missing state row is
   expected. An upgraded source starts with zero attempts and a null deadline. Earlier cooldowns,
   denials and held requests survive. Older pending snapshots can finish under their original
   rules before the pilot begins. Review their effects before enabling Telegram.
4. Deploy the rehearsed hold settings at 100% on `wos-rewards-service-staging`. Record the hold
   version ID for shutdown. Verify healthy Cron and queue processing and zero Telegram fetches.
   A Cron invocation that started on a Discord-enabled version keeps its transport and can still
   send. Keep Telegram off until all those invocations have finished.
5. Establish when routing finished switching scheduled invocations to hold. Use complete,
   version-attributed execution records to confirm completion of the old invocations. Alternatively,
   on a plan with Cloudflare's 15-minute Cron wall-time limit, wait the full 15 minutes from the
   **last possible start on a Discord-enabled version**. The deploy request time and the first
   successful hold tick alone do not establish that cutoff. Stay on hold if the cutoff or completion
   cannot be established. [Worker deployments](https://developers.cloudflare.com/workers/versions-and-deployments/#default-behavior) ·
   [Cron duration](https://developers.cloudflare.com/workers/platform/limits/#duration) ·
   [Plan exceptions](https://developers.cloudflare.com/workers/platform/limits/#unbound-and-bundled-plan-limits)
6. Rerun the same Discord query after the drain. Require `claimed=0` and `dispatcher_claimed=0`,
   including expired claims. Reconcile changes in `sent`, `pending` and `pending_attempted` against
   the preflight and delivery outcomes. New registrations may leave unsent rows in `pending`.
   Keep hold and preserve the rows if an attempted send has an unknown outcome. Record the
   reconciled counts as the pilot baseline. Then activate the rehearsed pilot settings on the same
   Worker. Omit `--dry-run` only at the authorized cutover. Keep the existing Cron and consumers.

Use this read-only query for both Discord observations. It returns counts and a flag for an
outstanding dispatcher claim. Run from the reviewed checkout in PowerShell.

```powershell
$discordStateSql = Get-Content -Raw scripts/telegram-pilot-discord-state.sql
node node_modules/wrangler/bin/wrangler.js d1 execute STAGING_DB --env staging --remote --command $discordStateSql --json
```

## Observation and shutdown

Read the durable gate with this query after migration. It exposes only timestamps, counters,
post positions and presence of work.

```sql
SELECT pilot_attempts, pilot_ends_at, next_fetch_at, stopped, initialized, baseline_at,
       high_water_post_id, fetch_token IS NOT NULL AS request_held,
       pending_snapshot_json IS NOT NULL AS snapshot_pending
FROM telegram_source_state WHERE source_id = 'telegram-wosrewards-staging';
```

- Record the deadline from the first reservation. Compare historical observations, new observations
  and distributions against the starting counts. The first accepted pilot snapshot creates zero
  distributions. A new eligible post with a previously unseen code starts one distribution. Its
  replay or edit must not create a second. Check mock invocations per player and code, queues,
  outbox and Discord deliveries. Keep logs free of raw posts, credentials and player identifiers.
- A valid longer `Retry-After` postpones the next GET. A denial or unparseable restriction stops
  polling. Use the early shutdown procedure below for an unresolved request after its invocation
  ends, unexpected downstream effects or loss of observability.
- At the twelfth reservation or the deadline, new GETs stop automatically. Leave the pilot version
  serving until the last in-flight GET and any accepted snapshot finish, then switch to the recorded
  hold version. Confirm healthy ticks, unchanged attempts and zero further Telegram fetch outcomes,
  including a tick past the next eligible time where practicable.

### Early shutdown

1. **Set `stopped=1` in staging D1 before switching to hold.** Run the single statement below.
   It also works before the first poll creates the source row, and it is safe to repeat.
   A Cron that read the old state must still pass the reservation check in D1.

   ```powershell
   $stopSql = Get-Content -Raw scripts/telegram-pilot-stop.sql
   node node_modules/wrangler/bin/wrangler.js d1 execute STAGING_DB --env staging --remote --command $stopSql --json
   ```

2. Record the returned `stopped=1`, attempt count, deadline, next eligible time and whether a
   request or snapshot was outstanding when the stop committed. Switch immediately to the
   recorded hold version with Discord delivery off. If D1 is unavailable or the acknowledgement
   is lost, switch to hold to limit further work, retry the same statement and verify the
   persisted stop. Treat the interval before confirmation as unresolved.
3. A GET reserved before the stop can still be sent or finish afterward. Use the gate query and
   fetch outcomes to reconcile it. Confirm the attempt count stays at its value at the stop and
   account for any longer cooldown. Preserve a held token with an unknown outcome and record any
   pending snapshot. Keep hold until old pilot invocations have ended, then verify healthy ticks
   with no further fetch outcomes. Leave the stop and the original budget in place.

### Restoring Discord delivery

Before restoring ordinary Discord delivery, compare all three queues and the D1 counts again.
Pending or claimed deliveries, unfinished operations and newly active gift codes can still affect
later registrations or summaries. Keep hold until these are accounted for and any resulting
staging messages are authorized. Record baseline, new-post delivery and shutdown as separate
outcomes. If the channel published no new eligible post during the window, record that live
delivery is unobserved and end the pilot on schedule.
