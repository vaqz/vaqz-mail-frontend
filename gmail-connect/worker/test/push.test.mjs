// Gmail push notifications (instant delivery). These cover src/push.js, which was running in
// production but had never been committed, plus its wiring in src/index.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../src/index.js';
import { _resetJwksCache } from '../src/auth.js';
import { b64url } from '../src/crypto.js';
import { _resetCertCache, cronTick, pushConfigured, verifyPushToken } from '../src/push.js';
import { createAccessSigner, createD1, createGoogle, gmailMessage, makeEnv } from './helpers.mjs';

const BASE = 'https://gc.example.workers.dev';
const PUSH_URL = BASE + '/gmail/push';
const TOPIC = 'projects/test-project/topics/gmail-connect';
const SA = 'push@test-project.iam.gserviceaccount.com';
const PUSH_ENV = { GMAIL_PUSH_TOPIC: TOPIC, PUSH_SERVICE_ACCOUNT: SA, PUSH_AUDIENCE: PUSH_URL };

const access = await createAccessSigner();

// A stand-in for Google's OIDC signing key used by Pub/Sub push.
async function createGoogleSigner(kid = 'g1') {
  const kp = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const jwk = { ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid, alg: 'RS256' };
  async function sign(claims = {}, { key = kp.privateKey, alg = 'RS256' } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const h = b64url(new TextEncoder().encode(JSON.stringify({ alg, kid, typ: 'JWT' })));
    const p = b64url(new TextEncoder().encode(JSON.stringify({ iss: 'https://accounts.google.com', aud: PUSH_URL, email: SA, email_verified: true, iat: now, exp: now + 3600, sub: '1', ...claims })));
    const s = b64url(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${h}.${p}`)));
    return `${h}.${p}.${s}`;
  }
  return { jwk, sign, privateKey: kp.privateKey };
}
const gsigner = await createGoogleSigner();

async function setup(envOverrides = PUSH_ENV) {
  _resetJwksCache();
  _resetCertCache();
  const db = createD1();
  const env = makeEnv(db, envOverrides);
  const google = createGoogle({ jwk: access.jwk });
  const watch = { calls: [], fail: null, expiration: String(Date.now() + 7 * 24 * 3600 * 1000) };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.href === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [gsigner.jwk] });
    if (u.href === 'https://gmail.googleapis.com/gmail/v1/users/me/watch') {
      watch.calls.push(JSON.parse(init.body));
      if (watch.fail) return Response.json({ error: { message: watch.fail } }, { status: 400 });
      return Response.json({ historyId: '100', expiration: watch.expiration });
    }
    return google.fetch(url, init);
  };
  const jwt = await access.sign();
  const pending = [];
  const ctx = { waitUntil: p => pending.push(p) };
  const call = (path, { method = 'GET', headers = {}, token = jwt, body } = {}) => {
    const h = new Headers(headers);
    if (token) h.set('Cf-Access-Jwt-Assertion', token);
    if (method !== 'GET' && !path.startsWith('/gmail/')) h.set('X-Gmail-Connect', '1');
    return handle(new Request(BASE + path, { method, headers: h, body }), env, ctx, fetchImpl);
  };
  const settle = () => Promise.all(pending.splice(0));
  return { db, env, google, watch, fetchImpl, call, settle };
}

async function connect(t) {
  const start = await t.call('/api/oauth/start', { method: 'POST' });
  const { url } = await start.json();
  const state = new URL(url).searchParams.get('state');
  const cookie = start.headers.get('Set-Cookie').split(';')[0];
  const cb = await t.call(`/oauth/callback?state=${state}&code=auth-code`, { headers: { Cookie: cookie } });
  assert.equal(cb.status, 302);
  return t.db._raw.prepare('SELECT * FROM connected_accounts').get();
}

const pushBody = email => JSON.stringify({ message: { data: b64url(new TextEncoder().encode(JSON.stringify({ emailAddress: email, historyId: 101 }))), messageId: '1' }, subscription: 's' });
const pushReq = async (t, { token, email = 'connected.user@gmail.com', body } = {}) => t.call('/gmail/push', {
  method: 'POST', token: null,
  headers: token === null ? {} : { Authorization: 'Bearer ' + (token ?? await gsigner.sign()), 'Content-Type': 'application/json' },
  body: body ?? pushBody(email),
});

test('push: configured only when topic, service account and base URL are set', () => {
  assert.equal(pushConfigured({ ...PUSH_ENV, PUBLIC_BASE_URL: BASE }), true);
  assert.equal(pushConfigured({ GMAIL_PUSH_TOPIC: TOPIC, PUBLIC_BASE_URL: BASE }), false);
  assert.equal(pushConfigured({ PUSH_SERVICE_ACCOUNT: SA, PUBLIC_BASE_URL: BASE }), false);
});

test('push: Google OIDC token is verified (issuer, audience, service account, expiry, signature)', async () => {
  const t = await setup();
  const req = token => new Request(PUSH_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + token } });
  assert.equal(await verifyPushToken(req(await gsigner.sign()), t.env, t.fetchImpl), true, 'valid token');
  assert.equal(await verifyPushToken(req(await gsigner.sign({ iss: 'accounts.google.com' })), t.env, t.fetchImpl), true, 'short issuer form');
  const other = await createGoogleSigner('g1');
  const bad = {
    'wrong audience': await gsigner.sign({ aud: 'https://evil.example/gmail/push' }),
    'wrong issuer': await gsigner.sign({ iss: 'https://evil.example' }),
    'wrong service account': await gsigner.sign({ email: 'attacker@evil.iam.gserviceaccount.com' }),
    'unverified email': await gsigner.sign({ email_verified: false }),
    'expired': await gsigner.sign({ exp: Math.floor(Date.now() / 1000) - 5 }),
    'forged signature': await other.sign(),
    'garbage': 'not.a.token',
  };
  for (const [name, token] of Object.entries(bad)) assert.equal(await verifyPushToken(req(token), t.env, t.fetchImpl), false, name);
  assert.equal(await verifyPushToken(new Request(PUSH_URL, { method: 'POST' }), t.env, t.fetchImpl), false, 'no header');
});

test('push: endpoint bypasses Access but rejects unsigned requests; other routes still need Access', async () => {
  const t = await setup();
  assert.equal((await pushReq(t, { token: null })).status, 403);
  assert.equal((await pushReq(t, { token: 'a.b.c' })).status, 403);
  assert.equal((await t.call('/api/accounts', { token: null })).status, 401);
  const off = await setup({});
  assert.equal((await pushReq(off)).status, 404, 'disabled when push is not configured');
});

test('push: a notification triggers an immediate sync and forwards new mail', async () => {
  const t = await setup();
  const row = await connect(t);
  const sec = Math.floor(Date.now() / 1000);
  t.google.messages.set('n1', gmailMessage('n1', sec + 1));
  const res = await pushReq(t);
  assert.equal(res.status, 204);
  await t.settle();
  assert.deepEqual(t.env._sent.map(m => m.subject), ['Hello n1']);
  assert.equal(t.db._raw.prepare('SELECT messages_forwarded FROM connected_accounts WHERE id=?').get(row.id).messages_forwarded, 1);
  // A repeated notification does not duplicate mail.
  await pushReq(t); await t.settle();
  assert.equal(t.env._sent.length, 1);
});

test('push: unknown, paused and malformed notifications are acknowledged without syncing', async () => {
  const t = await setup();
  const row = await connect(t);
  t.google.messages.set('n1', gmailMessage('n1', Math.floor(Date.now() / 1000) + 1));
  assert.equal((await pushReq(t, { email: 'someone.else@gmail.com' })).status, 204);
  assert.equal((await pushReq(t, { body: '{"message":{"data":"%%%"}}' })).status, 204);
  assert.equal((await pushReq(t, { body: 'not json' })).status, 204);
  t.db._raw.prepare("UPDATE connected_accounts SET status='reauthorize' WHERE id=?").run(row.id);
  assert.equal((await pushReq(t)).status, 204);
  await t.settle();
  assert.equal(t.env._sent.length, 0);
});

test('push: connecting an account starts a Gmail watch on the INBOX', async () => {
  const t = await setup();
  const row = await connect(t);
  assert.equal(t.watch.calls.length, 1);
  assert.deepEqual(t.watch.calls[0], { topicName: TOPIC, labelIds: ['INBOX'], labelFilterBehavior: 'INCLUDE' });
  assert.equal(row.watch_expiration, Number(t.watch.expiration));
  assert.equal(row.watch_error, null);
  const accounts = (await (await t.call('/api/accounts')).json()).accounts;
  assert.equal(accounts[0].instant, true);
  assert.equal('watch_expiration' in accounts[0], false, 'raw watch data not exposed');
  assert.equal((await (await t.call('/api/status')).json()).instantConfigured, true);
});

test('push: no watch is started when push is not configured', async () => {
  const t = await setup({});
  await connect(t);
  assert.equal(t.watch.calls.length, 0);
  assert.equal((await (await t.call('/api/status')).json()).instantConfigured, false);
});

test('cron: renews missing or expiring watches and records watch errors', async () => {
  const t = await setup();
  const row = await connect(t);
  t.watch.calls.length = 0;
  // Fresh watch: nothing to renew.
  await cronTick(t.env, t.fetchImpl);
  assert.equal(t.watch.calls.length, 0);
  // Expiring within 2 days: renewed.
  t.db._raw.prepare('UPDATE connected_accounts SET watch_expiration=? WHERE id=?').run(Date.now() + 3600_000, row.id);
  await cronTick(t.env, t.fetchImpl);
  assert.equal(t.watch.calls.length, 1);
  assert.equal(t.db._raw.prepare('SELECT watch_expiration FROM connected_accounts').get().watch_expiration, Number(t.watch.expiration));
  // Failure is recorded and shown, account stays active.
  t.db._raw.prepare('UPDATE connected_accounts SET watch_expiration=NULL').run();
  t.watch.fail = 'Topic not found';
  await cronTick(t.env, t.fetchImpl);
  const after = t.db._raw.prepare('SELECT status, watch_error FROM connected_accounts').get();
  assert.equal(after.status, 'active');
  assert.match(after.watch_error, /Topic not found/);
});

test('cron: revoked Google access during watch renewal marks the account for reconnection', async () => {
  const t = await setup();
  await connect(t);
  t.db._raw.prepare('UPDATE connected_accounts SET watch_expiration=NULL, token_expiry=0').run();
  t.google.refreshResponse = { status: 400, body: { error: 'invalid_grant' } };
  await cronTick(t.env, t.fetchImpl);
  assert.equal(t.db._raw.prepare('SELECT status FROM connected_accounts').get().status, 'reauthorize');
});

test('cron: still polls as a safety net, skipping accounts that push synced in the last 5 minutes', async () => {
  const t = await setup();
  const row = await connect(t);
  const sec = Math.floor(Date.now() / 1000);
  t.google.messages.set('p1', gmailMessage('p1', sec + 1));
  t.db._raw.prepare("UPDATE connected_accounts SET last_sync_at=datetime('now') WHERE id=?").run(row.id);
  await cronTick(t.env, t.fetchImpl);
  assert.equal(t.env._sent.length, 0, 'recently synced by push: skipped');
  t.db._raw.prepare("UPDATE connected_accounts SET last_sync_at=datetime('now','-10 minutes') WHERE id=?").run(row.id);
  await cronTick(t.env, t.fetchImpl);
  assert.equal(t.env._sent.length, 1, 'stale: polled');
  // Without an active watch, every run polls.
  t.google.messages.set('p2', gmailMessage('p2', sec + 2));
  t.db._raw.prepare("UPDATE connected_accounts SET watch_expiration=0, last_sync_at=datetime('now') WHERE id=?").run(row.id);
  t.watch.fail = 'down';
  await cronTick(t.env, t.fetchImpl);
  assert.equal(t.env._sent.length, 2);
});
