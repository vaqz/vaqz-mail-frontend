# Gmail Connect Portal

Mobile-first portal for connecting Gmail accounts using Google OAuth.

## Architecture
- Static portal under gmail-connect/
- Cloudflare Worker API
- Gmail read-only scope
- D1 metadata and AES-GCM encrypted OAuth tokens; KV state (10-minute TTL)
- Cloudflare Access JWT validation for account management
- Five-minute scheduled polling (configured after deployment)
- Cloudflare Email Service send binding

## Setup checklist
1. Create a Google OAuth Web application and enable Gmail API.
2. Set redirect URI to your Worker URL ending in /oauth/callback.
3. Worker vars: GOOGLE_CLIENT_ID, PUBLIC_API_URL, PORTAL_ORIGIN, ACCESS_TEAM_DOMAIN, ACCESS_AUD, DESTINATION_EMAIL, SEND_FROM.
4. Worker secrets: GOOGLE_CLIENT_SECRET, TOKEN_ENCRYPTION_KEY (base64url 32-byte key).
5. Create D1 and KV; replace IDs in wrangler.toml and apply schema.sql.
6. Protect the portal and account API with Cloudflare Access; configure audience tag and team domain. Add an Access bypass rule for the OAuth callback path `/oauth/callback` so Google can return to the Worker; OAuth state is validated there.
7. Onboard the sending domain to Cloudflare Email Service and verify the sender address. The binding is restricted to `netflixegy889@gmail.com` as its destination.
8. Configure the Gmail portal API URL in the frontend, then test using a secondary Gmail account.

## Implemented
- OAuth state generation, expiry, one-time validation
- OAuth token exchange and Gmail profile lookup
- AES-GCM encryption of access and refresh tokens
- Access JWT validation on account APIs
- List and disconnect accounts
- Token refresh when access token is expired/near expiry
- Manual and scheduled polling of Gmail messages (recent 2 days, max 20 per account per run)
- Message deduplication and delivery status tracking
- Email forwarding to configured destination using Cloudflare Email Service binding

## Known limitations
- Forwarded message is reconstructed from text/HTML body; attachments and full original MIME are not forwarded.
- Sync currently checks recent messages using Gmail query newer_than:2d and max 20 results; adjust query/pagination before production scale.
- Failed messages retry on subsequent runs; delivery can duplicate in rare send-success/DB-failure cases.
- OAuth callback, sync and outbound delivery have not been deployed or live-tested.
- No user-configurable filter rules yet; this is a single-user portal and Access protection is mandatory.

**Use a secondary Gmail account first.** Do not connect a primary mailbox until deployment and live testing are completed.