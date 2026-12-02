// One parser for ADMIN_PASSWORD_HASH, used both at startup (config.ts, which
// must stay Edge-safe: no Buffer here) and at login (password.ts), so a hash
// that starts up can always be verified and a bad one fails at startup, not at
// the first sign-in.
//
//   scrypt$N$r$p$salt$hash      salt and hash in base64url
//
// The cost bounds keep a typo from making every login either trivially cheap
// (low N) or able to exhaust memory (huge N or r).

export const SCRYPT_BOUNDS = {
  N: { min: 2 ** 14, max: 2 ** 17 },
  r: { min: 1, max: 16 },
  p: { min: 1, max: 4 },
} as const;

export interface ParsedPasswordHash {
  N: number;
  r: number;
  p: number;
  /** base64url */
  salt: string;
  /** base64url */
  hash: string;
}

export type HashParse = { ok: true; value: ParsedPasswordHash } | { ok: false; error: string };

const B64URL = /^[A-Za-z0-9_-]+$/;

function b64urlBytes(s: string): number | null {
  if (!B64URL.test(s) || s.length % 4 === 1) return null;
  return Math.floor((s.length * 3) / 4);
}

function intIn(raw: string, min: number, max: number): number | null {
  if (!/^\d{1,7}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= min && n <= max ? n : null;
}

export function parsePasswordHash(stored: string): HashParse {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    return { ok: false, error: 'ADMIN_PASSWORD_HASH is not a scrypt$N$r$p$salt$hash value.' };
  }
  const N = intIn(parts[1], SCRYPT_BOUNDS.N.min, SCRYPT_BOUNDS.N.max);
  if (N === null || (N & (N - 1)) !== 0) {
    return { ok: false, error: `ADMIN_PASSWORD_HASH: N must be a power of 2 from ${SCRYPT_BOUNDS.N.min} to ${SCRYPT_BOUNDS.N.max} (it is ${parts[1]}).` };
  }
  const r = intIn(parts[2], SCRYPT_BOUNDS.r.min, SCRYPT_BOUNDS.r.max);
  if (r === null) {
    return { ok: false, error: `ADMIN_PASSWORD_HASH: r must be from ${SCRYPT_BOUNDS.r.min} to ${SCRYPT_BOUNDS.r.max} (it is ${parts[2]}).` };
  }
  const p = intIn(parts[3], SCRYPT_BOUNDS.p.min, SCRYPT_BOUNDS.p.max);
  if (p === null) {
    return { ok: false, error: `ADMIN_PASSWORD_HASH: p must be from ${SCRYPT_BOUNDS.p.min} to ${SCRYPT_BOUNDS.p.max} (it is ${parts[3]}).` };
  }
  const saltBytes = b64urlBytes(parts[4]);
  const hashBytes = b64urlBytes(parts[5]);
  if (saltBytes === null || saltBytes < 8 || hashBytes === null || hashBytes < 16 || hashBytes > 64) {
    return { ok: false, error: 'ADMIN_PASSWORD_HASH: the salt or hash part is not valid base64url of the expected size.' };
  }
  return { ok: true, value: { N, r, p, salt: parts[4], hash: parts[5] } };
}

/**
 * Memory ceiling for Node's scrypt, from the hash's own parameters: scrypt
 * uses 128·r·(N + p + 2) bytes. Node's default (32 MiB) is too small for
 * some hashes inside the bounds, such as N=2^14 with r=16.
 */
export function scryptMaxmem(N: number, r: number, p: number): number {
  return 128 * r * (N + p + 2) + 1024 * 1024;
}
