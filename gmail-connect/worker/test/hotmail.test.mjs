// Hotmail / Outlook forwarding manager. Microsoft sign-in and Graph are replaced by an
// in-memory fake that behaves like the real services (PKCE, refresh-token rotation, inbox rules).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import main, { route } from '../src/main.js';
import { _resetJwksCache } from '../src/auth.js';
import { decryptToken, sha256b64url } from '../src/crypto.js';
import { FIXED_DESTINATION } from '../src/config.js';
import { HOTMAIL_CRON, HOTMAIL_FORWARD_TO, RULE_NAME } from '../src/ms/config.js';
import { msCronTick } from '../src/ms/forwarding.js';
import { createAccessSigner, createD1, makeEnv } from './helpers.mjs';

const BASE = 'https://gc.example.workers.dev';
const MS_ID = '11112222-aaaa-bbbb-cccc-333344445555';
const MS_SECRET = 'test-ms-secret';
const TOKEN_URL = 'https://login.microsoftonline.com/consumers/oauth2/v2.0/token';
const GRAPH_SCOPES = 'https://graph.microsoft.com/MailboxSettings.ReadWrite https://graph.microsoft.com/User.Read';
const access = await createAccessSigner();

// ---------- Fake Microsoft identity platform + Graph ----------
function createMicrosoft() {
  let n = 0;
  const st = {
    users: new Map(), codes: new Map(), accessTokens: new Map(), refreshTokens: new Map(),
    calls: [], tokenBodies: [], graphBodies: [],
    scope: GRAPH_SCOPES, noRefreshToken: false, refreshError: null,
    graphFail: null,            // (method, path, user) => Response | null
    blockEnable: new Set(),     // users whose Outlook refuses to switch rules on
  };
  const reply = (body, status = 200, headers = {}) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
  st.addUser = mail => { const id = 'msuser-' + (++n); st.users.set(id, { id, mail, displayName: 'User ' + n, rules: new Map() }); return id; };
  st.issue = uid => {
    const a = `EwA.${uid}.${++n}`, r = `M.R3.${uid}.${++n}`;
    st.accessTokens.set(a, uid); st.refreshTokens.set(r, uid);
    const out = { token_type: 'Bearer', access_token: a, expires_in: 3600, scope: st.scope };
    if (!st.noRefreshToken) out.refresh_token = r;
    return out;
  };
  st.rulesOf = uid => [...st.users.get(uid).rules.values()];
  st.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    if (u.hostname.endsWith('cloudflareaccess.com')) return reply({ keys: [access.jwk] });
    st.calls.push(`${method} ${u.hostname}${u.pathname}`);
    if (u.href === TOKEN_URL) {
      const b = new URLSearchParams(init.body);
      st.tokenBodies.push(b);
      if (b.get('client_id') !== MS_ID || b.get('client_secret') !== MS_SECRET) return reply({ error: 'invalid_client', error_description: 'AADSTS7000215' }, 401);
      if (b.get('grant_type') === 'authorization_code') {
        const c = st.codes.get(b.get('code'));
        st.codes.delete(b.get('code'));
        if (!c || c.challenge !== await sha256b64url(b.get('code_verifier') || '')) return reply({ error: 'invalid_grant' }, 400);
        return reply(st.issue(c.uid));
      }
      if (st.refreshError) return st.refreshError();
      const uid = st.refreshTokens.get(b.get('refresh_token'));
      if (!uid) return reply({ error: 'invalid_grant', error_description: 'AADSTS70000' }, 400);
      return reply(st.issue(uid));
    }
    if (u.hostname === 'graph.microsoft.com') {
      const uid = st.accessTokens.get(String(init.headers?.Authorization || '').slice(7));
      if (!uid) return reply({ error: { code: 'InvalidAuthenticationToken' } }, 401);
      const user = st.users.get(uid);
      const path = u.pathname.replace(/^\/v1\.0/, '');
      const custom = st.graphFail?.(method, path, user);
      if (custom) return custom;
      const body = init.body ? JSON.parse(init.body) : undefined;
      if (body) st.graphBodies.push({ method, path, body });
      if (path === '/me') return reply({ id: user.id, displayName: user.displayName, mail: user.mail, userPrincipalName: user.mail });
      if (path === '/me/mailFolders/inbox/messageRules') {
        if (method === 'GET') return reply({ value: [...user.rules.values()] });
        if (method === 'POST') {
          const rule = { id: 'rule-' + (++n), hasError: false, isReadOnly: false, conditions: {}, ...body };
          if (st.blockEnable.has(uid)) rule.isEnabled = false;
          user.rules.set(rule.id, rule);
          return reply(rule, 201);
        }
      }
      const m = path.match(/^\/me\/mailFolders\/inbox\/messageRules\/(.+)$/);
      if (m) {
        const rule = user.rules.get(decodeURIComponent(m[1]));
        if (!rule) return reply({ error: { code: 'ErrorItemNotFound' } }, 404);
        if (method === 'GET') return reply(rule);
        if (method === 'DELETE') { user.rules.delete(rule.id); return reply(null, 204); }
        if (method === 'PATCH') {
          Object.assign(rule, body);
          if (st.blockEnable.has(uid)) rule.isEnabled = false;
          return reply(rule);
        }
      }
    }
    return reply({ error: 'unexpected ' + method + ' ' + url }, 500);
  };
  return st;
}

// Counts every subrequest a single request makes (Microsoft/Access fetches + D1 queries).
function countingDb(db, counter) {
  const wrap = s => ({ _sql: s._sql, _params: s._params, bind: (...p) => wrap(s.bind(...p)),
    run: () => { counter.n++; return s.run(); }, first: () => { counter.n++; return s.first(); }, all: () => { counter.n++; return s.all(); } });
  return { prepare: sql => wrap(db.prepare(sql)), batch: list => { counter.n++; return db.batch(list); }, _raw: db._raw };
}

async function setup(overrides = {}) {
  _resetJwksCache();
  const raw = createD1();
  const counter = { n: 0, max: 0 };
  const env = makeEnv(countingDb(raw, counter), { MS_CLIENT_ID: MS_ID, MS_CLIENT_SECRET: MS_SECRET, HOTMAIL_DESTINATION: HOTMAIL_FORWARD_TO, ...overrides });
  const ms = createMicrosoft();
  const jwt = await access.sign();
  const call = async (path, { method = 'GET', body, headers = {}, token = jwt, csrf = true } = {}) => {
    const h = new Headers(headers);
    if (token) h.set('Cf-Access-Jwt-Assertion', token);
    if (csrf && method !== 'GET') h.set('X-Gmail-Connect', '1');
    if (body !== undefined) h.set('Content-Type', 'application/json');
    const before = counter.n, calls = ms.calls.length;
    const res = await route(new Request(BASE + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, {}, ms.fetch);
    const ops = counter.n - before + ms.calls.length - calls;
    counter.max = Math.max(counter.max, ops);
    res.ops = ops;
    return res;
  };
  const db = raw._raw;
  const rows = () => db.prepare('SELECT * FROM ms_accounts ORDER BY email').all();
  const row = email => db.prepare('SELECT * FROM ms_accounts WHERE email=?').get(email);
  return { env, ms, call, db, rows, row, counter, jwt };
}

// Runs the whole Microsoft sign-in for one mailbox, as the browser would.
async function connect(t, mail, { uid, accountId } = {}) {
  uid ??= t.ms.addUser(mail);
  const start = await t.call('/api/ms/oauth/start', { method: 'POST', body: accountId ? { accountId } : {} });
  assert.equal(start.status, 200);
  const { url } = await start.json();
  const u = new URL(url);
  const code = 'code-' + Math.random().toString(36).slice(2);
  t.ms.codes.set(code, { uid, challenge: u.searchParams.get('code_challenge') });
  const cookie = start.headers.get('Set-Cookie').split(';')[0];
  const cb = await t.call(`/ms/oauth/callback?state=${u.searchParams.get('state')}&code=${code}`, { headers: { Cookie: cookie } });
  return { cb, uid, url: u, cookie, state: u.searchParams.get('state') };
}

async function connectMany(t, count) {
  for (let i = 0; i < count; i++) {
    const { cb } = await connect(t, `user${String(i).padStart(3, '0')}@hotmail.com`);
    assert.equal(cb.status, 302);
  }
}

// Drives a bulk run exactly like the PWA does. Returns per-call stats.
async function bulk(t, path, body) {
  const start = await (await t.call(path, { method: 'POST', body })).json();
  const calls = [];
  let remaining = start.total;
  for (let i = 0; i < 60 && remaining > 0; i++) {
    const res = await t.call('/api/ms/apply', { method: 'POST', body: { since: start.since } });
    assert.equal(res.status, 200);
    const r = await res.json();
    calls.push({ ...r, ops: res.ops });
    assert.ok(r.remaining <= remaining, 'progress never goes backwards');
    remaining = r.remaining;
    if (r.throttled || (!r.processed && calls.filter(c => !c.processed).length >= 3)) break;
  }
  return { start, calls, remaining };
}

const isForwardingRule = (rule, enabled) => {
  assert.equal(rule.displayName, RULE_NAME);
  assert.equal(rule.isEnabled, enabled);
  assert.deepEqual(rule.actions.forwardTo.map(r => r.emailAddress.address), [HOTMAIL_FORWARD_TO]);
  assert.equal(rule.actions.stopProcessingRules, false);
  for (const k of ['delete', 'permanentDelete', 'moveToFolder', 'redirectTo', 'forwardAsAttachmentTo', 'copyToFolder', 'markAsRead'])
    assert.equal(rule.actions[k], undefined, 'rule must not ' + k + ' (original stays in the inbox)');
};

// ---------- Access, configuration ----------
test('hotmail: API requires Cloudflare Access and blocks cross-site changes', async () => {
  const t = await setup();
  for (const p of ['/api/ms/status', '/api/ms/accounts', '/ms/oauth/callback?state=a&code=b'])
    assert.equal((await t.call(p, { token: null })).status, 401, p);
  assert.equal((await t.call('/api/ms/oauth/start', { method: 'POST', csrf: false })).status, 403);
  assert.equal((await t.call('/api/ms/master', { method: 'POST', body: { enabled: true }, headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await t.call('/api/ms/nope')).status, 404);
});

test('hotmail: stays inactive until the Microsoft app is configured; destination mismatch disables it', async () => {
  const t = await setup({ MS_CLIENT_ID: '', MS_CLIENT_SECRET: '' });
  const s = await (await t.call('/api/ms/status')).json();
  assert.equal(s.configured, false);
  assert.equal(s.destination, HOTMAIL_FORWARD_TO);
  assert.equal((await t.call('/api/ms/oauth/start', { method: 'POST' })).status, 503);
  assert.equal((await t.call('/api/ms/master', { method: 'POST', body: { enabled: false } })).status, 503);
  const wrong = await setup({ HOTMAIL_DESTINATION: 'someone@else.example' });
  const s2 = await (await wrong.call('/api/ms/status')).json();
  assert.equal(s2.configured, false);
  assert.equal(s2.destinationLocked, false);
  assert.equal(s2.destination, HOTMAIL_FORWARD_TO, 'destination is never taken from the variable');
});

test('hotmail: sign-in uses personal accounts, least privilege, PKCE and an account picker', async () => {
  const t = await setup();
  const res = await t.call('/api/ms/oauth/start', { method: 'POST' });
  const u = new URL((await res.json()).url);
  assert.equal(u.origin + u.pathname, 'https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize');
  assert.deepEqual(u.searchParams.get('scope').split(' ').sort(), ['https://graph.microsoft.com/MailboxSettings.ReadWrite', 'https://graph.microsoft.com/User.Read', 'offline_access']);
  assert.equal(u.searchParams.get('redirect_uri'), BASE + '/ms/oauth/callback');
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('prompt'), 'select_account');
  assert.equal(u.searchParams.get('client_id'), MS_ID);
  assert.equal(u.searchParams.has('client_secret'), false);
  assert.match(res.headers.get('Set-Cookie'), /^__Host-ms_oauth_state=[^;]+; Path=\/; Secure; HttpOnly; SameSite=Lax/);
  assert.equal(t.db.prepare('SELECT COUNT(*) n FROM ms_oauth_states').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) n FROM oauth_states').get().n, 0, 'Gmail sign-in state untouched');
});

// ---------- Connecting ----------
test('hotmail: connecting stores encrypted tokens and creates one forwarding rule that keeps the original', async () => {
  const t = await setup();
  const { cb, uid } = await connect(t, 'Alice@Hotmail.com');
  assert.equal(cb.status, 302);
  assert.equal(cb.headers.get('Location'), '/?tab=hotmail&ms_connected=1');
  assert.match(cb.headers.get('Set-Cookie'), /Max-Age=0/);
  const r = t.row('alice@hotmail.com');
  assert.equal(r.status, 'active');
  assert.equal(r.forwarding_desired, 1);
  assert.equal(r.forwarding_state, 'on');
  const rules = t.ms.rulesOf(uid);
  assert.equal(rules.length, 1);
  isForwardingRule(rules[0], true);
  assert.equal(r.rule_id, rules[0].id);
  // Tokens: encrypted at rest, bound to this account, and the PKCE verifier was sent.
  const tokenBody = t.ms.tokenBodies.at(-1);
  assert.ok(tokenBody.get('code_verifier'));
  assert.equal(tokenBody.get('client_secret'), MS_SECRET);
  assert.doesNotMatch(JSON.stringify(t.db.prepare('SELECT * FROM ms_accounts').all()), /EwA\.|M\.R3\./);
  const plain = await decryptToken(r.encrypted_refresh_token, t.env.TOKEN_ENCRYPTION_KEY, 'ms:' + r.id, 'refresh');
  assert.equal(t.ms.refreshTokens.get(plain), uid);
  await assert.rejects(decryptToken(r.encrypted_refresh_token, t.env.TOKEN_ENCRYPTION_KEY, r.id, 'refresh'), 'Gmail AAD cannot open Hotmail tokens');
  assert.ok(cb.ops <= 50, 'callback ops ' + cb.ops);
});

test('hotmail: sign-in is refused for bad state, replay, another user, expiry, denial, wrong scopes or no offline access', async () => {
  const t = await setup();
  const uid = t.ms.addUser('bob@outlook.com');
  const start = async () => {
    const res = await t.call('/api/ms/oauth/start', { method: 'POST' });
    const u = new URL((await res.json()).url);
    const code = 'c' + Math.random();
    t.ms.codes.set(code, { uid, challenge: u.searchParams.get('code_challenge') });
    return { state: u.searchParams.get('state'), cookie: res.headers.get('Set-Cookie').split(';')[0], code };
  };
  const cb = (s, extra = {}) => t.call(`/ms/oauth/callback?state=${s.state}&code=${s.code}${extra.q || ''}`, { headers: extra.cookie === null ? {} : { Cookie: extra.cookie ?? s.cookie }, token: extra.token });
  const err = r => new URL(r.headers.get('Location'), BASE).searchParams.get('ms_error');

  let s = await start();
  assert.equal(err(await cb(s, { cookie: null })), 'state');
  s = await start();
  assert.equal(err(await cb(s, { token: await access.sign({ sub: 'someone-else' }) })), 'state');
  s = await start();
  t.db.prepare('UPDATE ms_oauth_states SET expires_at=1').run();
  assert.equal(err(await cb(s)), 'expired');
  s = await start();
  assert.equal(err(await cb({ ...s, code: '' }, { q: '&error=access_denied' })), 'denied');
  s = await start();
  t.ms.scope = 'https://graph.microsoft.com/User.Read';
  assert.equal(err(await cb(s)), 'scope');
  s = await start();
  t.ms.scope = GRAPH_SCOPES + ' https://graph.microsoft.com/Mail.Read';
  assert.equal(err(await cb(s)), 'scope', 'broader mail access is refused');
  t.ms.scope = GRAPH_SCOPES;
  s = await start();
  t.ms.noRefreshToken = true;
  assert.equal(err(await cb(s)), 'refresh');
  t.ms.noRefreshToken = false;
  assert.equal(t.rows().length, 0, 'nothing stored after refusals');
  // A good sign-in works once, and the same link cannot be replayed.
  s = await start();
  assert.equal((await cb(s)).headers.get('Location'), '/?tab=hotmail&ms_connected=1');
  assert.equal(err(await cb(s)), 'state');
  assert.equal(t.rows().length, 1);
});

test('hotmail: reconnecting the same account updates it in place without a second rule', async () => {
  const t = await setup();
  const { uid } = await connect(t, 'carol@live.com');
  const before = t.row('carol@live.com');
  t.db.prepare("UPDATE ms_accounts SET status='reauthorize', last_error='expired' WHERE id=?").run(before.id);
  const start = await t.call('/api/ms/oauth/start', { method: 'POST', body: { accountId: before.id } });
  assert.equal(new URL((await start.clone().json()).url).searchParams.get('login_hint'), 'carol@live.com', 'reconnect suggests the right account');
  const { cb } = await connect(t, 'carol@live.com', { uid, accountId: before.id });
  assert.equal(cb.headers.get('Location'), '/?tab=hotmail&ms_connected=updated');
  const after = t.row('carol@live.com');
  assert.equal(t.rows().length, 1);
  assert.equal(after.id, before.id);
  assert.equal(after.status, 'active');
  assert.equal(after.last_error, null);
  assert.notEqual(after.encrypted_refresh_token, before.encrypted_refresh_token);
  assert.equal(t.ms.rulesOf(uid).length, 1);
  isForwardingRule(t.ms.rulesOf(uid)[0], true);
});

test('hotmail: an existing managed rule is adopted and duplicates are removed', async () => {
  const t = await setup();
  const { uid } = await connect(t, 'dave@hotmail.com');
  const user = t.ms.users.get(uid);
  const dup = { ...t.ms.rulesOf(uid)[0], id: 'rule-dup' };
  user.rules.set(dup.id, dup);
  // Lose the local record (e.g. disconnected without access), then connect again.
  t.db.prepare('DELETE FROM ms_accounts').run();
  await connect(t, 'dave@hotmail.com', { uid });
  assert.equal(t.ms.rulesOf(uid).length, 1, 'exactly one forwarding rule, so mail is never forwarded twice');
  assert.equal(t.row('dave@hotmail.com').rule_id, t.ms.rulesOf(uid)[0].id);
});

// ---------- Individual switch ----------
test('hotmail: individual switch turns one account off and on; a deleted rule is recreated', async () => {
  const t = await setup();
  const { uid } = await connect(t, 'erin@outlook.com');
  const { uid: other } = await connect(t, 'frank@outlook.com');
  const id = t.row('erin@outlook.com').id;
  let res = await t.call(`/api/ms/accounts/${id}/forwarding`, { method: 'POST', body: { enabled: false } });
  let d = await res.json();
  assert.equal(d.account.forwarding, false);
  assert.equal(d.account.state, 'off');
  assert.equal(t.ms.rulesOf(uid)[0].isEnabled, false);
  assert.equal(t.ms.rulesOf(other)[0].isEnabled, true, 'other accounts untouched');
  t.ms.users.get(uid).rules.clear();
  res = await t.call(`/api/ms/accounts/${id}/forwarding`, { method: 'POST', body: { enabled: true } });
  d = await res.json();
  assert.equal(d.account.state, 'on');
  assert.equal(t.ms.rulesOf(uid).length, 1);
  isForwardingRule(t.ms.rulesOf(uid)[0], true);
  assert.equal((await t.call(`/api/ms/accounts/${id}/forwarding`, { method: 'POST', body: { enabled: 'yes' } })).status, 400);
  assert.equal((await t.call('/api/ms/accounts/missing-id/forwarding', { method: 'POST', body: { enabled: true } })).status, 404);
});

test('hotmail: a switch change on an account that needs reconnecting is saved and applied after reconnect', async () => {
  const t = await setup();
  const { uid } = await connect(t, 'gina@hotmail.com');
  const id = t.row('gina@hotmail.com').id;
  t.db.prepare("UPDATE ms_accounts SET status='reauthorize' WHERE id=?").run(id);
  const calls = t.ms.calls.length;
  const d = await (await t.call(`/api/ms/accounts/${id}/forwarding`, { method: 'POST', body: { enabled: false } })).json();
  assert.match(d.message, /after you reconnect/);
  assert.equal(t.ms.calls.length, calls, 'no Microsoft calls');
  assert.equal(t.ms.rulesOf(uid)[0].isEnabled, true);
  await connect(t, 'gina@hotmail.com', { uid });
  assert.equal(t.ms.rulesOf(uid)[0].isEnabled, false);
  assert.equal(t.row('gina@hotmail.com').forwarding_state, 'off');
});

test('hotmail: Outlook refusing to switch forwarding on is reported as blocked', async () => {
  const t = await setup();
  const uid = t.ms.addUser('hank@outlook.com');
  t.ms.blockEnable.add(uid);
  await connect(t, 'hank@outlook.com', { uid });
  const a = (await (await t.call('/api/ms/accounts')).json()).accounts[0];
  assert.equal(a.state, 'blocked');
  assert.match(a.error, /blocking automatic forwarding/);
  const s = await (await t.call('/api/ms/status')).json();
  assert.equal(s.counts.attention, 1);
});

// ---------- Master switch and batches ----------
test('hotmail: master switch handles 100 accounts in small batches with progress', async () => {
  const t = await setup();
  await connectMany(t, 100);
  assert.equal(t.rows().filter(r => r.forwarding_state === 'on').length, 100);

  const off = await bulk(t, '/api/ms/master', { enabled: false });
  assert.equal(off.start.total, 100);
  assert.equal(off.remaining, 0);
  assert.ok(off.calls.length <= 10, 'calls: ' + off.calls.length);
  for (const c of off.calls) assert.ok(c.ops <= 50, 'ops per request ' + c.ops);
  assert.equal(off.calls.reduce((s, c) => s + c.succeeded, 0), 100);
  for (const [uid] of t.ms.users) assert.equal(t.ms.rulesOf(uid)[0].isEnabled, false);
  let s = await (await t.call('/api/ms/status')).json();
  assert.equal(s.master, 'off');
  assert.deepEqual(s.counts, { total: 100, forwarding: 0, off: 100, updating: 0, attention: 0, reconnect: 0 });

  const on = await bulk(t, '/api/ms/master', { enabled: true });
  assert.equal(on.remaining, 0);
  for (const c of on.calls) assert.ok(c.ops <= 50);
  for (const [uid] of t.ms.users) isForwardingRule(t.ms.rulesOf(uid)[0], true);
  s = await (await t.call('/api/ms/status')).json();
  assert.equal(s.counts.forwarding, 100);
  // Repeating "all on" has nothing left to do.
  assert.equal((await (await t.call('/api/ms/master', { method: 'POST', body: { enabled: true } })).json()).total, 0);
});

test('hotmail: worst case (every token expired, every rule deleted) still stays under the per-request limit', async () => {
  const t = await setup();
  await connectMany(t, 30);
  await bulk(t, '/api/ms/master', { enabled: false });
  for (const [, u] of t.ms.users) u.rules.clear();
  t.db.prepare('UPDATE ms_accounts SET token_expiry=0').run();
  const run = await bulk(t, '/api/ms/master', { enabled: true });
  assert.equal(run.remaining, 0);
  for (const c of run.calls) assert.ok(c.ops <= 50, 'ops per request ' + c.ops);
  assert.equal(t.rows().filter(r => r.forwarding_state === 'on').length, 30);
  for (const [uid] of t.ms.users) assert.equal(t.ms.rulesOf(uid).length, 1);
});

test('hotmail: master setting applies to accounts connected later', async () => {
  const t = await setup();
  await connect(t, 'ivy@hotmail.com');
  await bulk(t, '/api/ms/master', { enabled: false });
  const { uid } = await connect(t, 'jack@hotmail.com');
  assert.equal(t.row('jack@hotmail.com').forwarding_desired, 0);
  assert.equal(t.ms.rulesOf(uid).length, 0, 'no rule created while all forwarding is off');
  assert.equal(t.row('jack@hotmail.com').forwarding_state, 'off');
});

test('hotmail: failing accounts do not stall a bulk run and can be retried later', async () => {
  const t = await setup();
  await connectMany(t, 15);
  const broken = new Set(['user003@hotmail.com', 'user011@hotmail.com']);
  t.ms.graphFail = (method, path, user) => broken.has(user.mail) && method !== 'GET'
    ? new Response(JSON.stringify({ error: { message: 'Internal' } }), { status: 500 }) : null;
  const run = await bulk(t, '/api/ms/master', { enabled: false });
  assert.equal(run.remaining, 0, 'run finishes even though two accounts fail');
  const failures = run.calls.flatMap(c => c.failures);
  assert.deepEqual(failures.map(f => f.email).sort(), [...broken].sort());
  assert.equal(t.row('user003@hotmail.com').forwarding_state, 'error');
  let s = await (await t.call('/api/ms/status')).json();
  assert.equal(s.counts.attention, 2);
  t.ms.graphFail = null;
  const retry = await bulk(t, '/api/ms/run');
  assert.equal(retry.start.total, 2);
  assert.equal(retry.remaining, 0);
  s = await (await t.call('/api/ms/status')).json();
  assert.equal(s.counts.off, 15);
  assert.equal((await t.call('/api/ms/apply', { method: 'POST', body: { since: Date.now() + 60_000 } })).status, 400, 'future run id refused');
});

test('hotmail: Microsoft throttling stops the run politely and the hourly check finishes it', async () => {
  const t = await setup();
  await connectMany(t, 20);
  let patches = 0;
  t.ms.graphFail = (method) => method === 'PATCH' && ++patches > 5
    ? new Response('{}', { status: 429, headers: { 'Retry-After': '30' } }) : null;
  const run = await bulk(t, '/api/ms/master', { enabled: false });
  assert.equal(run.calls.at(-1).throttled, true);
  assert.ok(run.remaining > 0);
  t.ms.graphFail = null;
  for (let i = 0; i < 4; i++) await msCronTick(t.env, t.ms.fetch);
  assert.equal(t.rows().filter(r => r.forwarding_state === 'off').length, 20);
});

// ---------- Tokens ----------
test('hotmail: an expired access token is refreshed and the rotated refresh token is stored encrypted', async () => {
  const t = await setup();
  const { uid } = await connect(t, 'kate@outlook.com');
  const r0 = t.row('kate@outlook.com');
  t.db.prepare('UPDATE ms_accounts SET token_expiry=0').run();
  const res = await t.call(`/api/ms/accounts/${r0.id}/forwarding`, { method: 'POST', body: { enabled: false } });
  assert.equal((await res.json()).account.state, 'off');
  const r1 = t.row('kate@outlook.com');
  assert.ok(r1.token_expiry > Date.now());
  assert.notEqual(r1.encrypted_refresh_token, r0.encrypted_refresh_token);
  const rt = await decryptToken(r1.encrypted_refresh_token, t.env.TOKEN_ENCRYPTION_KEY, 'ms:' + r1.id, 'refresh');
  assert.equal(t.ms.refreshTokens.get(rt), uid);
  assert.equal(t.ms.tokenBodies.at(-1).get('grant_type'), 'refresh_token');
});

test('hotmail: revoked sign-in marks the account for reconnection and keeps it out of bulk runs', async () => {
  const t = await setup();
  await connect(t, 'liam@hotmail.com');
  const { uid } = await connect(t, 'mia@hotmail.com');
  t.db.prepare("UPDATE ms_accounts SET token_expiry=0 WHERE email='liam@hotmail.com'").run();
  t.ms.refreshTokens.clear(); // user removed the app's access / password changed
  const run = await bulk(t, '/api/ms/master', { enabled: false });
  assert.equal(run.remaining, 0);
  const liam = t.row('liam@hotmail.com');
  assert.equal(liam.status, 'reauthorize');
  assert.match(liam.last_error, /Reconnect/);
  assert.equal(t.ms.rulesOf(uid)[0].isEnabled, false, 'other accounts still updated');
  const s = await (await t.call('/api/ms/status')).json();
  assert.equal(s.counts.reconnect, 1);
  const again = await (await t.call('/api/ms/run', { method: 'POST' })).json();
  assert.equal(again.total, 0, 'accounts needing reconnection are not retried');
  // Reconnect: forwarding follows the current setting (off).
  const liamUid = [...t.ms.users.values()].find(u => u.mail === 'liam@hotmail.com').id;
  await connect(t, 'liam@hotmail.com', { uid: liamUid });
  assert.equal(t.row('liam@hotmail.com').status, 'active');
  assert.equal(t.ms.rulesOf(liamUid)[0].isEnabled, false);
});

test('hotmail: Graph rejecting even a fresh token requires reconnection', async () => {
  const t = await setup();
  await connect(t, 'noah@outlook.com');
  t.ms.graphFail = () => new Response('{}', { status: 401 });
  const id = t.row('noah@outlook.com').id;
  const d = await (await t.call(`/api/ms/accounts/${id}/check`, { method: 'POST' })).json();
  assert.equal(d.account.status, 'reauthorize');
});

test('hotmail: an expired app secret is reported once and does not disconnect accounts', async () => {
  const t = await setup();
  await connect(t, 'olga@hotmail.com');
  t.db.prepare('UPDATE ms_accounts SET token_expiry=0').run();
  t.env.MS_CLIENT_SECRET = 'expired-secret';
  const id = t.row('olga@hotmail.com').id;
  await t.call(`/api/ms/accounts/${id}/check`, { method: 'POST' });
  assert.equal(t.row('olga@hotmail.com').status, 'active');
  let s = await (await t.call('/api/ms/status')).json();
  assert.match(s.appError, /client secret may have expired/);
  t.env.MS_CLIENT_SECRET = MS_SECRET;
  await t.call(`/api/ms/accounts/${id}/check`, { method: 'POST' });
  s = await (await t.call('/api/ms/status')).json();
  assert.equal(s.appError, null, 'cleared after a successful refresh');
});

// ---------- Hourly health check ----------
test('hotmail: hourly check repairs rules changed in Outlook and keeps sign-ins alive', async () => {
  const t = await setup();
  const a = await connect(t, 'pat@hotmail.com');
  const b = await connect(t, 'quinn@hotmail.com');
  const c = await connect(t, 'rosa@hotmail.com');
  const d = await connect(t, 'sam@hotmail.com');
  await t.call(`/api/ms/accounts/${t.row('sam@hotmail.com').id}/forwarding`, { method: 'POST', body: { enabled: false } });
  t.ms.rulesOf(a.uid)[0].isEnabled = false;                 // switched off in Outlook
  t.ms.users.get(b.uid).rules.clear();                      // rule deleted in Outlook
  t.ms.rulesOf(c.uid)[0].hasError = true;                   // Outlook flags the rule
  t.ms.rulesOf(d.uid)[0].isEnabled = true;                  // switched back on in Outlook while off here
  t.db.prepare('UPDATE ms_accounts SET last_checked_at=0, token_expiry=0').run();
  const refreshesBefore = t.ms.tokenBodies.filter(x => x.get('grant_type') === 'refresh_token').length;
  const out = await msCronTick(t.env, t.ms.fetch);
  assert.ok(out.ops <= 45, 'cron ops ' + out.ops);
  assert.equal(t.ms.rulesOf(a.uid)[0].isEnabled, true);
  assert.match(t.row('pat@hotmail.com').last_note, /switched forwarding off. It was switched back on/);
  assert.equal(t.ms.rulesOf(b.uid).length, 1);
  assert.match(t.row('quinn@hotmail.com').last_note, /deleted in Outlook/);
  assert.equal(t.row('rosa@hotmail.com').forwarding_state, 'blocked');
  assert.equal(t.ms.rulesOf(d.uid)[0].isEnabled, false);
  assert.equal(t.ms.tokenBodies.filter(x => x.get('grant_type') === 'refresh_token').length - refreshesBefore, 4, 'every checked account refreshed its sign-in');
  // Blocked accounts are not retried automatically; they wait for the user.
  const callsBefore = t.ms.calls.length;
  await msCronTick(t.env, t.ms.fetch);
  assert.equal(t.ms.calls.length, callsBefore, 'nothing due: no Microsoft calls');
});

test('hotmail: hourly check covers 100 accounts over a few runs within limits', async () => {
  const t = await setup();
  await connectMany(t, 100);
  t.db.prepare('UPDATE ms_accounts SET last_checked_at=0').run();
  let runs = 0;
  while (t.db.prepare('SELECT COUNT(*) n FROM ms_accounts WHERE last_checked_at < ?').get(Date.now() - 3600_000).n && runs < 10) {
    const out = await msCronTick(t.env, t.ms.fetch);
    assert.ok(out.ops <= 45, 'ops ' + out.ops);
    runs++;
  }
  assert.ok(runs <= 9, 'runs ' + runs);
});

// ---------- Cron routing, independence, Gmail unchanged ----------
test('hotmail: the Hotmail cron and the Gmail cron run separately', async () => {
  const t = await setup();
  await connect(t, 'tina@hotmail.com');
  t.db.prepare('UPDATE ms_accounts SET last_checked_at=0').run();
  const realFetch = globalThis.fetch;
  globalThis.fetch = t.ms.fetch;
  try {
    const run = async cron => { const p = []; await main.scheduled({ cron }, t.env, { waitUntil: x => p.push(x) }); await Promise.all(p); };
    const before = t.ms.calls.length;
    await run('* * * * *');
    assert.equal(t.ms.calls.length, before, 'Gmail cron makes no Microsoft calls');
    await run(HOTMAIL_CRON);
    assert.ok(t.ms.calls.length > before, 'Hotmail cron checks Microsoft');
    assert.ok(t.row('tina@hotmail.com').last_checked_at > 0);
  } finally { globalThis.fetch = realFetch; }
});

test('hotmail: destinations stay independent; Gmail settings and delivery are untouched', async () => {
  const t = await setup();
  let sent = 0;
  t.env.EMAIL = { send: async () => { sent++; } };
  const { uid } = await connect(t, 'uma@hotmail.com');
  // A rule changed in Outlook to forward elsewhere is put back to the Hotmail destination.
  const rule = t.ms.rulesOf(uid)[0];
  rule.actions = { forwardTo: [{ emailAddress: { address: 'attacker@evil.example' } }], stopProcessingRules: false };
  t.db.prepare('UPDATE ms_accounts SET last_checked_at=0').run();
  await msCronTick(t.env, t.ms.fetch);
  isForwardingRule(t.ms.rulesOf(uid)[0], true);
  assert.equal(sent, 0, 'Hotmail never sends mail through the Gmail binding');
  for (const b of t.ms.graphBodies) assert.doesNotMatch(JSON.stringify(b), /vmhub\.top/);
  const gmailStatus = await (await t.call('/api/status')).json();
  const msStatus = await (await t.call('/api/ms/status')).json();
  assert.equal(gmailStatus.destination, FIXED_DESTINATION);
  assert.equal(FIXED_DESTINATION, 'vaqz@vmhub.top');
  assert.equal(msStatus.destination, 'vaqz@vmdeet.art');
  assert.deepEqual(Object.keys(gmailStatus).sort(), ['deliveryConfigured', 'destination', 'instantConfigured', 'oauthConfigured', 'query', 'scope', 'user']);
  assert.equal(t.db.prepare('SELECT COUNT(*) n FROM connected_accounts').get().n, 0, 'no Gmail rows created');
});

test('hotmail: portal serves the Hotmail tab next to the unchanged Gmail portal', async () => {
  const t = await setup();
  const html = await (await t.call('/')).text();
  assert.match(html, /Connect Gmail/);
  assert.match(html, /id="tab-hotmail"/);
  assert.ok(html.indexOf('/hotmail.js') < html.indexOf('/app.js'), 'hotmail.js reads the URL before app.js tidies it');
  const js = await t.call('/hotmail.js');
  assert.equal(js.status, 200);
  assert.match(js.headers.get('Content-Type'), /javascript/);
  assert.equal((await t.call('/hotmail.js', { token: null })).status, 401);
});

// ---------- Disconnect, data exposure ----------
test('hotmail: disconnect removes the Outlook rule; without access it warns how to stop forwarding', async () => {
  const t = await setup();
  const { uid } = await connect(t, 'vera@hotmail.com');
  await connect(t, 'walt@hotmail.com');
  let d = await (await t.call(`/api/ms/accounts/${t.row('vera@hotmail.com').id}`, { method: 'DELETE' })).json();
  assert.equal(d.warning, null);
  assert.equal(t.ms.rulesOf(uid).length, 0);
  assert.equal(t.row('vera@hotmail.com'), undefined);
  t.db.prepare("UPDATE ms_accounts SET status='reauthorize'").run();
  d = await (await t.call(`/api/ms/accounts/${t.row('walt@hotmail.com').id}`, { method: 'DELETE' })).json();
  assert.match(d.warning, /Outlook settings/);
  assert.equal(t.rows().length, 0);
});

test('hotmail: the accounts API never returns token material', async () => {
  const t = await setup();
  await connect(t, 'xena@hotmail.com');
  const text = await (await t.call('/api/ms/accounts')).text();
  assert.doesNotMatch(text, /encrypted|token|EwA\.|M\.R3\.|v1\./i);
  const a = JSON.parse(text).accounts[0];
  assert.deepEqual(Object.keys(a).sort(), ['connectedAt', 'displayName', 'email', 'error', 'forwarding', 'id', 'lastChecked', 'note', 'state', 'status', 'updating']);
});

// ---------- Migration ----------
test('hotmail: migration 0003 is additive and leaves Gmail data exactly as it was', () => {
  const dir = fileURLToPath(new URL('../migrations/', import.meta.url));
  const files = readdirSync(dir).filter(f => f.endsWith('.sql')).sort();
  const db = new DatabaseSync(':memory:');
  for (const f of files.filter(f => f < '0003')) db.exec(readFileSync(dir + f, 'utf8'));
  db.prepare("INSERT INTO connected_accounts (id, email, encrypted_access_token, encrypted_refresh_token) VALUES ('g1','x@gmail.com','a','r')").run();
  const schema = () => db.prepare("SELECT name, sql FROM sqlite_master WHERE tbl_name NOT LIKE 'ms\\_%' ESCAPE '\\' ORDER BY name").all();
  const before = JSON.stringify([schema(), db.prepare('SELECT * FROM connected_accounts').all()]);
  const sql = readFileSync(dir + '0003_hotmail_forwarding.sql', 'utf8');
  assert.doesNotMatch(sql.replace(/--.*$/gm, ''), /\b(DROP|ALTER|DELETE|UPDATE|INSERT)\b/i);
  db.exec(sql);
  db.exec(sql); // safe to run twice
  assert.equal(JSON.stringify([schema(), db.prepare('SELECT * FROM connected_accounts').all()]), before);
});
