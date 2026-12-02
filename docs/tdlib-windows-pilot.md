# Windows TDLib staging pilot

The [isolated 48-hour pilot](tdlib-isolated-pilot.md) runs the public-channel test while ordinary staging continues to deliver Discord messages.

The Windows client receives new posts on a spare Telegram account and submits matching gift codes to the staging Worker. The first test uses a private channel controlled by the tester and a synthetic code. [Implementation task #60](https://github.com/Tor-Production/wos-rewards-service/issues/60).

## Sign in on the PC

1. Sign in to the spare account in the official phone app. Create a private broadcast channel for the first test. The phone can use Wi-Fi or mobile data throughout setup.
2. Open [Telegram API development tools](https://my.telegram.org/apps) in your personal browser. Enter the spare account's number in international format and the confirmation code delivered in Telegram. Open **API development tools**. If your application already exists, use its **App api_id** and **App api_hash**. Otherwise enter an app title such as `WOS Staging Listener`, a short name such as `wosstaginglistener`, select **Desktop**, and submit. Keep both values in your password manager. [Telegram's registration instructions](https://core.telegram.org/api/obtaining_api_id)
3. On 64-bit Windows with Python 3.14 and Tcl/Tk, double-click [tdlib/start.cmd](../tdlib/start.cmd). The launcher prepares its isolated environment under `.wrangler/tdlib-venv`. Enter the application ID and hash in the private terminal if prompted. Choose QR to approve this PC from the spare account on your phone under **Settings → Devices → Link Desktop Device**. The QR refreshes locally while the window is open. Alternatively choose the phone-number option and enter the one-time login code. [Telegram QR login](https://core.telegram.org/api/qr-login)
4. If Telegram requests its two-step verification password, the terminal displays the password hint when available. In the official phone app, switch to the same spare account and look under **Налаштування → Приватність і безпека → Двоетапна перевірка**. Use **Forgot password?** in the official app if needed and keep the phone signed in. QR login also follows Telegram's password requirement. The listener never initiates password or account resets. [Telegram FAQ](https://telegram.org/faq/uk) · [Password recovery](https://core.telegram.org/api/srp#password-recovery)
5. Once authorized, the client lists numeric IDs of joined channels from its 100 most recent main-list chats, then closes. Note the ID of the private test channel. You can rerun this after joining or creating the channel. To correct mistyped application credentials, run `tdlib\start.cmd configure`.
6. Telegram credentials and the encrypted TDLib database stay under `%LOCALAPPDATA%\WosRewards\tdlib-staging`. Windows DPAPI protects the key for the current Windows user. The local SQLite outbox contains minimal event data, including candidate codes. Treat this folder as private. The credentials grant a session on the spare account. It can be revoked in the phone app under **Settings → Devices**. [Telegram authorization](https://core.telegram.org/api/auth)

## Prepare the staging receiver

The receiver is disabled by default. Signing in on the PC requires no Worker deployment. For a reviewed staging cutover, use the existing `wos-rewards-service-staging` Worker, binding `STAGING_DB` and staging queues. Record the serving version and pending migration list. Apply the reviewed D1 range, including `0012_tdlib_code_events.sql`, before enabling this path. From journal `0008` the standard range includes `0009`–`0012`. Check the existing RSS migration prerequisites, preserve all source state, and keep RSS polling off. [RSS and Telegram migration context](whiteout-provider-decision.md#bounded-staging-rss-pilot)

Use the mock provider with production redemption, Discord delivery, Follow, community JSON, RSS and Telegram RSSHub polling disabled. Record Discord delivery counts, outstanding claims and the serving version at cutover. Set `$pilotChannel` to the chosen negative numeric chat ID in PowerShell. Run the first provisioning command from the reviewed checkout, under the same Windows account as the listener.

```powershell
.\.wrangler\tdlib-venv\Scripts\python.exe tdlib\stage_key.py --upload-for=$pilotChannel
```

This uploads the local Worker code, the enabled TDLib flag, the channel ID, the Discord delivery hold and the dedicated staging credential together in one version. The helper reads the DPAPI-protected local credential, or the explicit `TDLIB_INGEST_SECRET` environment override if set. It passes a delete-on-close file in the user's private application-data directory to the pinned Wrangler process and prints the resulting version ID. Keep this directory private to the Windows user. [Cloudflare version uploads with secrets](https://developers.cloudflare.com/workers/configuration/secrets/#upload-secrets-alongside-code)

If the staging credential already exists, the first-provisioning helper stops. Use the matching local credential and upload subsequent reviewed versions with the existing binding:

```powershell
npm exec -- wrangler versions upload --env staging --var DISCORD_DELIVERY_ENABLED:false --var TDLIB_SOURCE_ENABLED:true --var "TDLIB_CHANNEL_ID:$pilotChannel"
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

## End the private test

1. Stop the listener after its staging acknowledgement. Match the Telegram chat and message ID to the accepted D1 receipt. Use its operation ID for the remaining checks.
2. Once the mock outcomes are recorded, mark the synthetic gift code `disabled` for future registrations. Match its code, `source='tdlib-staging'` and `first_seen_event_id` to that receipt.
3. Keep Discord delivery off while the scheduler builds the test summary. Wait for `summary_state='built'` and verify that `summary_build_cursor`, `summary_chunk_total` and the count of output rows for this operation agree. Hold every pending, unclaimed `distribution_summary` row for this operation by setting `blocked_at`, `updated_at` and a descriptive `last_error`. Verify every expected chunk is held with zero attempts and no Discord message ID.
4. Restore the recorded staging Worker version. Confirm its traffic percentage, then verify that the held rows still have zero sends after the next scheduled run.

For long-term unattended use of `@wosrewards`, check the applicable basis for forwarding code data from that third-party channel. [Telegram content terms](https://telegram.org/tos/content-licensing)

## Local verification

```powershell
python -m unittest discover -s tdlib -p "test_*.py"
npm run test:worker -- test/tdlib-intake.test.ts
npm run check
```
