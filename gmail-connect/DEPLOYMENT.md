# Gmail Connect deployment

## Already done (Cloudflare account)
| Resource | Value |
|---|---|
| Worker | `vaqz-gmail-connect-api` → https://go.vmhub.top (custom domain; workers.dev stays on for the push endpoint) |
| D1 | `vaqz-gmail-connect` (`d6757f48-4aaf-4dae-8d2d-61e9bb20e81f`), migration `0001_init.sql` applied and recorded |
| Access app | "vaqz-gmail-connect-api - Cloudflare Workers", policy: Cloudflare account members, 24h session |
| Secret | `TOKEN_ENCRYPTION_KEY` (32-byte key generated in Cloudflare) |
| Cron | `* * * * *` (watch renewal + safety-net polling) |
| Email | `send_email` binding locked to `vaqz@vmhub.top` (verified Email Routing destination); sender `gmail-connect@vmhub.top` |
| Logs | Workers logs on, query strings redacted |

Preview URLs are disabled. Nothing else in the account was changed.

## Remaining: Google OAuth client (you)
1. Google Cloud Console → create/select a project → **APIs & Services → Library → Gmail API → Enable**.
2. **OAuth consent screen**: User type *External*, add scope `.../auth/gmail.readonly` only.
   While the app is in *Testing*, add every Gmail address you will connect under **Test users**.
   (Testing-mode refresh tokens expire after 7 days; publishing a restricted-scope app requires Google
   verification. For personal use, Testing + reconnect weekly is the simplest option.)
3. **Credentials → Create credentials → OAuth client ID → Web application**.
   Authorized redirect URI (exact):
   `https://go.vmhub.top/oauth/callback`
4. Add both values as **Secrets** (not plain-text variables) on the Worker:
   Cloudflare dashboard → Workers & Pages → `vaqz-gmail-connect-api` → Settings → Variables and Secrets →
   Add → Type **Secret**: `GOOGLE_CLIENT_ID`, then `GOOGLE_CLIENT_SECRET`.
   Or from `gmail-connect/worker`: `npx wrangler secret put GOOGLE_CLIENT_ID` and
   `npx wrangler secret put GOOGLE_CLIENT_SECRET`.
   Do not paste them into chat, code, or commit them.

## Test
1. Open the portal on your phone, sign in through Cloudflare Access.
2. Setup status should show both checks green.
3. Connect a **secondary** Gmail account first; confirm Google shows only "Read your email messages and settings".
4. Send that account a test email → tap **Sync now** (push delivers within seconds; the cron catches anything missed within a minute) → confirm it arrives at the destination.
5. Disconnect → confirm the account disappears and the app is gone from myaccount.google.com/permissions.

## Redeploying
From `gmail-connect/worker`: `npm test && npm run deploy`. Secrets are kept across deploys.
