import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { randomBytes, scryptSync } from 'crypto';
import path from 'path';
import { hashPassword, verifyPassword } from '../auth/password';
import { parsePasswordHash, scryptMaxmem } from '../auth/passwordHash';

function makeHash(pw: string, N: number, r: number, p: number): string {
  const salt = randomBytes(16);
  const key = scryptSync(pw, salt, 32, { N, r, p, maxmem: scryptMaxmem(N, r, p) });
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

const REPO_ROOT = path.resolve(__dirname, '../../../../..');

describe('admin password hashing', () => {
  it('uses the scrypt$N$r$p$salt$hash format with N=2^15, r=8, p=1', async () => {
    const hash = await hashPassword('correct horse battery staple');
    const parts = hash.split('$');
    expect(parts).toHaveLength(6);
    expect(parts.slice(0, 4)).toEqual(['scrypt', '32768', '8', '1']);
    // A fresh random salt every time.
    expect(await hashPassword('correct horse battery staple')).not.toBe(hash);
  });

  it('verifyPassword accepts the right password and rejects others', async () => {
    const hash = await hashPassword('correct horse battery staple');
    expect(await verifyPassword('correct horse battery staple', hash)).toBe(true);
    expect(await verifyPassword('correct horse battery stapl', hash)).toBe(false);
    expect(await verifyPassword('', hash)).toBe(false);
    expect(await verifyPassword('correct horse battery staple', 'not-a-hash')).toBe(false);
    expect(await verifyPassword('correct horse battery staple', hash.replace('$32768$', '$16384$'))).toBe(false);
  });

  it('uses the same parser and bounds as startup: N in [2^14, 2^17], r in [1, 16], p in [1, 4]', async () => {
    // Out of bounds: refused even with the right password.
    expect(await verifyPassword('pw', makeHash('pw', 1024, 8, 1))).toBe(false);
    expect(parsePasswordHash(makeHash('pw', 1024, 8, 1)).ok).toBe(false);
    // In bounds, and r=16 needs more than Node's default 32 MiB maxmem:
    // maxmem is sized from the parsed values.
    const heavy = makeHash('pw', 2 ** 14, 16, 1);
    expect(parsePasswordHash(heavy).ok).toBe(true);
    expect(await verifyPassword('pw', heavy)).toBe(true);
    expect(await verifyPassword('pw!', heavy)).toBe(false);
  });

  it('scripts/hash-password.mjs reads stdin and prints a hash verifyPassword accepts', async () => {
    const out = execFileSync('node', [path.join(REPO_ROOT, 'scripts/hash-password.mjs')], {
      input: 'demo\n',
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
    expect(out).toMatch(/^scrypt\$32768\$8\$1\$/);
    expect(await verifyPassword('demo', out)).toBe(true);
    // The trailing newline from `echo` is not part of the password.
    expect(await verifyPassword('demo\n', out)).toBe(false);
  });
});
