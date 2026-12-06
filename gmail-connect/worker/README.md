# Gmail Connect

Mobile-first portal for connecting Gmail accounts with **read-only** Google OAuth and copying
new inbox mail to one **fixed** destination mailbox.

Live: https://go.vmhub.top (Cloudflare Access protected)

## Architecture
- One Worker (`vaqz-gmail-connect-api`) serves the portal (`../index.html`, `../app.js`, `../styles.css`,
  embedded at build time by `build.mjs`) **and** the API from the same origin. No CORS.
- Cloudflare Access application "vaqz-gmail-connect-api - Cloudflare Workers" protects the whole Worker
  (policy: Cloudflare account members). The Worker also verifies the Access JWT itself (signature,
  audience, issuer, expiry, `ALLOWED_EMAILS`) and fails closed if Access is not configured.
- D1 `vaqz-gmail-connect`: accounts, delivery log, OAuth states. Schema in `migrations/`.
- Gmail push notifications (`src/push.js`) trigger an instant sync; a cron every minute renews watches and polls as a safety net.
- `send_email` binding `EMAIL` locked to `vaqz@vmhub.top`; the same address is a code constant
  (`src/config.js`). There is no API or setting that changes the destination.

## Security
- Scope: only `https://www.googleapis.com/auth/gmail.readonly` is requested. Callback and token refresh
  reject any token whose granted scopes include anything else (the token is revoked).
- Only Gmail read endpoints are used: `users.getProfile`, `users.messages.list`, `users.messages.get`.
- OAuth: PKCE (S256), 256-bit state stored hashed in D1, bound to the signed-in Access user and to a
  `__Host-` HttpOnly cookie, single-use, 10-minute expiry.
- Tokens: AES-256-GCM, random IV, AAD bound to account id + field (`v1.<iv>.<ct>`). Key is the
  `TOKEN_ENCRYPTION_KEY` Worker secret.
- CSRF: state-changing API calls require same origin + `X-Gmail-Connect: 1` header.
- Strict CSP, no-referrer, HSTS, `no-store`. Workers logs redact query strings.

## Sync behaviour
- Only mail received **after** an account is connected is forwarded (`GMAIL_QUERY`, default `in:inbox`).
- Oldest first, max `MAX_MESSAGES_PER_RUN` (10) per account per run, ≤40 external subrequests per run.
- Deduplicated per Gmail message id; failed sends retry in order up to 5 times, then are marked failed.
- Per-account lock prevents overlapping manual/scheduled runs.
- Expired/revoked Google access marks the account "Reconnect needed".
- Forwarded mail contains text + HTML body, original headers, attachment names and an "Open in Gmail"
  link. Attachments themselves are not forwarded.

## Configuration
Vars are in `wrangler.toml`. Secrets (never commit):

| Secret | Status |
|---|---|
| `TOKEN_ENCRYPTION_KEY` | Set (generated in Cloudflare, never displayed) |
| `GOOGLE_CLIENT_ID` | **You must add** |
| `GOOGLE_CLIENT_SECRET` | **You must add** |

## Development
```bash
npm test          # builds the portal bundle and runs the test suite (Node 22+, no dependencies)
npm run deploy    # wrangler deploy (runs build.mjs first)
npm run migrate   # wrangler d1 migrations apply vaqz-gmail-connect --remote
```

## Hotmail / Outlook forwarding

A second tab manages Outlook inbox-rule forwarding to vaqz@vmdeet.art for many Microsoft accounts.
See [../HOTMAIL.md](../HOTMAIL.md) for architecture, Microsoft setup and the staging Worker.
