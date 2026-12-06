# Live production sync (recovery)

On 2026-12-06 the code running in production differed from GitHub. Production version 11 of the
`vaqz-gmail-connect-api` Worker (uploaded 2026-11-28 18:03 UTC) had been deployed by manual
uploads after the last commit on `feature/gmail-connect-mobile-portal` (29bb061, 11:50 UTC).
This branch (`recovery/live-production-sync`) brings GitHub back in line with production.
Nothing in production was changed.

## How it was verified

- Every file in the live Worker was downloaded (read-only) and hashed with SHA-256.
- The recovered source files match the live files byte for byte.
- Running `node build.mjs` on the recovered portal files reproduces the live
  `static.generated.js` exactly.

| File | Live SHA-256 (first 12) | Status vs. GitHub before recovery |
| --- | --- | --- |
| worker/src/auth.js | d343d4bb0300 | unchanged |
| worker/src/crypto.js | 1a57ce38aede | unchanged |
| worker/src/config.js | f00af830548c | changed |
| worker/src/google.js | 22854d8f3a06 | changed |
| worker/src/index.js | 4321ce1be1f9 | changed |
| worker/src/sync.js | 49ea43ee21a0 | changed |
| worker/src/push.js | 14d23ccb15cc | missing from GitHub (added) |
| index.html (portal) | 6976ebbfa41c | changed |
| app.js (portal) | 13b391db4ce3 | changed |
| styles.css (portal) | 1508ced92f0e | unchanged |
| worker/src/static.generated.js (build output, not committed) | 330093f9b2d0 | reproduced exactly by build.mjs |

## Migration 0002_push_watch.sql

Production D1 records `0002_push_watch.sql` as applied on 2026-11-28 17:09 UTC, but the file was
never committed, and D1 keeps only the migration's name, not its text. The file was rebuilt from
the live schema. Applying 0001 + 0002 to an empty database produces a `connected_accounts`
definition identical to the one stored in production. It must **not** be re-applied to
production: D1 already lists it as applied, so `wrangler d1 migrations apply` will skip it.

## What production has that GitHub did not

- Gmail push notifications (instant delivery) via `src/push.js`: `/gmail/push` endpoint verified
  with Google's signed token, Gmail watch start on connect, watch renewal in the cron, and
  safety-net polling that skips accounts push already synced.
- Every-minute cron (was every 5 minutes).
- Destination `vaqz@vmhub.top`, sender `gmail-connect@vmhub.top`, portal at `https://go.vmhub.top`
  (workers.dev GET requests redirect there).
- Forwarded mail keeps its original subject (no `[Gmail: …]` prefix).
- Large emails (over 300 KB) are forwarded as a preview plus an "Open in Gmail" link.
- Messages that already failed 5 times are no longer retried.
- The status API shows the full destination address and whether instant delivery is on.
- Fix for an "Illegal invocation" error in the subrequest budget wrapper.

## Other changes in this branch

- `wrangler.toml` now matches the live settings (variables, custom domain, cron, `send_email`
  destination, logs). No secrets are in the file.
- Test helpers apply every migration in order. The subject assertions were updated for the
  no-prefix behaviour. A new `test/push.test.mjs` adds 10 tests for push notifications.
- README and DEPLOYMENT notes were updated to the live addresses.
