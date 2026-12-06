// Fixed, code-level constants. These are intentionally NOT configurable at runtime.

// The only mailbox Gmail messages may ever be delivered to. The send_email binding in
// wrangler.toml is also locked to this address (destination_address), so changing it
// requires both a code change and a binding change plus a redeploy.
export const FIXED_DESTINATION = 'vaqz@vmhub.top';

// The only Google OAuth scope this app may request or accept.
export const GMAIL_READONLY_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
export const ALLOWED_SCOPES = Object.freeze([GMAIL_READONLY_SCOPE]);

export const OAUTH_STATE_TTL_SECONDS = 600;
export const STATE_COOKIE = '__Host-gc_oauth_state';

// Workers Free allows 50 external subrequests per invocation. Keep a safety margin.
export const SUBREQUEST_BUDGET = 40;
export const DEFAULT_MAX_MESSAGES_PER_RUN = 10;
export const MAX_SEND_ATTEMPTS = 5;
export const SYNC_LOCK_SECONDS = 300;
export const CURSOR_OVERLAP_SECONDS = 300;
export const MAX_BODY_CHARS = 200_000;
// Messages larger than this are forwarded as a summary + "Open in Gmail" link, so a single
// huge email cannot exhaust the Workers Free CPU limit.
export const MAX_FULL_MESSAGE_BYTES = 300_000;
