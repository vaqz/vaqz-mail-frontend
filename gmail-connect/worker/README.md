# Gmail Connect Worker (starter)

## Architecture
- Mobile portal static files under `gmail-connect/`
- Cloudflare Worker API
- Google OAuth authorization using Gmail read-only scope
- D1 for connected-account metadata and encrypted OAuth tokens
- Manual sync endpoint in initial MVP
- Optional Cloudflare Email Workers outbound binding for mail delivery

## Configuration to finish before real account connections
- `GOOGLE_CLIENT_ID` (variable)
- `GOOGLE_CLIENT_SECRET` (secret)
- `TOKEN_ENCRYPTION_KEY` (secret; 32-byte encryption key)
- `PORTAL_AUTH_SECRET` (secret; protect account management endpoints)
- `DESTINATION_EMAIL` (your Vaqz Mobiz receiving mailbox)
- `PUBLIC_API_URL`
- `PORTAL_ORIGIN`

Google OAuth consent screen must be configured and redirect URI must exactly match Worker URL `/oauth/callback`. Gmail read-only scope is the intended least-privilege starting point.

**Starter only:** OAuth callback, token encryption, authenticated account-management routes, filtering, sync cursor persistence, duplicate detection and outbound delivery are not complete. Do not connect real accounts until these components are implemented and reviewed.
