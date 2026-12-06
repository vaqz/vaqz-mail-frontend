// Google OAuth + Gmail API client. Read-only: the only Gmail endpoints used are
// users.getProfile, users.messages.list and users.messages.get.
import { ALLOWED_SCOPES, GMAIL_READONLY_SCOPE } from './config.js';
import { decryptToken, encryptToken } from './crypto.js';

const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';

export class BudgetExceeded extends Error {}
export class ReauthRequired extends Error {}
export class GmailError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

// Counts external subrequests so one invocation stays under the Workers limit.
export class Budget {
  // Wrap fetch so it is never called with `this` set to the Budget (Workers throws
  // "Illegal invocation" for that).
  constructor(limit, fetchImpl = fetch) { this.remaining = limit; this.fetchImpl = (url, init) => fetchImpl(url, init); }
  async fetch(url, init) {
    if (this.remaining <= 0) throw new BudgetExceeded('Subrequest budget exhausted');
    this.remaining--;
    return this.fetchImpl(url, init);
  }
}

export function redirectUri(env) {
  return `${String(env.PUBLIC_BASE_URL).replace(/\/+$/, '')}/oauth/callback`;
}

export function oauthConfigured(env) {
  return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.PUBLIC_BASE_URL && env.TOKEN_ENCRYPTION_KEY);
}

export function buildAuthUrl(env, state, codeChallenge) {
  const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  const params = {
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri(env),
    response_type: 'code',
    scope: GMAIL_READONLY_SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'false',
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  };
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
}

// Throws unless the granted scopes are exactly within the read-only allow-list.
export function assertReadOnlyScopes(scopeString) {
  const granted = String(scopeString || '').split(/\s+/).filter(Boolean);
  if (!granted.includes(GMAIL_READONLY_SCOPE)) throw new Error('Gmail read-only permission was not granted');
  const extra = granted.filter(s => !ALLOWED_SCOPES.includes(s));
  if (extra.length) throw new Error('Unexpected extra permissions were granted: ' + extra.join(' '));
  return granted;
}

export async function exchangeCode(env, budget, code, codeVerifier) {
  const res = await budget.fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri(env),
      grant_type: 'authorization_code',
      code_verifier: codeVerifier,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw new Error('Token exchange failed (' + (data.error || res.status) + ')');
  return data;
}

export async function revokeToken(budget, token) {
  try {
    await budget.fetch('https://oauth2.googleapis.com/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }),
    });
  } catch (e) {
    console.error('OAuth revocation failed:', String(e && e.message));
  }
}

export async function gmailGet(budget, accessToken, path) {
  const res = await budget.fetch(GMAIL + path, { headers: { Authorization: 'Bearer ' + accessToken } });
  if (res.status === 401) throw new ReauthRequired('Gmail rejected the access token');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new GmailError('Gmail API error ' + res.status + (data.error?.message ? ': ' + data.error.message : ''), res.status);
  return data;
}

// Returns a valid access token, refreshing (and re-encrypting) it when near expiry.
export async function getAccessToken(row, env, budget, { forceRefresh = false } = {}) {
  const key = env.TOKEN_ENCRYPTION_KEY;
  if (!forceRefresh && row.token_expiry && row.token_expiry > Date.now() + 60_000) {
    return decryptToken(row.encrypted_access_token, key, row.id, 'access');
  }
  const refresh = await decryptToken(row.encrypted_refresh_token, key, row.id, 'refresh');
  const res = await budget.fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: refresh,
      grant_type: 'refresh_token',
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    if (data.error === 'invalid_grant' || res.status === 400 || res.status === 401) throw new ReauthRequired('Google refresh token is no longer valid');
    throw new GmailError('Token refresh failed (' + res.status + ')', res.status);
  }
  if (data.scope) assertReadOnlyScopes(data.scope);
  const expiry = Date.now() + (data.expires_in || 3600) * 1000;
  await env.DB.prepare('UPDATE connected_accounts SET encrypted_access_token=?, token_expiry=?, updated_at=CURRENT_TIMESTAMP WHERE id=?')
    .bind(await encryptToken(data.access_token, key, row.id, 'access'), expiry, row.id).run();
  row.token_expiry = expiry;
  return data.access_token;
}
