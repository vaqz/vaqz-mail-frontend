// Cloudflare Access JWT verification (defense in depth: Access also blocks
// unauthenticated requests before they reach the Worker).
import { fromB64url } from './crypto.js';

let jwksCache = { team: null, keys: null, fetchedAt: 0 };

async function getJwks(team, fetchImpl, forceRefresh) {
  const fresh = jwksCache.team === team && Date.now() - jwksCache.fetchedAt < 3600_000;
  if (fresh && !forceRefresh) return jwksCache.keys;
  const res = await fetchImpl(`https://${team}.cloudflareaccess.com/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error('Unable to fetch Access signing keys');
  const keys = (await res.json()).keys || [];
  jwksCache = { team, keys, fetchedAt: Date.now() };
  return keys;
}

export function _resetJwksCache() { jwksCache = { team: null, keys: null, fetchedAt: 0 }; }

// Returns { email, sub } for a valid, allowed identity, otherwise null. Fails closed when
// Access is not configured.
export async function verifyAccess(request, env, fetchImpl = fetch) {
  const team = env.ACCESS_TEAM_DOMAIN, aud = env.ACCESS_AUD;
  if (!team || !aud) return null;
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token) return null;
  try {
    const [h, p, s] = token.split('.');
    if (!h || !p || !s) return null;
    const header = JSON.parse(new TextDecoder().decode(fromB64url(h)));
    const payload = JSON.parse(new TextDecoder().decode(fromB64url(p)));
    if (header.alg !== 'RS256') return null;
    const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!auds.includes(aud)) return null;
    if (payload.iss !== `https://${team}.cloudflareaccess.com`) return null;
    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== 'number' || payload.exp < now) return null;
    if (typeof payload.nbf === 'number' && payload.nbf > now + 60) return null;

    let keys = await getJwks(team, fetchImpl, false);
    let jwk = keys.find(k => k.kid === header.kid);
    if (!jwk) { keys = await getJwks(team, fetchImpl, true); jwk = keys.find(k => k.kid === header.kid); }
    if (!jwk) return null;
    const pub = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', pub, fromB64url(s), new TextEncoder().encode(`${h}.${p}`));
    if (!ok) return null;

    const email = String(payload.email || '').toLowerCase();
    const allowed = String(env.ALLOWED_EMAILS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
    if (allowed.length && !allowed.includes(email)) return null;
    return { email, sub: String(payload.sub || email) };
  } catch {
    return null;
  }
}
