import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { b64url } from '../src/crypto.js';
import { FIXED_DESTINATION } from '../src/config.js';

// Minimal D1 emulation on node:sqlite.
export function createD1() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON;');
  // Apply every migration in order, exactly as `wrangler d1 migrations apply` does.
  const dir = fileURLToPath(new URL('../migrations/', import.meta.url));
  for (const f of readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) db.exec(readFileSync(dir + f, 'utf8'));
  const stmt = (sql, params = []) => ({
    _sql: sql, _params: params,
    bind: (...p) => stmt(sql, p),
    async run() { const r = db.prepare(sql).run(...params); return { success: true, meta: { changes: Number(r.changes) } }; },
    async first() { return db.prepare(sql).get(...params) ?? null; },
    async all() { return { results: db.prepare(sql).all(...params) }; },
  });
  // D1 batch: all statements in one transaction, rolled back together on error.
  async function batch(list) {
    db.exec('BEGIN');
    try {
      const out = list.map(s => ({ results: db.prepare(s._sql).all(...s._params), success: true }));
      db.exec('COMMIT');
      return out;
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  return { prepare: sql => stmt(sql), batch, _raw: db };
}

export const TEAM = 'testteam';
export const AUD = 'test-aud-123';
export const USER = 'owner@example.com';

export async function createAccessSigner() {
  const kp = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const jwk = { ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: 'k1' };
  async function sign(claims = {}, { kid = 'k1', key = kp.privateKey } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const h = b64url(new TextEncoder().encode(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' })));
    const p = b64url(new TextEncoder().encode(JSON.stringify({ aud: [AUD], iss: `https://${TEAM}.cloudflareaccess.com`, email: USER, sub: 'user-sub-1', iat: now, exp: now + 3600, ...claims })));
    const s = b64url(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${h}.${p}`)));
    return `${h}.${p}.${s}`;
  }
  return { jwk, sign };
}

export function makeEnv(db, overrides = {}) {
  const sent = [];
  const env = {
    DB: db,
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    ALLOWED_EMAILS: USER,
    PUBLIC_BASE_URL: 'https://gc.example.workers.dev',
    GOOGLE_CLIENT_ID: 'client-id.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'test-client-secret',
    TOKEN_ENCRYPTION_KEY: b64url(crypto.getRandomValues(new Uint8Array(32))),
    SEND_FROM: 'gmail-connect@example.com',
    DESTINATION_EMAIL: FIXED_DESTINATION,
    EMAIL: { send: async m => { if (env._sendFail?.()) throw new Error('E_DELIVERY_FAILED'); sent.push(m); return { messageId: 'm' + sent.length }; } },
    ...overrides,
  };
  env._sent = sent;
  return env;
}

const enc = s => b64url(new TextEncoder().encode(s));

export function gmailMessage(id, seconds, subject = 'Hello ' + id) {
  return {
    id, internalDate: String(seconds * 1000), snippet: 'snip',
    payload: {
      mimeType: 'multipart/alternative',
      headers: [{ name: 'Subject', value: subject }, { name: 'From', value: 'Alice <alice@example.org>' }, { name: 'To', value: 'me@gmail.com' }, { name: 'Date', value: 'Fri, 27 Nov 2026' }],
      parts: [
        { mimeType: 'text/plain', body: { data: enc('Body of ' + id) } },
        { mimeType: 'text/html', body: { data: enc('<p>Body of ' + id + '</p>') } },
        { mimeType: 'application/pdf', filename: 'invoice.pdf', body: { attachmentId: 'a1' } },
      ],
    },
  };
}

// Fake Google + Access endpoints.
export function createGoogle({ jwk }) {
  const state = {
    calls: [], messages: new Map(), revoked: [],
    tokenResponse: { access_token: 'ya29.ACCESS', refresh_token: '1//REFRESH', expires_in: 3600, scope: 'https://www.googleapis.com/auth/gmail.readonly', token_type: 'Bearer' },
    refreshResponse: { status: 200, body: { access_token: 'ya29.NEW', expires_in: 3600, scope: 'https://www.googleapis.com/auth/gmail.readonly' } },
    profile: { emailAddress: 'Connected.User@gmail.com', historyId: '1' },
    lastTokenBody: null,
  };
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  state.fetch = async (url, init = {}) => {
    const u = new URL(url);
    state.calls.push(u.origin + u.pathname);
    if (u.hostname.endsWith('cloudflareaccess.com')) return reply({ keys: [jwk] });
    if (u.href === 'https://oauth2.googleapis.com/token') {
      const body = new URLSearchParams(init.body);
      state.lastTokenBody = body;
      if (body.get('grant_type') === 'authorization_code') return reply(state.tokenResponse);
      return reply(state.refreshResponse.body, state.refreshResponse.status);
    }
    if (u.href === 'https://oauth2.googleapis.com/revoke') { state.revoked.push(new URLSearchParams(init.body).get('token')); return reply({}); }
    if (u.hostname === 'gmail.googleapis.com') {
      if (!String(init.headers?.Authorization).startsWith('Bearer ya29.')) return reply({ error: { message: 'bad token' } }, 401);
      if (u.pathname.endsWith('/profile')) return reply(state.profile);
      const m = u.pathname.match(/\/messages\/([^/]+)$/);
      if (m) { const msg = state.messages.get(decodeURIComponent(m[1])); return msg ? reply(msg) : reply({ error: { message: 'Not Found' } }, 404); }
      if (u.pathname.endsWith('/messages')) {
        const after = Number((u.searchParams.get('q').match(/after:(\d+)/) || [])[1] || 0);
        const list = [...state.messages.values()].filter(x => Number(x.internalDate) / 1000 > after)
          .sort((a, b) => Number(b.internalDate) - Number(a.internalDate)).map(x => ({ id: x.id, threadId: x.id }));
        return reply({ messages: list, resultSizeEstimate: list.length });
      }
    }
    return reply({ error: 'unexpected ' + url }, 500);
  };
  return state;
}
