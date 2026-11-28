import test from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../src/index.js';
import { _resetJwksCache } from '../src/auth.js';
import { decryptToken, encryptToken } from '../src/crypto.js';
import { syncAll, syncAccount } from '../src/sync.js';
import { Budget } from '../src/google.js';
import { FIXED_DESTINATION, GMAIL_READONLY_SCOPE } from '../src/config.js';
import { createAccessSigner, createD1, createGoogle, gmailMessage, makeEnv } from './helpers.mjs';

const BASE = 'https://gc.example.workers.dev';
const signer = await createAccessSigner();

async function setup(envOverrides) {
  _resetJwksCache();
  const db = createD1();
  const env = makeEnv(db, envOverrides);
  const google = createGoogle({ jwk: signer.jwk });
  const jwt = await signer.sign();
  const call = (path, { method = 'GET', headers = {}, token = jwt, csrf = true } = {}) => {
    const h = new Headers(headers);
    if (token) h.set('Cf-Access-Jwt-Assertion', token);
    if (csrf && method !== 'GET') h.set('X-Gmail-Connect', '1');
    return handle(new Request(BASE + path, { method, headers: h }), env, {}, google.fetch);
  };
  return { db, env, google, call, jwt };
}

async function connect(ctx) {
  const start = await ctx.call('/api/oauth/start', { method: 'POST' });
  assert.equal(start.status, 200);
  const { url } = await start.json();
  const state = new URL(url).searchParams.get('state');
  const cookie = start.headers.get('Set-Cookie').split(';')[0];
  const cb = await ctx.call(`/oauth/callback?state=${state}&code=auth-code`, { headers: { Cookie: cookie } });
  return { cb, url, state, cookie };
}

// ---------- Authentication ----------
test('health is public; everything else fails closed without Access', async () => {
  const ctx = await setup();
  assert.equal((await ctx.call('/health', { token: null })).status, 200);
  for (const p of ['/', '/app.js', '/api/status', '/api/accounts', '/oauth/callback?state=x&code=y'])
    assert.equal((await ctx.call(p, { token: null })).status, 401, p);
  const noAccess = await setup({ ACCESS_AUD: '' });
  assert.equal((await noAccess.call('/api/status')).status, 401, 'no ACCESS_AUD => deny');
});

test('rejects wrong audience, wrong issuer, expired, forged signature and disallowed email', async () => {
  const ctx = await setup();
  const other = await createAccessSigner();
  const bad = [
    await signer.sign({ aud: ['other-aud'] }),
    await signer.sign({ iss: 'https://evil.cloudflareaccess.com' }),
    await signer.sign({ exp: Math.floor(Date.now() / 1000) - 10 }),
    await other.sign({}, { kid: 'k1' }),
    await signer.sign({ email: 'intruder@example.com' }),
    'not.a.jwt',
  ];
  for (const token of bad) assert.equal((await ctx.call('/api/status', { token })).status, 401);
  assert.equal((await ctx.call('/api/status')).status, 200);
});

test('serves portal with security headers', async () => {
  const ctx = await setup();
  const r = await ctx.call('/');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('Content-Type'), /text\/html/);
  assert.match(r.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
  assert.equal(r.headers.get('Referrer-Policy'), 'no-referrer');
  assert.match(await r.text(), /Connect Gmail/);
});

test('CSRF: state-changing requests need same origin and custom header', async () => {
  const ctx = await setup();
  assert.equal((await ctx.call('/api/oauth/start', { method: 'POST', csrf: false })).status, 403);
  assert.equal((await ctx.call('/api/oauth/start', { method: 'POST', headers: { Origin: 'https://evil.example' } })).status, 403);
});

// ---------- OAuth ----------
test('oauth start requests only gmail.readonly with PKCE and a bound one-time state', async () => {
  const ctx = await setup();
  const r = await ctx.call('/api/oauth/start', { method: 'POST' });
  const { url } = await r.json();
  const u = new URL(url);
  assert.equal(u.searchParams.get('scope'), GMAIL_READONLY_SCOPE);
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(u.searchParams.get('code_challenge').length >= 43);
  assert.equal(u.searchParams.get('redirect_uri'), BASE + '/oauth/callback');
  const cookie = r.headers.get('Set-Cookie');
  assert.match(cookie, /^__Host-gc_oauth_state=.+; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=600$/);
  const row = ctx.db._raw.prepare('SELECT * FROM oauth_states').get();
  assert.notEqual(row.state_hash, u.searchParams.get('state'), 'state stored hashed');
  assert.match(row.code_verifier, /^v1\./, 'verifier stored encrypted');
  assert.equal(row.subject, 'user-sub-1');
});

test('oauth start refuses when Google credentials are missing', async () => {
  const ctx = await setup({ GOOGLE_CLIENT_SECRET: '' });
  const r = await ctx.call('/api/oauth/start', { method: 'POST' });
  assert.equal(r.status, 503);
  assert.match((await r.json()).error, /not configured/);
});

test('callback: valid flow stores encrypted tokens and sends PKCE verifier', async () => {
  const ctx = await setup();
  const { cb } = await connect(ctx);
  assert.equal(cb.status, 302);
  assert.equal(cb.headers.get('Location'), '/?connected=1');
  assert.match(cb.headers.get('Set-Cookie'), /Max-Age=0/);
  assert.ok(ctx.google.lastTokenBody.get('code_verifier').length >= 43);
  const row = ctx.db._raw.prepare('SELECT * FROM connected_accounts').get();
  assert.equal(row.email, 'connected.user@gmail.com');
  assert.ok(!row.encrypted_access_token.includes('ya29'), 'access token not plaintext');
  assert.ok(!row.encrypted_refresh_token.includes('REFRESH'), 'refresh token not plaintext');
  assert.equal(await decryptToken(row.encrypted_refresh_token, ctx.env.TOKEN_ENCRYPTION_KEY, row.id, 'refresh'), '1//REFRESH');
  assert.equal(row.scope, GMAIL_READONLY_SCOPE);
  assert.equal(ctx.db._raw.prepare('SELECT COUNT(*) n FROM oauth_states').get().n, 0, 'state consumed');
});

test('callback: rejects missing/mismatched cookie, replay, other user and expiry', async () => {
  const ctx = await setup();
  const start = await ctx.call('/api/oauth/start', { method: 'POST' });
  const state = new URL((await start.json()).url).searchParams.get('state');
  const cookie = start.headers.get('Set-Cookie').split(';')[0];
  const loc = r => r.headers.get('Location');

  assert.equal(loc(await ctx.call(`/oauth/callback?state=${state}&code=c`)), '/?error=state', 'no cookie');
  assert.equal(loc(await ctx.call(`/oauth/callback?state=${state}&code=c`, { headers: { Cookie: '__Host-gc_oauth_state=other' } })), '/?error=state', 'cookie mismatch');
  const otherUser = await signer.sign({ sub: 'someone-else' });
  assert.equal(loc(await ctx.call(`/oauth/callback?state=${state}&code=c`, { headers: { Cookie: cookie }, token: otherUser })), '/?error=state', 'other user (state consumed)');
  assert.equal(loc(await ctx.call(`/oauth/callback?state=${state}&code=c`, { headers: { Cookie: cookie } })), '/?error=state', 'replay rejected');

  const s2 = await ctx.call('/api/oauth/start', { method: 'POST' });
  const st2 = new URL((await s2.json()).url).searchParams.get('state');
  ctx.db._raw.prepare('UPDATE oauth_states SET expires_at=1').run();
  assert.equal(loc(await ctx.call(`/oauth/callback?state=${st2}&code=c`, { headers: { Cookie: s2.headers.get('Set-Cookie').split(';')[0] } })), '/?error=expired');
  assert.equal(ctx.db._raw.prepare('SELECT COUNT(*) n FROM connected_accounts').get().n, 0);
});

test('callback: refuses and revokes when broader Gmail scopes are granted', async () => {
  for (const extra of ['https://www.googleapis.com/auth/gmail.modify', 'https://mail.google.com/', 'https://www.googleapis.com/auth/gmail.send']) {
    const ctx = await setup();
    ctx.google.tokenResponse.scope = GMAIL_READONLY_SCOPE + ' ' + extra;
    const { cb } = await connect(ctx);
    assert.equal(cb.headers.get('Location'), '/?error=scope', extra);
    assert.deepEqual(ctx.google.revoked, ['1//REFRESH']);
    assert.equal(ctx.db._raw.prepare('SELECT COUNT(*) n FROM connected_accounts').get().n, 0);
  }
  const ctx = await setup();
  ctx.google.tokenResponse.scope = 'https://www.googleapis.com/auth/userinfo.email';
  assert.equal((await connect(ctx)).cb.headers.get('Location'), '/?error=scope', 'missing readonly scope');
});

test('callback: denied consent and reconnect update', async () => {
  const ctx = await setup();
  const start = await ctx.call('/api/oauth/start', { method: 'POST' });
  const state = new URL((await start.json()).url).searchParams.get('state');
  const r = await ctx.call(`/oauth/callback?state=${state}&error=access_denied`, { headers: { Cookie: start.headers.get('Set-Cookie').split(';')[0] } });
  assert.equal(r.headers.get('Location'), '/?error=denied');

  await connect(ctx);
  ctx.google.tokenResponse = { ...ctx.google.tokenResponse, refresh_token: undefined };
  const again = await connect(ctx);
  assert.equal(again.cb.headers.get('Location'), '/?connected=updated');
  assert.equal(ctx.db._raw.prepare('SELECT COUNT(*) n FROM connected_accounts').get().n, 1);
});

// ---------- Crypto ----------
test('token encryption: round trip, AAD binding, wrong key, bad key', async () => {
  const key = makeEnv(null).TOKEN_ENCRYPTION_KEY;
  const ct = await encryptToken('secret-token', key, 'acct-1', 'refresh');
  assert.equal(await decryptToken(ct, key, 'acct-1', 'refresh'), 'secret-token');
  await assert.rejects(decryptToken(ct, key, 'acct-2', 'refresh'), 'other account');
  await assert.rejects(decryptToken(ct, key, 'acct-1', 'access'), 'other field');
  await assert.rejects(decryptToken(ct, makeEnv(null).TOKEN_ENCRYPTION_KEY, 'acct-1', 'refresh'), 'other key');
  const tampered = ct.slice(0, -2) + (ct.endsWith('A') ? 'B' : 'A') + ct.slice(-1);
  await assert.rejects(decryptToken(tampered, key, 'acct-1', 'refresh'), 'tampered');
  await assert.rejects(encryptToken('x', 'c2hvcnQ', 'a', 'b'), /32 bytes/);
  assert.notEqual(await encryptToken('same', key, 'a', 'b'), await encryptToken('same', key, 'a', 'b'), 'random IV');
});

// ---------- Destination lock ----------
test('destination is fixed: no API to change it and a mismatched var disables delivery', async () => {
  const ctx = await setup({ DESTINATION_EMAIL: 'attacker@example.com' });
  await connect(ctx);
  const status = await (await ctx.call('/api/status')).json();
  assert.equal(status.deliveryConfigured, false);
  const id = ctx.db._raw.prepare('SELECT id FROM connected_accounts').get().id;
  ctx.google.messages.set('m1', gmailMessage('m1', Math.floor(Date.now() / 1000) + 5));
  assert.equal((await ctx.call(`/api/accounts/${id}/sync`, { method: 'POST' })).status, 503);
  await syncAll(ctx.env, ctx.google.fetch);
  assert.equal(ctx.env._sent.length, 0);
  for (const [method, path] of [['POST', '/api/destination'], ['PUT', '/api/status'], ['PATCH', `/api/accounts/${id}`], ['POST', '/api/settings']])
    assert.equal((await ctx.call(path, { method })).status, 404, method + ' ' + path);
});

// ---------- Sync ----------
test('sync forwards new mail oldest-first to the fixed destination and dedupes', async () => {
  const ctx = await setup();
  await connect(ctx);
  const t = Math.floor(Date.now() / 1000);
  ctx.google.messages.set('old', gmailMessage('old', t - 3600)); // before connection: not forwarded
  ctx.google.messages.set('a', gmailMessage('a', t + 1));
  ctx.google.messages.set('b', gmailMessage('b', t + 2));
  const id = ctx.db._raw.prepare('SELECT id FROM connected_accounts').get().id;
  const r = await (await ctx.call(`/api/accounts/${id}/sync`, { method: 'POST' })).json();
  assert.equal(r.forwarded, 2);
  assert.deepEqual(ctx.env._sent.map(m => m.subject), ['[Gmail: connected.user@gmail.com] Hello a', '[Gmail: connected.user@gmail.com] Hello b']);
  for (const m of ctx.env._sent) {
    assert.equal(m.to, FIXED_DESTINATION);
    assert.equal(m.replyTo, 'alice@example.org');
    assert.match(m.text, /Attachments \(open in Gmail\): invoice\.pdf/);
  }
  await ctx.call(`/api/accounts/${id}/sync`, { method: 'POST' });
  assert.equal(ctx.env._sent.length, 2, 'no duplicates');
  ctx.google.messages.set('c', gmailMessage('c', t + 3));
  await syncAll(ctx.env, ctx.google.fetch);
  assert.equal(ctx.env._sent.length, 3);
  const acct = ctx.db._raw.prepare('SELECT * FROM connected_accounts').get();
  assert.equal(acct.messages_forwarded, 3);
  assert.equal(acct.sync_lock_until, null);
  // Only read-only Gmail endpoints were called.
  for (const c of ctx.google.calls.filter(c => c.includes('gmail.googleapis.com')))
    assert.match(c, /\/gmail\/v1\/users\/me\/(profile|messages(\/[^/]+)?)$/);
});

test('sync retries failed deliveries in order, then gives up after max attempts', async () => {
  const ctx = await setup();
  await connect(ctx);
  const t = Math.floor(Date.now() / 1000);
  ctx.google.messages.set('a', gmailMessage('a', t + 1));
  ctx.google.messages.set('b', gmailMessage('b', t + 2));
  ctx.env._sendFail = () => true;
  const r1 = await syncAll(ctx.env, ctx.google.fetch);
  assert.equal(ctx.env._sent.length, 0);
  const acct = ctx.db._raw.prepare('SELECT * FROM connected_accounts').get();
  assert.match(acct.last_error, /retried/);
  assert.equal(ctx.db._raw.prepare("SELECT status FROM synced_messages WHERE gmail_message_id='a'").get().status, 'retry');
  ctx.env._sendFail = null;
  await syncAll(ctx.env, ctx.google.fetch);
  assert.deepEqual(ctx.env._sent.map(m => m.subject.split('] ')[1]), ['Hello a', 'Hello b']);

  ctx.google.messages.set('bad', gmailMessage('bad', t + 3));
  ctx.env._sendFail = () => true;
  for (let i = 0; i < 6; i++) await syncAll(ctx.env, ctx.google.fetch);
  const bad = ctx.db._raw.prepare("SELECT * FROM synced_messages WHERE gmail_message_id='bad'").get();
  assert.equal(bad.status, 'failed');
  assert.equal(bad.attempts, 5);
  assert.ok(r1);
});

test('sync marks account for reconnection when the refresh token is revoked', async () => {
  const ctx = await setup();
  await connect(ctx);
  ctx.db._raw.prepare('UPDATE connected_accounts SET token_expiry=0').run();
  ctx.google.refreshResponse = { status: 400, body: { error: 'invalid_grant' } };
  await syncAll(ctx.env, ctx.google.fetch);
  const acct = ctx.db._raw.prepare('SELECT * FROM connected_accounts').get();
  assert.equal(acct.status, 'reauthorize');
  assert.match(acct.last_error, /Reconnect/);
  assert.equal(acct.sync_lock_until, null);
});

test('sync refreshes expired access tokens and re-encrypts them', async () => {
  const ctx = await setup();
  await connect(ctx);
  ctx.db._raw.prepare('UPDATE connected_accounts SET token_expiry=0').run();
  ctx.google.messages.set('a', gmailMessage('a', Math.floor(Date.now() / 1000) + 1));
  await syncAll(ctx.env, ctx.google.fetch);
  const acct = ctx.db._raw.prepare('SELECT * FROM connected_accounts').get();
  assert.equal(await decryptToken(acct.encrypted_access_token, ctx.env.TOKEN_ENCRYPTION_KEY, acct.id, 'access'), 'ya29.NEW');
  assert.equal(ctx.env._sent.length, 1);
});

test('sync lock prevents concurrent runs; deleted Gmail messages are skipped', async () => {
  const ctx = await setup();
  await connect(ctx);
  const row = ctx.db._raw.prepare('SELECT * FROM connected_accounts').get();
  ctx.db._raw.prepare('UPDATE connected_accounts SET sync_lock_until=? WHERE id=?').run(Math.floor(Date.now() / 1000) + 100, row.id);
  const r = await syncAccount({ ...row }, ctx.env, new Budget(40, ctx.google.fetch));
  assert.equal(r.skipped, true);
  ctx.db._raw.prepare('UPDATE connected_accounts SET sync_lock_until=NULL').run();

  const t = Math.floor(Date.now() / 1000);
  ctx.google.messages.set('gone', gmailMessage('gone', t + 1));
  const origFetch = ctx.google.fetch;
  const fetch404 = (url, init) => String(url).includes('/messages/gone?') ? Promise.resolve(new Response('{}', { status: 404 })) : origFetch(url, init);
  await syncAll(ctx.env, fetch404);
  assert.equal(ctx.db._raw.prepare("SELECT status FROM synced_messages WHERE gmail_message_id='gone'").get().status, 'skipped');
});

test('subrequest budget is respected with a large backlog', async () => {
  const ctx = await setup();
  await connect(ctx);
  const t = Math.floor(Date.now() / 1000);
  for (let i = 0; i < 60; i++) ctx.google.messages.set('m' + i, gmailMessage('m' + i, t + 1 + i));
  let calls = 0;
  const counting = (u, i) => { calls++; return ctx.google.fetch(u, i); };
  await syncAll(ctx.env, counting);
  assert.ok(calls <= 40, 'external calls ' + calls);
  assert.equal(ctx.env._sent.length, 10, 'per-run cap');
  assert.equal(ctx.env._sent[0].subject.split('] ')[1], 'Hello m0', 'oldest first');
});

// ---------- Disconnect ----------
test('disconnect revokes the Google token and removes data', async () => {
  const ctx = await setup();
  await connect(ctx);
  const id = ctx.db._raw.prepare('SELECT id FROM connected_accounts').get().id;
  ctx.google.messages.set('a', gmailMessage('a', Math.floor(Date.now() / 1000) + 1));
  await syncAll(ctx.env, ctx.google.fetch);
  assert.equal((await ctx.call(`/api/accounts/${id}`, { method: 'DELETE', csrf: false })).status, 403, 'csrf');
  const r = await ctx.call(`/api/accounts/${id}`, { method: 'DELETE' });
  assert.equal(r.status, 200);
  assert.deepEqual(ctx.google.revoked, ['1//REFRESH']);
  assert.equal(ctx.db._raw.prepare('SELECT COUNT(*) n FROM connected_accounts').get().n, 0);
  assert.equal(ctx.db._raw.prepare('SELECT COUNT(*) n FROM synced_messages').get().n, 0, 'cascade');
  assert.equal((await ctx.call('/api/accounts/../../x', { method: 'DELETE' })).status, 404);
});

test('accounts API never returns token material', async () => {
  const ctx = await setup();
  await connect(ctx);
  const body = await (await ctx.call('/api/accounts')).text();
  assert.ok(!/encrypted|token|ya29|REFRESH/i.test(body), body);
});
