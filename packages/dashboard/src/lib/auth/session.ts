// Signed session cookie for the single admin. Edge-safe: Web Crypto only, so
// middleware.ts can verify it without a database.
//
//   fleetlight_session = v1.<expUnix>.<base64url(HMAC-SHA256(SESSION_SECRET, "v1." + expUnix))>
//
// The cookie carries no user id (there is one admin) and no server-side
// state: it is valid until it expires or SESSION_SECRET changes.

export const SESSION_COOKIE = 'fleetlight_session';
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

const VERSION = 'v1';
const enc = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Return type inferred: Uint8Array<ArrayBuffer>, which Web Crypto accepts as a BufferSource.
function fromBase64Url(s: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(s)) return null;
  try {
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function hmacKey(secret: string, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);
}

export async function signSession(expUnix: number, secret: string): Promise<string> {
  const payload = `${VERSION}.${Math.floor(expUnix)}`;
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret, 'sign'), enc.encode(payload));
  return `${payload}.${toBase64Url(new Uint8Array(sig))}`;
}

export async function verifySession(cookie: string | null | undefined, secret: string, nowUnix: number): Promise<boolean> {
  if (!cookie || !secret) return false;
  const parts = cookie.split('.');
  if (parts.length !== 3) return false;
  const [version, exp, sig] = parts;
  if (version !== VERSION || !/^\d{1,12}$/.test(exp)) return false;
  if (Number(exp) <= nowUnix) return false;
  const sigBytes = fromBase64Url(sig);
  if (!sigBytes) return false;
  // subtle.verify compares in constant time.
  return crypto.subtle.verify('HMAC', await hmacKey(secret, 'verify'), sigBytes, enc.encode(`${version}.${exp}`));
}
