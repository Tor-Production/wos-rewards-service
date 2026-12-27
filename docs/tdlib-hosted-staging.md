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
