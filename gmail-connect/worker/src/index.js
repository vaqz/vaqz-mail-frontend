// Gmail Connect: portal + API served from one origin, protected by Cloudflare Access.
import { verifyAccess } from './auth.js';
import { FIXED_DESTINATION, GMAIL_READONLY_SCOPE, OAUTH_STATE_TTL_SECONDS, STATE_COOKIE, SUBREQUEST_BUDGET } from './config.js';
import { ConfigError, decryptToken, encryptToken, randomToken, sha256b64url, timingSafeEqual } from './crypto.js';
import { Budget, assertReadOnlyScopes, buildAuthUrl, exchangeCode, gmailGet, oauthConfigured, revokeToken } from './google.js';
import { deliveryConfigured, syncAccount } from './sync.js';
import { cronTick, ensureWatch, handlePush, pushConfigured } from './push.js';
import { STATIC_FILES } from './static.generated.js';

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'Strict-Transport-Security': 'max-age=31536000',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

function respond(body, status = 200, headers = {}) {
  return new Response(body, { status, headers: { ...SECURITY_HEADERS, 'Cache-Control': 'no-store', ...headers } });
}
const json = (data, status = 200, headers = {}) => respond(JSON.stringify(data), status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
const redirect = (location, headers = {}) => respond(null, 302, { Location: location, ...headers });

function getCookie(req, name) {
  const raw = req.headers.get('Cookie') || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}
const stateCookie = (value, maxAge) => `${STATE_COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;


export default {
  async fetch(request, env, ctx) {
    try {
      return await handle(request, env, ctx);
    } catch (e) {
      console.error('Unhandled error:', String(e?.message || e));
      const msg = e instanceof ConfigError ? 'Server configuration is incomplete.' : 'Unexpected server error.';
      return json({ error: msg }, 500);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(cronTick(env).then(r => console.log('Scheduled sync', JSON.stringify(r))).catch(e => console.error('Scheduled sync failed:', String(e?.message || e))));
  },
};

export async function handle(req, env, ctx, fetchImpl = fetch) {
  const url = new URL(req.url);
  const path = url.pathname;

  if (path === '/health') return json({ ok: true, service: 'gmail-connect' });

  // Pub/Sub push endpoint: authenticated by Google's OIDC token (bypasses Cloudflare Access).
  if (path === '/gmail/push' && req.method === 'POST') return handlePush(req, env, ctx, fetchImpl);

  // Old addresses (e.g. the workers.dev URL) forward to the short portal address.
  const canonical = env.PUBLIC_BASE_URL ? new URL(env.PUBLIC_BASE_URL).host : url.host;
  if (url.host !== canonical && req.method === 'GET') return redirect(`https://${canonical}${path}${url.search}`);

  // Everything else requires a verified Cloudflare Access identity (fails closed).
  const identity = await verifyAccess(req, env, fetchImpl);
  if (!identity) return json({ error: 'Authentication required.' }, 401);

  // Static portal.
  if (req.method === 'GET' && STATIC_FILES[path === '/' ? '/index.html' : path]) {
    const f = STATIC_FILES[path === '/' ? '/index.html' : path];
    return respond(f.body, 200, { 'Content-Type': f.type });
  }

  if (path === '/oauth/callback' && req.method === 'GET') return oauthCallback(req, env, url, identity, fetchImpl);

  if (!path.startsWith('/api/')) return json({ error: 'Not found' }, 404);

  // CSRF protection for state-changing calls: same-origin + custom header (forces a CORS
  // preflight that this Worker never approves).
  if (req.method !== 'GET') {
    const origin = req.headers.get('Origin');
    if ((origin && origin !== url.origin) || req.headers.get('X-Gmail-Connect') !== '1') return json({ error: 'Request blocked.' }, 403);
  }

  if (path === '/api/status' && req.method === 'GET') {
    return json({
      user: identity.email,
      oauthConfigured: oauthConfigured(env),
      deliveryConfigured: deliveryConfigured(env),
      instantConfigured: pushConfigured(env),
      destination: FIXED_DESTINATION,
      scope: GMAIL_READONLY_SCOPE,
      query: env.GMAIL_QUERY || 'in:inbox',
    });
  }

  if (path === '/api/accounts' && req.method === 'GET') {
    const rows = await env.DB.prepare(`SELECT id, email, status, connected_at, last_sync_at, last_sync_result, last_error, messages_forwarded, watch_expiration, watch_error
      FROM connected_accounts ORDER BY connected_at DESC`).all();
    const now = Date.now();
    return json({ accounts: (rows.results || []).map(({ watch_expiration, ...r }) => ({ ...r, instant: Number(watch_expiration) > now, last_sync_result: safeParse(r.last_sync_result) })) });
  }

  if (path === '/api/oauth/start' && req.method === 'POST') {
    if (!oauthConfigured(env)) return json({ error: 'Google sign-in is not configured yet. Add the Google OAuth client ID and secret to the Worker.' }, 503);
    const state = randomToken(32);
    const verifier = randomToken(48);
    const now = Math.floor(Date.now() / 1000);
    await env.DB.prepare('INSERT INTO oauth_states (state_hash, subject, code_verifier, created_at, expires_at) VALUES (?,?,?,?,?)')
      .bind(await sha256b64url(state), identity.sub, await encryptToken(verifier, env.TOKEN_ENCRYPTION_KEY, 'oauth-state', 'verifier'), now, now + OAUTH_STATE_TTL_SECONDS).run();
    const authUrl = buildAuthUrl(env, state, await sha256b64url(verifier));
    return json({ url: authUrl }, 200, { 'Set-Cookie': stateCookie(state, OAUTH_STATE_TTL_SECONDS) });
  }

  const m = path.match(/^\/api\/accounts\/([A-Za-z0-9-]{1,64})(\/sync)?$/);
  if (m) {
    const row = await env.DB.prepare('SELECT * FROM connected_accounts WHERE id=?').bind(m[1]).first();
    if (!row) return json({ error: 'Account not found.' }, 404);

    if (m[2] && req.method === 'POST') {
      if (!deliveryConfigured(env)) return json({ error: 'Delivery to the destination mailbox is not configured.' }, 503);
      try {
        const result = await syncAccount(row, env, new Budget(SUBREQUEST_BUDGET, fetchImpl));
        return json(result);
      } catch (e) {
        return json({ error: 'Sync failed: ' + String(e?.message || e).slice(0, 200) }, 502);
      }
    }
    if (!m[2] && req.method === 'DELETE') {
      try {
        const refresh = await decryptToken(row.encrypted_refresh_token, env.TOKEN_ENCRYPTION_KEY, row.id, 'refresh');
        await revokeToken(new Budget(2, fetchImpl), refresh);
      } catch (e) {
        console.error('Could not revoke token during disconnect:', String(e?.message || e));
      }
      await env.DB.prepare('DELETE FROM connected_accounts WHERE id=?').bind(row.id).run();
      return json({ ok: true });
    }
  }
  return json({ error: 'Not found' }, 404);
}

function safeParse(s) { try { return s ? JSON.parse(s) : null; } catch { return null; } }

async function oauthCallback(req, env, url, identity, fetchImpl) {
  const clear = { 'Set-Cookie': stateCookie('', 0) };
  const fail = code => redirect('/?error=' + encodeURIComponent(code), clear);

  const state = url.searchParams.get('state');
  const cookieState = getCookie(req, STATE_COOKIE);
  if (!state || !cookieState || !timingSafeEqual(state, cookieState)) return fail('state');

  // One-time use: delete the state row and only proceed if this request removed it.
  const stateHash = await sha256b64url(state);
  const stored = await env.DB.prepare('SELECT subject, code_verifier, expires_at FROM oauth_states WHERE state_hash=?').bind(stateHash).first();
  const del = await env.DB.prepare('DELETE FROM oauth_states WHERE state_hash=?').bind(stateHash).run();
  if (!stored || (del.meta?.changes ?? 0) !== 1) return fail('state');
  if (stored.expires_at < Math.floor(Date.now() / 1000)) return fail('expired');
  if (stored.subject !== identity.sub) return fail('state');

  if (url.searchParams.get('error')) return fail(url.searchParams.get('error') === 'access_denied' ? 'denied' : 'google');
  const code = url.searchParams.get('code');
  if (!code) return fail('google');
  if (!oauthConfigured(env)) return fail('config');

  const budget = new Budget(8, fetchImpl);
  let token;
  try {
    const verifier = await decryptToken(stored.code_verifier, env.TOKEN_ENCRYPTION_KEY, 'oauth-state', 'verifier');
    token = await exchangeCode(env, budget, code, verifier);
  } catch (e) {
    console.error('OAuth token exchange failed:', String(e?.message || e));
    return fail('exchange');
  }
  try {
    assertReadOnlyScopes(token.scope);
  } catch {
    await revokeToken(budget, token.refresh_token || token.access_token);
    return fail('scope');
  }

  let profile;
  try { profile = await gmailGet(budget, token.access_token, '/profile'); }
  catch { return fail('profile'); }
  const email = String(profile.emailAddress || '').toLowerCase();
  if (!email) return fail('profile');

  const existing = await env.DB.prepare('SELECT id FROM connected_accounts WHERE email=?').bind(email).first();
  const id = existing ? existing.id : crypto.randomUUID();
  if (!existing && !token.refresh_token) return fail('refresh');
  const key = env.TOKEN_ENCRYPTION_KEY;
  const access = await encryptToken(token.access_token, key, id, 'access');
  const expiry = Date.now() + (token.expires_in || 3600) * 1000;

  if (existing) {
    const sets = ['encrypted_access_token=?', 'token_expiry=?', "status='active'", 'scope=?', 'last_error=NULL', 'updated_at=CURRENT_TIMESTAMP'];
    const vals = [access, expiry, token.scope];
    if (token.refresh_token) { sets.push('encrypted_refresh_token=?'); vals.push(await encryptToken(token.refresh_token, key, id, 'refresh')); }
    await env.DB.prepare(`UPDATE connected_accounts SET ${sets.join(',')} WHERE id=?`).bind(...vals, id).run();
    await startWatch(env, id, budget);
    return redirect('/?connected=updated', clear);
  }
  // Only mail received after connecting is forwarded.
  await env.DB.prepare(`INSERT INTO connected_accounts (id, email, encrypted_access_token, encrypted_refresh_token, token_expiry, scope, status, connected_by, sync_cursor)
    VALUES (?,?,?,?,?,?, 'active', ?, ?)`)
    .bind(id, email, access, await encryptToken(token.refresh_token, key, id, 'refresh'), expiry, token.scope, identity.email, Math.floor(Date.now() / 1000)).run();
  await startWatch(env, id, budget);
  return redirect('/?connected=1', clear);
}

// Best effort: the cron retries a failed watch within a minute.
async function startWatch(env, id, budget) {
  try {
    const row = await env.DB.prepare('SELECT * FROM connected_accounts WHERE id=?').bind(id).first();
    if (row) await ensureWatch(row, env, budget, { force: true });
  } catch (e) {
    console.error('Could not start Gmail watch:', String(e?.message || e));
  }
}
