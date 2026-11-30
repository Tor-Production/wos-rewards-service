# Windows TDLib staging pilot

The Windows client receives new posts on a spare Telegram account and submits matching gift codes to the staging Worker. The first test uses a private channel controlled by the tester and a synthetic code. [Implementation task #60](https://github.com/Tor-Production/wos-rewards-service/issues/60).

## Sign in on the PC

1. Sign in to the spare account in the official phone app. Create a private broadcast channel for the first test. The phone can use Wi-Fi or mobile data throughout setup.
2. Open [Telegram API development tools](https://my.telegram.org/apps) in your personal browser. Enter the spare account's number in international format and the confirmation code delivered in Telegram. Open **API development tools**. If your application already exists, use its **App api_id** and **App api_hash**. Otherwise enter an app title such as `WOS Staging Listener`, a short name such as `wosstaginglistener`, select **Desktop**, and submit. Keep both values in your password manager. [Telegram's registration instructions](https://core.telegram.org/api/obtaining_api_id)
3. On 64-bit Windows with Python 3.14, double-click [tdlib/start.cmd](../tdlib/start.cmd). It uses an isolated environment under `.wrangler/tdlib-venv`. Enter the app values, the spare account number, its login code, and any two-step password in this private terminal when prompted. Characters remain hidden as you type. This command signs in, lists numeric IDs of joined channels from the 100 most recent main-list chats, then closes the client. Note the numeric ID of your test channel. You can run it again once you have created or joined the channel. To correct mistyped app credentials, run `tdlib\start.cmd configure` before retrying.
4. Telegram credentials and the encrypted TDLib database stay under `%LOCALAPPDATA%\WosRewards\tdlib-staging`. Windows DPAPI protects the key for the current Windows user. The local SQLite outbox contains minimal event data, including candidate codes. Treat this folder as private. The credentials grant a session on the spare account. It can be revoked in the phone app under **Settings → Devices**. [Telegram authorization](https://core.telegram.org/api/auth)

## Prepare the staging receiver

The receiver is disabled by default. Signing in on the PC requires no Worker deployment. For a reviewed staging cutover, use the existing `wos-rewards-service-staging` Worker, binding `STAGING_DB` and staging queues. Record the serving version and pending migration list. Apply the reviewed D1 range, including `0012_tdlib_code_events.sql`, before enabling this path. From journal `0008` the standard range includes `0009`–`0012`. Check the existing RSS migration prerequisites, preserve all source state, and keep RSS polling off. [RSS and Telegram migration context](whiteout-provider-decision.md#bounded-staging-rss-pilot)

Use the mock provider with production redemption, Discord delivery, Follow, community JSON, RSS and Telegram RSSHub polling disabled. Record the Discord queue/claims and reconcile previously started deliveries at cutover. Upload the reviewed Worker version with the chosen numeric channel ID and only the new source enabled. Example from the repository root in PowerShell, after setting `$pilotChannel` to the chosen ID string:

```powershell
npm exec -- wrangler versions upload --env staging --var DISCORD_DELIVERY_ENABLED:false --var TDLIB_SOURCE_ENABLED:true --var "TDLIB_CHANNEL_ID:$pilotChannel"
```

The PC and Worker share a dedicated staging credential, separate from the general ingestion credential. The local client can create this credential with Windows DPAPI. For its first provisioning, specify the reviewed upload's UUID in the following command. Run from the same Windows user account as the listener. Coordinate uploads so that this remains the latest version. The helper checks the current and uploaded bindings, feeds the credential to Wrangler on stdin, and prints the new staging version ID. A repeat with an existing binding stops without rotation. Subsequent uploads can reuse the existing secret. An explicitly configured `TDLIB_INGEST_SECRET` on the client takes precedence over the protected local value.

```powershell
.\.wrangler\tdlib-venv\Scripts\python.exe tdlib\stage_key.py --attach-to $reviewedVersionId
```

Check the resulting version's code, flags, chat ID and binding names, then route staging traffic to that exact version at the authorized cutover. Keep all Telegram account credentials on the PC. Check the first receipt against D1 before considering the transfer operational.

## Run one automatic transfer

Start the listener only after the enabled staging version is serving. Replace the example chat ID with the same numeric ID configured for the Worker.

```powershell
tdlib\start.cmd listen --chat-id=-1001234567890
```

Wait for `Listening to channel ...` in the private terminal. On the phone, publish one **new** text post in the controlled channel, substituting an unused synthetic gift code. The publication itself triggers the test.

```text
✅ New Gift Code
━━━━━━━━━━
🎁 Code
├ Code: STAGETEST01
└ Status: VALID
```

Expect `Staging delivery: accepted.` and one mock distribution. A different post with the same code or a transport replay should create zero additional distributions. In staging D1, verify the receipt in `tdlib_code_events` by chat/message ID, the matching `operations` row of type `code_distribution_run`, the mock outcome for each test player, and zero new Discord sends. A `duplicate` acknowledgement is valid for a replay. Historical posts, edits, forwarded messages and protected content are ineligible.

The listener opens the selected chat and waits for TDLib updates. Keep the PC awake, online and the terminal open during the test. The phone can be offline after authorization. The outbox retries interrupted HTTP submissions across restart and honors `Retry-After`. An unacknowledged event older than 48 hours expires locally. While the PC is asleep or disconnected, prompt delivery is unavailable and posts can be missed. [TDLib update handling](https://core.telegram.org/tdlib/getting-started#handling-updates)

Press Ctrl+C to stop the local listener, then switch the Worker back to a configuration with `TDLIB_SOURCE_ENABLED=false`. Reconcile accepted events, pending outbox work and unsent Discord summaries before restoring ordinary Discord delivery. For long-term unattended use of `@wosrewards`, check the applicable basis for forwarding code data from that third-party channel. Technical acceptance with the controlled channel proves transport and deduplication. [Telegram content terms](https://telegram.org/tos/content-licensing)

## Local verification

```powershell
python -m unittest discover -s tdlib -p "test_*.py"
npm run test:worker -- test/tdlib-intake.test.ts
npm run check
```
