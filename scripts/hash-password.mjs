#!/usr/bin/env node
// Prints the ADMIN_PASSWORD_HASH for a password read from stdin.
//
//   node scripts/hash-password.mjs                  # type it (not echoed)
//   printf '%s' "$PW" | node scripts/hash-password.mjs
//
// The password is never taken from argv, where `ps` and shell history would
// show it. The output format matches packages/dashboard/src/lib/auth/password.ts:
// scrypt$N$r$p$salt$hash (N=2^15, r=8, p=1, base64url salt and hash).
import { randomBytes, scrypt } from 'node:crypto';

const N = 2 ** 15, R = 8, P = 1, KEY_LEN = 32, SALT_LEN = 16;

function readHidden(prompt) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    process.stderr.write(prompt);
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const done = (err) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      process.stderr.write('\n');
      if (err) reject(err); else resolve(value);
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') return done();
        if (ch === '\u0003') return done(new Error('Cancelled.'));
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function readPiped() {
  let data = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) data += chunk;
  // A single trailing newline comes from `echo`; it is not part of the password.
  return data.replace(/\r?\n$/, '');
}

try {
  const password = process.stdin.isTTY ? await readHidden('Admin password: ') : await readPiped();
  if (!password) {
    console.error('The password is empty. Type one, or pipe it on stdin: printf \'%s\' "$PW" | node scripts/hash-password.mjs');
    process.exit(1);
  }
  if (password.length < 12) {
    console.error('Warning: passwords shorter than 12 characters are easy to guess.');
  }
  const salt = randomBytes(SALT_LEN);
  const key = await new Promise((resolve, reject) =>
    scrypt(password, salt, KEY_LEN, { N, r: R, p: P, maxmem: 64 * 1024 * 1024 }, (err, k) => (err ? reject(err) : resolve(k))),
  );
  process.stdout.write(`scrypt$${N}$${R}$${P}$${salt.toString('base64url')}$${key.toString('base64url')}\n`);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
