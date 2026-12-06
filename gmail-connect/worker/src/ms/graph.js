// Microsoft identity platform (personal accounts) + Microsoft Graph client.
// Tokens are only ever held server-side, encrypted at rest with TOKEN_ENCRYPTION_KEY under a
// Hotmail-specific AAD namespace ("ms:<id>"), so they can never be swapped with Gmail tokens.
import { decryptToken, encryptToken } from '../crypto.js';
import { MsBudgetExceeded } from './budget.js';
import { ALLOWED_SCOPES, GRAPH, HOTMAIL_FORWARD_TO, MS_AUTHORITY, MS_SCOPES, REQUIRED_SCOPE, TOKEN_REFRESH_MARGIN_MS } from './config.js';

export class MsReauthRequired extends Error {}
export class MsAppConfigError extends Error {}
export class MsThrottled extends Error {
  constructor(message, retryAfter) { super(message); this.retryAfter = retryAfter; }
}
export class MsGraphError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

export const tokenAad = id => 'ms:' + id;

export function msRedirectUri(env) {
  return `${String(env.PUBLIC_BASE_URL).replace(/\/+$/, '')}/ms/oauth/callback`;
}

// The Hotmail destination is fixed in code. An optional HOTMAIL_DESTINATION var that does not
// match it switches forwarding changes off instead of sending mail anywhere else.
export function hotmailDestinationLocked(env) {
  return !env.HOTMAIL_DESTINATION || String(env.HOTMAIL_DESTINATION).toLowerCase() === HOTMAIL_FORWARD_TO;
}

export function msConfigured(env) {
  return Boolean(env.MS_CLIENT_ID && env.MS_CLIENT_SECRET && env.PUBLIC_BASE_URL && env.TOKEN_ENCRYPTION_KEY && hotmailDestinationLocked(env));
}

export function buildMsAuthUrl(env, state, codeChallenge, loginHint) {
  const u = new URL(MS_AUTHORITY + '/authorize');
  const params = {
    client_id: env.MS_CLIENT_ID,
    response_type: 'code',
    redirect_uri: msRedirectUri(env),
    response_mode: 'query',
    scope: MS_SCOPES.join(' '),
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    // Always show the account picker, so connecting many accounts in a row is easy.
    prompt: 'select_account',
  };
  if (loginHint) params.login_hint = loginHint;
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
}

// "https://graph.microsoft.com/MailboxSettings.ReadWrite" -> "mailboxsettings.readwrite"
export function normalizeScopes(scopeString) {
  return String(scopeString || '').split(/\s+/).filter(Boolean)
    .map(s => s.replace(/^https:\/\/graph\.microsoft\.com\//i, '').toLowerCase());
}

export function checkMsScopes(scopeString) {
  const granted = normalizeScopes(scopeString);
  if (!granted.includes(REQUIRED_SCOPE)) throw new Error('Mailbox settings permission was not granted');
  const extra = granted.filter(s => !ALLOWED_SCOPES.includes(s));
  if (extra.length) throw new Error('Unexpected extra permissions were granted: ' + extra.join(' '));
  return granted;
}

async function tokenRequest(env, budget, params) {
  let res;
  try {
    res = await budget.fetch(MS_AUTHORITY + '/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: env.MS_CLIENT_ID, client_secret: env.MS_CLIENT_SECRET, scope: MS_SCOPES.join(' '), ...params }),
    });
  } catch (e) {
    if (e instanceof MsBudgetExceeded) throw e;
    throw new MsGraphError('Could not reach Microsoft sign-in: ' + String(e?.message || e), 0);
  }
  const data = await res.json().catch(() => ({}));
  if (res.ok && data.access_token) return data;
  const code = String(data.error || '');
  if (code === 'invalid_client' || code === 'unauthorized_client')
    throw new MsAppConfigError('The Microsoft app credentials were rejected. The client secret may have expired.');
  if (res.status === 429 || res.status >= 500 || code === 'temporarily_unavailable')
    throw new MsThrottled('Microsoft sign-in is busy. It will be retried automatically.', Number(res.headers.get('Retry-After')) || 60);
  if (['invalid_grant', 'interaction_required', 'consent_required', 'invalid_scope'].includes(code) || res.status === 400 || res.status === 401)
    throw new MsReauthRequired('Microsoft sign-in expired or was revoked. Reconnect this account.');
  throw new MsGraphError('Microsoft token request failed (' + (code || res.status) + ')', res.status);
}

export function exchangeMsCode(env, budget, code, codeVerifier) {
  return tokenRequest(env, budget, { grant_type: 'authorization_code', code, redirect_uri: msRedirectUri(env), code_verifier: codeVerifier });
}

export function refreshMsToken(env, budget, refreshToken) {
  return tokenRequest(env, budget, { grant_type: 'refresh_token', refresh_token: refreshToken });
}

export async function encryptMsTokens(env, id, { access_token, refresh_token, expires_in }) {
  const key = env.TOKEN_ENCRYPTION_KEY;
  return {
    access: await encryptToken(access_token, key, tokenAad(id), 'access'),
    refresh: refresh_token ? await encryptToken(refresh_token, key, tokenAad(id), 'refresh') : null,
    expiry: Date.now() + (Number(expires_in) || 3600) * 1000,
  };
}

async function graphFetch(budget, accessToken, method, path, body) {
  const init = { method, headers: { Authorization: 'Bearer ' + accessToken } };
  if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
  return budget.fetch(GRAPH + path, init);
}

export async function graphMe(budget, accessToken) {
  const res = await graphFetch(budget, accessToken, 'GET', '/me?$select=id,displayName,mail,userPrincipalName');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new MsGraphError('Could not read the Microsoft account profile (' + res.status + ')', res.status);
  return data;
}

// A Graph client bound to one stored account. Refreshes the access token when needed (Microsoft
// rotates the refresh token on every refresh; the new pair is kept in `tokenUpdate` for the
// caller to persist) and retries once with a fresh token after a 401.
export function msClient(row, env, budget) {
  let access = null;
  const client = {
    tokenUpdate: null,
    async token(force = false) {
      if (access && !force) return access;
      const key = env.TOKEN_ENCRYPTION_KEY;
      if (!force && Number(row.token_expiry) > Date.now() + TOKEN_REFRESH_MARGIN_MS) {
        access = await decryptToken(row.encrypted_access_token, key, tokenAad(row.id), 'access');
        return access;
      }
      const refresh = await decryptToken(row.encrypted_refresh_token, key, tokenAad(row.id), 'refresh');
      const data = await refreshMsToken(env, budget, refresh);
      if (data.scope) {
        try { checkMsScopes(data.scope); } catch (e) { throw new MsReauthRequired('Microsoft permissions changed. Reconnect this account. (' + e.message + ')'); }
      }
      client.tokenUpdate = await encryptMsTokens(env, row.id, data);
      row.token_expiry = client.tokenUpdate.expiry;
      access = data.access_token;
      return access;
    },
    async call(method, path, body) {
      let res = await graphFetch(budget, await client.token(), method, path, body);
      if (res.status === 401) res = await graphFetch(budget, await client.token(true), method, path, body);
      if (res.status === 401) throw new MsReauthRequired('Microsoft rejected the sign-in for this account. Reconnect it.');
      if (res.status === 403) throw new MsReauthRequired('Microsoft denied access to mailbox settings. Reconnect this account and accept the permission.');
      if (res.status === 429 || res.status === 503) throw new MsThrottled('Microsoft is limiting requests. It will be retried automatically.', Number(res.headers.get('Retry-After')) || 60);
      if (res.status === 404) return { status: 404, data: null };
      const data = res.status === 204 ? null : await res.json().catch(() => null);
      if (!res.ok) throw new MsGraphError('Microsoft Graph error ' + res.status + (data?.error?.message ? ': ' + String(data.error.message).slice(0, 200) : ''), res.status);
      return { status: res.status, data };
    },
  };
  return client;
}
