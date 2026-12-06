// Hotmail / Outlook forwarding manager: fixed, code-level constants.
//
// This module is deliberately independent of the Gmail Connect configuration (../config.js).
// Gmail copies go to vaqz@vmhub.top through the Worker's send_email binding; Hotmail mail is
// forwarded by Outlook itself, through an inbox rule, to the address below. Nothing here reads
// or changes the Gmail destination, and nothing in the Gmail code reads this one.

// The only address Hotmail/Outlook accounts are ever set to forward to.
export const HOTMAIL_FORWARD_TO = 'vaqz@vmdeet.art';
export const HOTMAIL_FORWARD_NAME = 'VMDeet inbox';

// Name of the Outlook inbox rule this app manages. Used to find our rule again after a
// reconnect, so an account never ends up with two forwarding rules (which would duplicate mail).
export const RULE_NAME = 'Mail Connect forward to vaqz@vmdeet.art';
export const RULE_PREFIX = 'Mail Connect forward';

// Personal Microsoft accounts only (Hotmail, Outlook.com, Live).
export const MS_AUTHORITY = 'https://login.microsoftonline.com/consumers/oauth2/v2.0';
export const GRAPH = 'https://graph.microsoft.com/v1.0';

// Least privilege: manage inbox rules + read the account's own address. No access to mail content.
export const MS_SCOPES = Object.freeze([
  'offline_access',
  'https://graph.microsoft.com/User.Read',
  'https://graph.microsoft.com/MailboxSettings.ReadWrite',
]);
export const REQUIRED_SCOPE = 'mailboxsettings.readwrite';
// Anything granted beyond this list (for example Mail.Read) makes the connection be refused.
export const ALLOWED_SCOPES = Object.freeze(['mailboxsettings.readwrite', 'user.read', 'offline_access', 'openid', 'profile', 'email']);

export const MS_STATE_COOKIE = '__Host-ms_oauth_state';
export const MS_STATE_TTL_SECONDS = 600;

// Separate hourly cron for Hotmail health checks. It runs as its own invocation, so it never
// competes with the every-minute Gmail cron for the per-invocation limits.
export const HOTMAIL_CRON = '23 * * * *';

// Workers Free allows 50 subrequests (fetch + D1 queries) per invocation. Hotmail work counts
// both against one budget and keeps a margin for the Access key fetch.
export const OP_BUDGET = 45;
// Worst case for one account: token refresh + PATCH (404) + list rules + create rule + spare.
export const OPS_PER_ACCOUNT_RESERVE = 6;
// Ops kept back for the final batch write and the progress count.
export const BATCH_OVERHEAD_RESERVE = 2;
export const APPLY_BATCH_LIMIT = 12;

export const LOCK_MS = 60_000;
export const CHECK_INTERVAL_MS = 6 * 3600_000; // each account is verified about every 6 hours
export const MAX_AUTO_ATTEMPTS = 5; // the cron stops retrying a failing account after this
export const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
