// Instant delivery via Gmail push notifications.
//
// Gmail (users.watch) publishes to a Google Cloud Pub/Sub topic whenever an account's INBOX
// changes. A Pub/Sub push subscription POSTs that to /gmail/push with a Google-signed OIDC
// token, and we immediately run the normal sync for that account. The every-minute cron stays
// as a safety net and renews watches before they expire (Gmail watches last 7 days).
import { SUBREQUEST_BUDGET } from './config.js';
import { fromB64url } from './crypto.js';
import { Budget, ReauthRequired, getAccessToken } from './google.js';
import { syncAccount, syncAll } from './sync.js';

const GOOGLE_CERTS = 'https://www.googleapis.com/oauth2/v3/certs';
const WATCH_RENEW_BEFORE_MS = 2 * 24 * 3600 * 1000;

export const pushConfigured = env => Boolean(env.GMAIL_PUSH_TOPIC && env.PUSH_SERVICE_ACCOUNT && env.PUBLIC_BASE_URL);
// PUSH_AUDIENCE pins the Pub/Sub endpoint (and token audience) independently of the portal URL.
export const pushEndpoint = env => env.PUSH_AUDIENCE || `${String(env.PUBLIC_BASE_URL).replace(/\/+$/, '')}/gmail/push`;

let certCache = { keys: null, fetchedAt: 0 };
export function _resetCertCache() { certCache = { keys: null, fetchedAt: 0 }; }

async function googleKeys(fetchImpl, force) {
  if (!force && certCache.keys && Date.now() - certCache.fetchedAt < 3600_000) return certCache.keys;
  const res = await fetchImpl(GOOGLE_CERTS);
  if (!res.ok) throw new Error('Unable to fetch Google signing keys');
  certCache = { keys: (await res.json()).keys || [], fetchedAt: Date.now() };
  return certCache.keys;
}

// Verifies the OIDC token Pub/Sub attaches to push requests: signed by Google, issued for our
// endpoint, on behalf of the configured service account.
export async function verifyPushToken(request, env, fetchImpl = fetch) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const [h, p, s] = token.split('.');
  if (!h || !p || !s) return false;
  try {
    const header = JSON.parse(new TextDecoder().decode(fromB64url(h)));
    const claims = JSON.parse(new TextDecoder().decode(fromB64url(p)));
    if (header.alg !== 'RS256') return false;
    if (!['accounts.google.com', 'https://accounts.google.com'].includes(claims.iss)) return false;
    if (claims.aud !== pushEndpoint(env)) return false;
    if (String(claims.email || '').toLowerCase() !== String(env.PUSH_SERVICE_ACCOUNT).toLowerCase() || claims.email_verified !== true) return false;
    const now = Math.floor(Date.now() / 1000);
    if (typeof claims.exp !== 'number' || claims.exp < now) return false;
    let keys = await googleKeys(fetchImpl, false);
    let jwk = keys.find(k => k.kid === header.kid);
    if (!jwk) { keys = await googleKeys(fetchImpl, true); jwk = keys.find(k => k.kid === header.kid); }
    if (!jwk) return false;
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, fromB64url(s), new TextEncoder().encode(`${h}.${p}`));
  } catch {
    return false;
  }
}

// Starts or renews the Gmail watch for one account when it is missing or about to expire.
export async function ensureWatch(row, env, budget, { force = false } = {}) {
  if (!pushConfigured(env) || row.status !== 'active') return { skipped: true };
  if (!force && Number(row.watch_expiration) > Date.now() + WATCH_RENEW_BEFORE_MS) return { skipped: true };
  try {
    const access = await getAccessToken(row, env, budget);
    const res = await budget.fetch('https://gmail.googleapis.com/gmail/v1/users/me/watch', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + access, 'Content-Type': 'application/json' },
      body: JSON.stringify({ topicName: env.GMAIL_PUSH_TOPIC, labelIds: ['INBOX'], labelFilterBehavior: 'INCLUDE' }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.expiration) throw new Error('Gmail watch failed (' + res.status + (data.error?.message ? ': ' + data.error.message : '') + ')');
    await env.DB.prepare('UPDATE connected_accounts SET watch_expiration=?, watch_error=NULL WHERE id=?').bind(Number(data.expiration), row.id).run();
    row.watch_expiration = Number(data.expiration);
    return { ok: true };
  } catch (e) {
    if (e instanceof ReauthRequired) throw e;
    const msg = String(e?.message || e).slice(0, 300);
    await env.DB.prepare('UPDATE connected_accounts SET watch_error=? WHERE id=?').bind(msg, row.id).run();
    console.error('Gmail watch error for account', row.id, msg);
    return { error: msg };
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Runs a sync triggered by a push. If a sync for the account is already running, waits and
// retries briefly so the new message is not left for the cron.
export async function syncFromPush(row, env, fetchImpl, { retryDelayMs = 4000 } = {}) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const fresh = await env.DB.prepare('SELECT * FROM connected_accounts WHERE id=?').bind(row.id).first();
    if (!fresh) return { skipped: true };
    const result = await syncAccount(fresh, env, new Budget(SUBREQUEST_BUDGET, fetchImpl));
    if (!(result.skipped && /already running/.test(result.reason || ''))) return result;
    await sleep(retryDelayMs);
  }
  return { skipped: true, reason: 'busy' };
}

// POST /gmail/push. Always acknowledges valid notifications (Pub/Sub retries otherwise).
export async function handlePush(request, env, ctx, fetchImpl = fetch, opts = {}) {
  if (!pushConfigured(env)) return new Response(null, { status: 404 });
  if (!(await verifyPushToken(request, env, fetchImpl))) return new Response(null, { status: 403 });
  let note;
  try {
    const body = await request.json();
    note = JSON.parse(new TextDecoder().decode(fromB64url(body.message.data)));
  } catch {
    return new Response(null, { status: 204 }); // malformed: acknowledge so it is not redelivered
  }
  const email = String(note.emailAddress || '').toLowerCase();
  const row = email && await env.DB.prepare("SELECT * FROM connected_accounts WHERE email=? AND status='active'").bind(email).first();
  if (!row) return new Response(null, { status: 204 });
  const work = syncFromPush(row, env, fetchImpl, opts).catch(e => console.error('Push sync failed for account', row.id, String(e?.message || e)));
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(work); else await work;
  return new Response(null, { status: 204 });
}

// Every-minute cron: renew expiring watches, then poll as a safety net. With push active,
// accounts synced in the last 5 minutes are skipped (push already keeps them current).
export async function cronTick(env, fetchImpl = fetch) {
  const budget = new Budget(SUBREQUEST_BUDGET, fetchImpl);
  const push = pushConfigured(env);
  if (push) {
    const due = (await env.DB.prepare("SELECT * FROM connected_accounts WHERE status='active' AND (watch_expiration IS NULL OR watch_expiration < ?) ORDER BY COALESCE(watch_expiration,0) ASC LIMIT 5")
      .bind(Date.now() + WATCH_RENEW_BEFORE_MS).all()).results || [];
    for (const row of due) {
      if (budget.remaining < 10) break;
      try { await ensureWatch(row, env, budget); }
      catch (e) { if (e instanceof ReauthRequired) await env.DB.prepare("UPDATE connected_accounts SET status='reauthorize', last_error=? WHERE id=?").bind('Google access was revoked or expired. Reconnect this account.', row.id).run(); }
    }
  }
  const now = Date.now();
  const recentlySynced = row => {
    if (!push || !(Number(row.watch_expiration) > now) || !row.last_sync_at) return false;
    const t = Date.parse(String(row.last_sync_at).replace(' ', 'T') + 'Z');
    return now - t < 5 * 60 * 1000;
  };
  return syncAll(env, fetchImpl, { budget, skip: recentlySynced });
}
