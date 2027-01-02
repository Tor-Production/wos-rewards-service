# Closed local REST attempt for #82

The Windows watcher at `09a6fe1` used its only reservation for
[message 501](https://t.me/wosrewards/501) on 2026-12-31. Its result was
`uncertain`. [§25](../../docs/whiteout-provider-decision.md#25-one-automatic-rest-attempt-for-82)
records the times and limits of the evidence. A staging mock summary cannot confirm
an in-game reward. The watcher exited and the stop marker is present. The approval
is spent, including on other machines and in Cloudflare.

On 2027-01-02 the player confirmed receipt of the reward in the game. The reason
for the original `uncertain` classification is unknown. Keep both observations.

## Read-only status

After `npm run rest-82:build`, run `node dist/task82/driver.mjs --status` to check
for local reservation, result and stop markers. The command reports `closed` even
when files are missing. It never reads the private approval, signs or submits.
The old watch, check and stop flags are inert. Preserve the original files in
`AppData/Local/wos-rewards-service/rest-82` under the Windows home directory.
An empty reservation or missing result cannot restore the budget.

## Offline regression tests

- `npm run test:rest-82` checks the closed command, receipt ordering, exclusive
  file claims and the HTTPS transport with a mocked Node client. Synthetic runs
  record only the time, outcome, last phase and optional HTTP status in a temporary
  directory. These observations cannot reconstruct the historical result.
- `npm run test:worker -- test/next-gift-rest.test.ts` checks the first qualifying
  publication, frozen roster and current State against local D1. A failure of the
  first candidate cannot promote the next gift.

The rehearsal reads the inbox before the final registry check. It requires the
11-receipt baseline ending in message 499, no pending handoffs and a matching
original gift. It checks freshness again before reservation and caps the provider
deadline at the earlier of 30 seconds or 48 hours after publication. A lost reply
or an expired deadline after reservation leaves the claim spent. The registry
read and local claim are separate operations. This is offline test coverage only.
