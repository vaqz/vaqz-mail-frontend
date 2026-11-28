// AES-256-GCM encryption at rest for OAuth tokens.
// Ciphertext format: v1.<iv b64url>.<ciphertext+tag b64url>
// Additional authenticated data (AAD) binds each ciphertext to its account id and field,
// so a ciphertext copied into another row or column fails to decrypt.

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64url(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < arr.length; i += 0x8000) s += String.fromCharCode(...arr.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64url(str) {
  const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const keyCache = new Map();

export async function importKey(keyString) {
  if (!keyString) throw new ConfigError('TOKEN_ENCRYPTION_KEY is not configured');
  if (keyCache.has(keyString)) return keyCache.get(keyString);
  let raw;
  try { raw = fromB64url(keyString.trim()); } catch { throw new ConfigError('TOKEN_ENCRYPTION_KEY is not valid base64url'); }
  if (raw.length !== 32) throw new ConfigError('TOKEN_ENCRYPTION_KEY must decode to 32 bytes');
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
  keyCache.set(keyString, key);
  return key;
}

const aad = (accountId, field) => enc.encode(`gmail-connect:v1:${accountId}:${field}`);

export async function encryptToken(plaintext, keyString, accountId, field) {
  if (typeof plaintext !== 'string' || !plaintext) throw new Error('Nothing to encrypt');
  const key = await importKey(keyString);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(accountId, field) }, key, enc.encode(plaintext));
  return `v1.${b64url(iv)}.${b64url(ct)}`;
}

export async function decryptToken(value, keyString, accountId, field) {
  const parts = String(value || '').split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') throw new Error('Unsupported ciphertext format');
  const key = await importKey(keyString);
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromB64url(parts[1]), additionalData: aad(accountId, field) },
    key,
    fromB64url(parts[2]),
  );
  return dec.decode(pt);
}

export async function sha256b64url(input) {
  return b64url(await crypto.subtle.digest('SHA-256', enc.encode(input)));
}

export function randomToken(bytes = 32) {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export function timingSafeEqual(a, b) {
  const x = enc.encode(String(a)), y = enc.encode(String(b));
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

export class ConfigError extends Error {}
