# Gmail Connect Portal

Mobile-first portal for connecting Gmail accounts using Google OAuth.

## Architecture
- Static portal under gmail-connect/
- Cloudflare Worker API
- Gmail read-only scope
- D1 metadata and AES-GCM encrypted OAuth tokens; KV state (10-minute TTL)
- Cloudflare Access JWT validation for account management
- Scheduled sync placeholder (sync disabled)

## Setup checklist
1. Create a Google OAuth Web application.
2. Set redirect URI to your Worker URL ending in /oauth/callback.
3. Worker vars: GOOGLE_CLIENT_ID, PUBLIC_API_URL, PORTAL_ORIGIN, ACCESS_TEAM_DOMAIN, ACCESS_AUD.
4. Worker secrets: GOOGLE_CLIENT_SECRET, TOKEN_ENCRYPTION_KEY (base64url 32-byte key).
5. Create D1 and KV; replace IDs in wrangler.toml and apply schema.sql.
6. Protect portal/API host with Cloudflare Access; configure audience tag and team domain.
7. Test with a secondary Gmail account first.

## Implemented
- Random OAuth state with 10-minute TTL and one-time deletion
- Token exchange and Gmail profile lookup
- AES-GCM token encryption before D1 persistence
- Account list and disconnect APIs protected by Access JWT validation
- CORS origin allowlist

## Remaining
- Refresh-token lifecycle/reauthorization
- Gmail message/history sync
- Filtering and destination mailbox configuration
- Message delivery and MIME handling
- Retries, audit logs, automated tests/security review, deployment, mobile testing

Do not connect your primary Gmail yet. Sync and delivery are not implemented or tested.