# Hotmail / Outlook forwarding

A second tab in Mail Connect (go.vmhub.top) that manages automatic forwarding for many personal
Microsoft accounts (Hotmail, Outlook.com, Live). Every connected inbox forwards new mail to
**vaqz@vmdeet.art** and keeps its own copy.

Gmail Connect is unchanged and stays fully separate: Gmail still copies mail to **vaqz@vmhub.top**.

## How it works

Hotmail does not need the Worker to copy each email, unlike Gmail. On each account the Worker creates
one Outlook inbox rule named `Mail Connect forward to vaqz@vmdeet.art`:

- no conditions, so it applies to every incoming message
- one action, `forwardTo: vaqz@vmdeet.art`, with no delete, move or redirect, so the original stays
  in the Outlook inbox
- `stopProcessingRules: false`, so the account's other rules still run

Turning forwarding on or off just switches that rule on or off. Microsoft does the forwarding, so
the Worker does no per-email work and stays on the free plan.

| Piece | File |
| --- | --- |
| Entry point. Gmail requests and the Gmail cron go to `index.js` untouched; Hotmail paths and the Hotmail cron go to `ms/` | `worker/src/main.js` |
| Fixed Hotmail settings (destination, rule name, permissions, limits) | `worker/src/ms/config.js` |
| Microsoft sign-in, token refresh and rotation, Graph client | `worker/src/ms/graph.js` |
| Rule create/enable/disable/verify, batches, hourly check | `worker/src/ms/forwarding.js` |
| HTTP API | `worker/src/ms/routes.js` |
| Combined request budget (Microsoft calls + D1 queries) | `worker/src/ms/budget.js` |
| Database tables (additive) | `worker/migrations/0003_hotmail_forwarding.sql` |
| Hotmail tab | `hotmail.js`, `index.html`, `styles.css` |
| Tests | `worker/test/hotmail.test.mjs` |

### Security

- Sign-in uses Microsoft OAuth (personal accounts only, `/consumers`) with PKCE and a one-time
  state bound to your Cloudflare Access identity. Passwords never reach the app.
- Permissions: `MailboxSettings.ReadWrite` (inbox rules), `User.Read` (the account's address) and
  `offline_access`. The app cannot read mail. A sign-in that grants anything broader is refused.
- Tokens are stored only in D1, encrypted with AES-256-GCM (`TOKEN_ENCRYPTION_KEY`). They are
  bound to the Hotmail account id, so they can never be read as Gmail tokens. The API never returns
  them.
- Microsoft rotates the refresh token on every refresh, and the new one is stored each time.
- Same protections as Gmail: Cloudflare Access is required for everything, and every change must
  come from the same origin with the custom header.
- The destination is a code constant. If the optional `HOTMAIL_DESTINATION` variable does not match
  it, Hotmail changes are switched off instead of sending mail anywhere else.

### About 100 accounts on Workers Free

Workers Free allows 50 subrequests per request, counting both fetches and D1 queries, plus 10 ms of
CPU time. Hotmail work counts both against one budget of 45 and keeps a reserve for the worst case
(token refresh + missing rule + recreate).

- **Master switch:** the switch saves the setting, then the tab calls `/api/ms/apply` repeatedly.
  Each call handles up to 12 accounts. 100 accounts take about 9 calls, and a progress bar shows
  "Turning off 37 of 100…". An account that fails is reported and not retried in the same run, so
  the run always finishes. "Retry unfinished changes" runs them again.
- **Throttling:** if Microsoft asks the app to slow down, the run stops and the hourly check
  finishes the remaining accounts.
- **Hourly check** (cron `23 * * * *`, a separate invocation from the Gmail every-minute cron):
  - finishes pending changes
  - verifies the accounts checked longest ago (each account about every 6 hours)
  - refreshes each sign-in, which keeps Microsoft's 90-day refresh token alive
  - puts back rules that were deleted or switched off in Outlook, and shows a note
  - flags rules Outlook reports as broken
  - The account will then use 3 of the 5 cron triggers Workers Free allows.

### Account states shown in the tab

| State | Meaning | What to do |
| --- | --- | --- |
| Forwarding | Rule on and verified | — |
| Off | Rule off (or none) | — |
| Turning on… / Turning off… | Change not applied yet | Wait, or "Retry unfinished changes" |
| Blocked by Outlook | Outlook refused or switched off forwarding, or flags the rule as broken | Check the account in Outlook. Microsoft may restrict forwarding on new or unverified accounts |
| Error | Last change failed | "Check now" or "Retry unfinished changes" |
| Reconnect needed | Sign-in expired, was revoked or the password changed | Tap Reconnect |

## Microsoft setup (you do this once)

### 1. A Microsoft Entra directory

Since June 2024 Microsoft requires every new app registration to be in an Entra directory (tenant).
A personal Microsoft account on its own can no longer register apps.

- **If you already have a directory** (for example from an earlier Azure sign-up), use it.
- **Otherwise:** sign up for a free Azure account at https://azure.microsoft.com/free with a personal
  Microsoft account. This creates a "Default Directory" on Microsoft Entra ID Free.
  - Microsoft verifies your identity with a phone number and a credit or debit card. Prepaid cards
    are not accepted, and a small temporary hold may appear on the card.
  - Entra ID Free and app registrations have no charge.
  - The Azure free credit ends after 30 days. You do not need to upgrade or buy anything for this
    feature. Microsoft does not clearly guarantee how a directory behaves long term after the free
    subscription ends, so if Microsoft ever asks you to reactivate it, do so.
- The Microsoft 365 Developer Program is no longer open to most people, so the Azure sign-up is
  the practical route.

### 2. Register the app

At https://entra.microsoft.com, go to **Entra ID → App registrations → New registration**:

1. **Name:** `Mail Connect Hotmail`
2. **Supported account types:** **Personal Microsoft accounts only**
3. **Redirect URI:** platform **Web**, `https://go.vmhub.top/ms/oauth/callback`
4. Select **Register**.

Then:

5. **Authentication → Add URI** (same Web platform):
   `https://vaqz-gmail-connect-api-staging.vaqzvasquez.workers.dev/ms/oauth/callback` (test Worker).
   Leave "Access tokens" and "ID tokens" (implicit grant) unticked.
6. **API permissions → Add a permission → Microsoft Graph → Delegated permissions:** tick
   `MailboxSettings.ReadWrite` and `offline_access`. `User.Read` is already there. No admin consent
   is needed for personal accounts.
7. **Certificates & secrets → New client secret:** description `cloudflare-worker`, expiry 24
   months. Microsoft shows the **Value** only once; you'll paste it straight into Cloudflare in the
   next step.
8. **Overview:** note the **Application (client) ID**.

The Microsoft consent screen may show the app as unverified. That is expected for a private app
used only with your own accounts.

### 3. Put the credentials in Cloudflare (never in chat or GitHub)

Do this on the **test Worker** first; production comes after the test is approved.

1. Cloudflare dashboard → **Workers & Pages** → `vaqz-gmail-connect-api-staging` → **Settings →
   Variables and Secrets → Add**.
2. Type **Secret**, name `MS_CLIENT_SECRET`, paste the secret Value. Save / Deploy.
3. Add another **Secret** named `MS_CLIENT_ID` with the Application (client) ID.

The secret goes from Microsoft's page straight into Cloudflare's encrypted secret store. It is never
in the code, the repo, the browser or this chat. When it nears expiry, create a new one in Entra and
replace `MS_CLIENT_SECRET` the same way. If it expires, the Hotmail tab shows "Microsoft app
problem" and accounts are not disconnected.

## Test Worker (staging)

`wrangler.toml` defines `[env.staging]`:

- Worker `vaqz-gmail-connect-api-staging` on workers.dev only
- its own D1 database `vaqz-gmail-connect-staging`
- no custom domain
- no cron
- no Gmail push and no Gmail delivery binding

It cannot touch production data or send Gmail copies. Until its Access audience (`ACCESS_AUD`) is
filled in, it refuses every request.

Staging status (deployed 2026-12-06, after approval):

| Item | Value |
| --- | --- |
| URL | https://vaqz-gmail-connect-api-staging.vaqzvasquez.workers.dev |
| Worker | `vaqz-gmail-connect-api-staging` (workers.dev only, preview URLs off, no cron, no custom domain or routes) |
| D1 | `vaqz-gmail-connect-staging` (`394870a3-c9c5-4d7b-b48b-a4c7c55de97b`), binding `DB`, migrations 0001–0003 applied and recorded in `d1_migrations` |
| Access | Application "vaqz-gmail-connect-api-staging - Cloudflare Workers", attached to the Worker itself, policy: Cloudflare account members only. The Worker also verifies the Access token (audience in `ACCESS_AUD`) and `ALLOWED_EMAILS`, and returns 401 without it |
| Secrets | `TOKEN_ENCRYPTION_KEY` only: a new random key generated inside Cloudflare, not shared with production and never displayed. `MS_CLIENT_ID` / `MS_CLIENT_SECRET` are not set yet |
| Microsoft redirect URI | `https://vaqz-gmail-connect-api-staging.vaqzvasquez.workers.dev/ms/oauth/callback` |

The Gmail parts on staging are inert: there are no Google credentials, no push settings and no mail
binding, so nothing can be connected, synced or sent.

The upload was done through the Cloudflare API, because the build sandbox cannot install
Wrangler. Each of the 14 modules was verified by SHA-256 against this branch, and the Gmail
modules are byte-identical to production. Future staging deploys can use
`npm run deploy:staging` from a machine with Wrangler.

### Manual test on staging (with 1–2 real Hotmail accounts)

1. Connect a Hotmail account and confirm the rule appears in Outlook (Settings → Mail → Rules).
2. Send it a test email and confirm it arrives at vaqz@vmdeet.art **and** is still in the Outlook
   inbox.
3. Switch it off, send another test, and confirm it is not forwarded.
4. Run "Turn all off" and "Turn all on" with 2 accounts.
5. Revoke the app at https://account.live.com/consent/Manage, tap Check now and confirm it shows
   Reconnect needed. Then reconnect.

## Production rollout (only after your approval)

1. Apply migration 0003 to the production D1. It only adds new tables.
2. Add `MS_CLIENT_ID` and `MS_CLIENT_SECRET` to the production Worker.
3. Deploy. This switches the entry point to `src/main.js` and adds the `23 * * * *` cron. The Gmail
   code inside is byte-identical to what runs now.

Until the Microsoft secrets exist, the Hotmail tab only says "not configured", and Gmail behaves
exactly as before.

## Known limits

- **Forwarding restrictions:** Microsoft can restrict or switch off automatic forwarding to outside
  addresses on some personal accounts, especially new or unverified ones. The app detects this and
  shows "Blocked by Outlook", but it cannot override Microsoft.
- **Rules without conditions:** a rule with no conditions applies to all messages. This matches
  Outlook's behaviour, but it will be confirmed on staging with a real account before production.
- **Disconnect without access:** if a sign-in has already expired, disconnecting cannot remove the
  Outlook rule. The tab then says how to delete it in Outlook.
- **Removing the app from an account:** Microsoft offers no API to revoke a personal account's
  consent. Remove the app at https://account.live.com/consent/Manage if needed.
