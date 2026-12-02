import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from 'crypto';
import { parsePasswordHash, scryptMaxmem } from './passwordHash';

// The admin password hash: scrypt$N$r$p$salt$hash, salt and hash in base64url.
// scripts/hash-password.mjs writes the same format (it cannot import this
// TypeScript file); auth.password.test.ts checks the two agree.

const N = 2 ** 15;
const R = 8;
const P = 1;
const KEY_LEN = 32;
const SALT_LEN = 16;

function scrypt(password: string, salt: Buffer, keyLen: number, opts: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCb(password, salt, keyLen, opts, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_LEN);
  const key = await scrypt(password, salt, KEY_LEN, { N, r: R, p: P, maxmem: scryptMaxmem(N, R, P) });
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  // Same parser and cost bounds as startup (config.ts).
  const parsed = parsePasswordHash(stored);
  if (!parsed.ok) return false;
  const { N: n, r, p } = parsed.value;
  const salt = Buffer.from(parsed.value.salt, 'base64url');
  const expected = Buffer.from(parsed.value.hash, 'base64url');
  let actual: Buffer;
  try {
    actual = await scrypt(password, salt, expected.length, { N: n, r, p, maxmem: scryptMaxmem(n, r, p) });
  } catch {
    return false;
  }
  return timingSafeEqual(actual, expected);
}
