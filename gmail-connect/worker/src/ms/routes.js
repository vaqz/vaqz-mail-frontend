// HTTP API for the Hotmail / Outlook forwarding manager.
//   GET    /api/ms/status                     setup + counts
//   GET    /api/ms/accounts                   connected accounts (never token material)
//   POST   /api/ms/oauth/start                begin Microsoft sign-in ({ accountId } to reconnect)
//   GET    /ms/oauth/callback                 Microsoft sign-in return
//   POST   /api/ms/accounts/:id/forwarding    { enabled } for one account
//   POST   /api/ms/accounts/:id/check         verify one account now
//   DELETE /api/ms/accounts/:id               remove the Outlook rule and disconnect
//   POST   /api/ms/master                     { enabled } for every account, starts a bulk run
//   POST   /api/ms/run                        starts a bulk run for unfinished changes only
//   POST   /api/ms/apply                      { since } process the next batch of a bulk run
// Same protections as Gmail Connect: Cloudflare Access identity required, same-origin + custom
// header for every state change.
import { verifyAccess } from '../auth.js';
import { decryptToken, encryptToken, randomToken, sha256b64url, timingSafeEqual } from '../crypto.js';
import { countedDb, MsBudget, MsBudgetExceeded } from './budget.js';
import { HOTMAIL_FORWARD_TO, MS_STATE_COOKIE, MS_STATE_TTL_SECONDS, OP_BUDGET, RULE_PREFIX, CHECK_INTERVAL_MS } from './config.js';
import { NEEDS_APPLY, runApply, runChecks } from './forwarding.js';
import {
  MsAppConfigError, buildMsAuthUrl, checkMsScopes, encryptMsTokens, exchangeMsCode, graphMe, hotmailDestinationLocked, msClient, msConfigured,
} from './graph.js';

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'Strict-Transport-Security': 'max-age=31536000',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};
const respond = (body, status = 200, headers = {}) => new Response(body, { status, headers: { ...SECURITY_HEADERS, 'Cache-Control': 'no-store', ...headers } });
const json = (data, status = 200, headers = {}) => respond(JSON.stringify(data), status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
const redirect = (location, headers = {}) => respond(null, 302, { Location: location, ...headers });
const stateCookie = (value, maxAge) => `${MS_STATE_COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
function getCookie(req, name) {
  for (const part of (req.headers.get('Cookie') || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

export const isMsPath = p => p === '/ms/oauth/callback' || p.startsWith('/api/ms/');

const ACCOUNT_FIELDS = 'id, email, display_name, status, forwarding_desired, forwarding_state, last_error, last_note, last_checked_at, connected_at';
function publicAccount(r) {
  const want = Number(r.forwarding_desired) === 1;
  return {
    id: r.id, email: r.email, displayName: r.display_name, status: r.status,
    forwarding: want, state: r.forwarding_state,
    updating: r.status === 'active' && r.forwarding_state !== (want ? 'on' : 'off') && !['error', 'blocked'].includes(r.forwarding_state),
    error: r.last_error, note: r.last_note,
    lastChecked: r.last_checked_at ? new Date(Number(r.last_checked_at)).toISOString() : null,
    connectedAt: r.connected_at,
  };
}

async function readBody(req) {
  try { const b = await req.json(); return b && typeof b === 'object' ? b : {}; } catch { return {}; }
}

export async function handleMs(req, env, ctx, fetchImpl = fetch) {
  const url = new URL(req.url);
  const path = url.pathname;
  const canonical = env.PUBLIC_BASE_URL ? new URL(env.PUBLIC_BASE_URL).host : url.host;
  if (url.host !== canonical && req.method === 'GET') return redirect(`https://${canonical}${path}${url.search}`);

  const identity = await verifyAccess(req, env, fetchImpl);
  if (!identity) return json({ error: 'Authentication required.' }, 401);

  const budget = new MsBudget(OP_BUDGET, fetchImpl);
  const db = countedDb(env.DB, budget);
  try {
    if (path === '/ms/oauth/callback' && req.method === 'GET') return await msCallback(req, env, url, identity, budget, db);
    if (req.method !== 'GET') {
      const origin = req.headers.get('Origin');
      if ((origin && origin !== url.origin) || req.headers.get('X-Gmail-Connect') !== '1') return json({ error: 'Request blocked.' }, 403);
    }
    return await route(req, env, path, identity, budget, db);
  } catch (e) {
    if (e instanceof MsBudgetExceeded) return json({ error: 'This request needed too many steps. Please try again.' }, 503);
    throw e;
  }
}

async function route(req, env, path, identity, budget, db) {
  if (path === '/api/ms/status' && req.method === 'GET') {
    const [settings, counts] = await db.batch([
      db.prepare('SELECT key, value FROM ms_settings'),
      db.prepare(`SELECT COUNT(*) AS total,
          COALESCE(SUM(status='reauthorize'),0) AS reconnect,
          COALESCE(SUM(status='active' AND forwarding_desired=1 AND forwarding_state='on'),0) AS forwarding,
          COALESCE(SUM(status='active' AND forwarding_desired=0 AND forwarding_state='off'),0) AS off,
          COALESCE(SUM(status='active' AND ${NEEDS_APPLY} AND forwarding_state NOT IN ('error','blocked')),0) AS updating,
          COALESCE(SUM(status='active' AND ${NEEDS_APPLY} AND forwarding_state IN ('error','blocked')),0) AS attention
        FROM ms_accounts`),
    ]);
    const s = Object.fromEntries((settings.results || []).map(r => [r.key, r.value]));
    const c = counts.results?.[0] || {};
    return json({
      user: identity.email,
      configured: msConfigured(env),
      destination: HOTMAIL_FORWARD_TO,
      destinationLocked: hotmailDestinationLocked(env),
      master: s.master_forwarding === 'off' ? 'off' : 'on',
      appError: s.app_error || null,
      checkIntervalHours: CHECK_INTERVAL_MS / 3600_000,
      counts: Object.fromEntries(['total', 'forwarding', 'off', 'updating', 'attention', 'reconnect'].map(k => [k, Number(c[k] || 0)])),
    });
  }

  if (path === '/api/ms/accounts' && req.method === 'GET') {
    const rows = (await db.prepare(`SELECT ${ACCOUNT_FIELDS} FROM ms_accounts ORDER BY email`).all()).results || [];
    return json({ accounts: rows.map(publicAccount) });
  }

  if (path === '/api/ms/oauth/start' && req.method === 'POST') {
    if (!msConfigured(env)) return json({ error: 'Microsoft sign-in is not configured yet. Add the Microsoft app ID and secret to the Worker.' }, 503);
    const body = await readBody(req);
    let loginHint = null;
    if (typeof body.accountId === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(body.accountId)) {
      loginHint = (await db.prepare('SELECT email FROM ms_accounts WHERE id=?').bind(body.accountId).first())?.email || null;
    }
    const state = randomToken(32);
    const verifier = randomToken(48);
    const now = Math.floor(Date.now() / 1000);
    await db.prepare('INSERT INTO ms_oauth_states (state_hash, subject, code_verifier, created_at, expires_at) VALUES (?,?,?,?,?)')
      .bind(await sha256b64url(state), identity.sub, await encryptToken(verifier, env.TOKEN_ENCRYPTION_KEY, 'ms-oauth-state', 'verifier'), now, now + MS_STATE_TTL_SECONDS).run();
    return json({ url: buildMsAuthUrl(env, state, await sha256b64url(verifier), loginHint) }, 200, { 'Set-Cookie': stateCookie(state, MS_STATE_TTL_SECONDS) });
  }

  if (path === '/api/ms/master' && req.method === 'POST') {
    const body = await readBody(req);
    if (typeof body.enabled !== 'boolean') return json({ error: 'enabled must be true or false.' }, 400);
    if (!msConfigured(env)) return json({ error: 'Microsoft sign-in is not configured yet.' }, 503);
    const v = body.enabled ? 1 : 0;
    await db.batch([
      db.prepare("INSERT OR REPLACE INTO ms_settings (key, value, updated_at) VALUES ('master_forwarding', ?, CURRENT_TIMESTAMP)").bind(body.enabled ? 'on' : 'off'),
      db.prepare('UPDATE ms_accounts SET forwarding_desired=?, apply_attempts=0, last_applied_at=NULL, updated_at=CURRENT_TIMESTAMP').bind(v),
    ]);
    const since = Date.now();
    const n = await db.prepare(`SELECT COUNT(*) AS n FROM ms_accounts WHERE status='active' AND ${NEEDS_APPLY}`).first();
    return json({ master: body.enabled ? 'on' : 'off', since, total: Number(n?.n || 0) });
  }

  // Starts a bulk run for changes that are still pending, without changing any setting.
  if (path === '/api/ms/run' && req.method === 'POST') {
    if (!msConfigured(env)) return json({ error: 'Microsoft sign-in is not configured yet.' }, 503);
    const since = Date.now();
    const n = await db.prepare(`SELECT COUNT(*) AS n FROM ms_accounts WHERE status='active' AND ${NEEDS_APPLY}`).first();
    return json({ since, total: Number(n?.n || 0) });
  }

  if (path === '/api/ms/apply' && req.method === 'POST') {
    const body = await readBody(req);
    const since = Number(body.since);
    if (!Number.isFinite(since) || since > Date.now() || since < Date.now() - 2 * 3600_000) return json({ error: 'Invalid or expired bulk run. Start it again.' }, 400);
    if (!msConfigured(env)) return json({ error: 'Microsoft sign-in is not configured yet.' }, 503);
    return json(await runApply(env, budget, db, { since }));
  }

  const m = path.match(/^\/api\/ms\/accounts\/([A-Za-z0-9-]{1,64})(\/forwarding|\/check)?$/);
  if (m) {
    const id = m[1];
    if (m[2] === '/forwarding' && req.method === 'POST') {
      const body = await readBody(req);
      if (typeof body.enabled !== 'boolean') return json({ error: 'enabled must be true or false.' }, 400);
      if (!msConfigured(env)) return json({ error: 'Microsoft sign-in is not configured yet.' }, 503);
      const row = await db.prepare('UPDATE ms_accounts SET forwarding_desired=?, apply_attempts=0, last_applied_at=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=? RETURNING id, status')
        .bind(body.enabled ? 1 : 0, id).first();
      if (!row) return json({ error: 'Account not found.' }, 404);
      let message = null, result = null;
      if (row.status !== 'active') message = 'Saved. It will be applied after you reconnect this account.';
      else {
        result = await runApply(env, budget, db, { since: Date.now() + 1, count: false, onlyId: id });
        if (!result.processed) message = 'Saved. This account is busy with another update, so the change will be applied shortly.';
      }
      const acct = await db.prepare(`SELECT ${ACCOUNT_FIELDS} FROM ms_accounts WHERE id=?`).bind(id).first();
      return json({ account: publicAccount(acct), result, message });
    }
    if (m[2] === '/check' && req.method === 'POST') {
      if (!msConfigured(env)) return json({ error: 'Microsoft sign-in is not configured yet.' }, 503);
      const result = await runChecks(env, budget, db, { onlyId: id, limit: 1 });
      const acct = await db.prepare(`SELECT ${ACCOUNT_FIELDS} FROM ms_accounts WHERE id=?`).bind(id).first();
      if (!acct) return json({ error: 'Account not found.' }, 404);
      return json({ account: publicAccount(acct), result, message: result.processed ? null : (acct.status === 'active' ? 'This account is busy. Try again in a minute.' : 'Reconnect this account first.') });
    }
    if (!m[2] && req.method === 'DELETE') {
      const row = await db.prepare('SELECT * FROM ms_accounts WHERE id=?').bind(id).first();
      if (!row) return json({ error: 'Account not found.' }, 404);
      let warning = null;
      if (row.status === 'active' && msConfigured(env)) {
        try {
          const client = msClient(row, env, budget);
          const rules = ((await client.call('GET', '/me/mailFolders/inbox/messageRules')).data?.value || [])
            .filter(x => x.id === row.rule_id || String(x.displayName || '').startsWith(RULE_PREFIX));
          for (const r of rules) await client.call('DELETE', '/me/mailFolders/inbox/messageRules/' + encodeURIComponent(r.id));
        } catch (e) {
          if (e instanceof MsBudgetExceeded) throw e;
          warning = 'The account was disconnected, but its Outlook forwarding rule could not be removed (' + String(e?.message || e).slice(0, 120) + '). To stop forwarding, delete the "Mail Connect forward" rule in Outlook settings → Mail → Rules.';
        }
      } else {
        warning = 'Microsoft access for this account had already expired, so its Outlook forwarding rule could not be removed. To stop forwarding, delete the "Mail Connect forward" rule in Outlook settings → Mail → Rules.';
      }
      await db.prepare('DELETE FROM ms_accounts WHERE id=?').bind(id).run();
      return json({ ok: true, warning });
    }
  }
  return json({ error: 'Not found' }, 404);
}

async function msCallback(req, env, url, identity, budget, db) {
  const clear = { 'Set-Cookie': stateCookie('', 0) };
  const fail = code => redirect('/?tab=hotmail&ms_error=' + encodeURIComponent(code), clear);

  const state = url.searchParams.get('state');
  const cookieState = getCookie(req, MS_STATE_COOKIE);
  if (!state || !cookieState || !timingSafeEqual(state, cookieState)) return fail('state');

  // One-time use: only the request that deletes the state row may continue.
  const stateHash = await sha256b64url(state);
  const stored = await db.prepare('SELECT subject, code_verifier, expires_at FROM ms_oauth_states WHERE state_hash=?').bind(stateHash).first();
  const del = await db.prepare('DELETE FROM ms_oauth_states WHERE state_hash=?').bind(stateHash).run();
  if (!stored || (del.meta?.changes ?? 0) !== 1) return fail('state');
  if (stored.expires_at < Math.floor(Date.now() / 1000)) return fail('expired');
  if (stored.subject !== identity.sub) return fail('state');

  if (url.searchParams.get('error')) return fail(url.searchParams.get('error') === 'access_denied' ? 'denied' : 'microsoft');
  const code = url.searchParams.get('code');
  if (!code) return fail('microsoft');
  if (!msConfigured(env)) return fail('config');

  let token;
  try {
    const verifier = await decryptToken(stored.code_verifier, env.TOKEN_ENCRYPTION_KEY, 'ms-oauth-state', 'verifier');
    token = await exchangeMsCode(env, budget, code, verifier);
  } catch (e) {
    console.error('Microsoft token exchange failed:', String(e?.message || e));
    return fail(e instanceof MsAppConfigError ? 'app' : 'exchange');
  }
  try { checkMsScopes(token.scope); } catch { return fail('scope'); }
  if (!token.refresh_token) return fail('refresh');

  let me;
  try { me = await graphMe(budget, token.access_token); } catch { return fail('profile'); }
  const email = String(me.mail || me.userPrincipalName || '').toLowerCase();
  if (!me.id || !email) return fail('profile');

  const [existingRes, masterRes] = await db.batch([
    db.prepare('SELECT id FROM ms_accounts WHERE ms_user_id=?').bind(String(me.id)),
    db.prepare("SELECT value FROM ms_settings WHERE key='master_forwarding'"),
  ]);
  const existing = existingRes.results?.[0];
  const id = existing ? existing.id : crypto.randomUUID();
  const tok = await encryptMsTokens(env, id, token);
  const scope = String(token.scope || '');
  const displayName = me.displayName ? String(me.displayName).slice(0, 200) : null;
  const writes = [db.prepare("DELETE FROM ms_settings WHERE key='app_error'")];
  if (existing) {
    writes.push(db.prepare(`UPDATE ms_accounts SET email=?, display_name=?, encrypted_access_token=?, encrypted_refresh_token=?, token_expiry=?, scope=?,
        status='active', last_error=NULL, apply_attempts=0, last_applied_at=NULL, lock_until=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=?`)
      .bind(email, displayName, tok.access, tok.refresh, tok.expiry, scope, id));
  } else {
    const desired = masterRes.results?.[0]?.value === 'off' ? 0 : 1;
    writes.push(db.prepare(`INSERT INTO ms_accounts (id, ms_user_id, email, display_name, encrypted_access_token, encrypted_refresh_token, token_expiry, scope, status, forwarding_desired, forwarding_state, connected_by)
        VALUES (?,?,?,?,?,?,?,?, 'active', ?, 'pending', ?)`)
      .bind(id, String(me.id), email, displayName, tok.access, tok.refresh, tok.expiry, scope, desired, identity.email));
  }
  await db.batch(writes);

  // Set up forwarding right away (best effort: the hourly check finishes it otherwise).
  try { await runApply(env, budget, db, { since: Date.now() + 1, count: false, onlyId: id }); }
  catch (e) { console.error('Initial Hotmail forwarding setup failed:', String(e?.message || e)); }
  return redirect('/?tab=hotmail&ms_connected=' + (existing ? 'updated' : '1'), clear);
}
