# Deployment steps (configuration is still required)

## 1. Create Cloudflare resources
From `gmail-connect/worker`:
- `npx wrangler d1 create vaqz-gmail-connect`
- `npx wrangler kv namespace create OAUTH_STATE`
Copy returned IDs into `wrangler.toml` (replace the placeholders).
Apply schema: `npx wrangler d1 execute vaqz-gmail-connect --remote --file schema.sql`.

## 2. Google OAuth
- In Google Cloud Console, create/select a project and enable Gmail API.
- Create an OAuth Client ID (Web application).
- Add authorized redirect URI: `https://YOUR-WORKER-DOMAIN/oauth/callback`.
- The current scope is read-only: `https://www.googleapis.com/auth/gmail.readonly`.
- Keep client secret out of the repository.

## 3. Cloudflare Email Service
- Onboard a sending domain in Cloudflare Email Service and complete its DNS verification.
- Choose a sender address on the verified domain (configure `SEND_FROM`).
- The Wrangler email binding is restricted to the destination `netflixegy889@gmail.com`.
- Cloudflare Free can send only to verified destination addresses; verify that destination for testing, or use the plan/feature that permits the intended recipient.

## 4. Worker settings
Set vars in the Worker dashboard or Wrangler:
- `GOOGLE_CLIENT_ID`
- `PUBLIC_API_URL` (Worker origin, no trailing slash)
- `PORTAL_ORIGIN` (portal origin)
- `ACCESS_TEAM_DOMAIN` (team name only, without scheme)
- `ACCESS_AUD` (Access app audience tag)
- `SEND_FROM` (verified sender address)
- Optional `GMAIL_QUERY` (default: `newer_than:2d`)

Set secrets:
- `GOOGLE_CLIENT_SECRET`
- `TOKEN_ENCRYPTION_KEY` (base64url-encoded 32-byte key)

Generate key with Node:
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

From `gmail-connect/worker`:
```bash
npm install
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put TOKEN_ENCRYPTION_KEY
npm run deploy
``

## 5. Cloudflare Access
Protect the portal and Worker account-management endpoints with Access. Restrict policy to your own identity.
**Bypass the OAuth callback path** `/oauth/callback` from Access login enforcement so Google can reach it; the callback validates a one-use, 10-minute OAuth state.
Do not expose the account API without Access. Keep the Worker `workers.dev` host protected or disable it after configuring a protected custom domain.

## 6. Static portal
Host the contents of `gmail-connect/` as a static site (Cloudflare Pages recommended). Before publishing, set `window.GMAIL_CONNECT_API` in `config.js` to the Worker origin.
Protect the portal itself with Access and use the same origin configured as `PORTAL_ORIGIN`.

## 7. Test safely
- Start with a secondary Gmail account.
- Connect and verify account appears.
- Manual sync: confirm the destination inbox receives the message.
- Disconnect: confirm account is removed and OAuth token revoke is attempted.
- Verify scheduled five-minute polling.
- Check logs for errors before connecting primary mailbox.

## Known feature limits
- Recent-message polling (default two days), maximum 100 listed messages per run, no pagination/history cursor yet.
- Extracted text/HTML only; attachments and original MIME are not forwarded.
- No configurable filtering UI yet. Use `GMAIL_QUERY` Worker variable for Gmail search query.
- Deployment and live OAuth/send tests are not performed from this repository work.
