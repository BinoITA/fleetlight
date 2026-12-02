import { parsePasswordHash } from './passwordHash';

// The dashboard's secrets, read from the environment. Edge-safe (no Node
// imports): middleware.ts calls this on every request.
//
// The dashboard never generates its own secrets. If one is missing it refuses
// to start (instrumentation.ts) and names what is missing. DEMO_MODE does not
// change that: `pnpm demo` supplies throwaway secrets through the environment.
//
// Read at call time, not cached: process.env is the run-time environment
// in both `next start` and the standalone server, including inside the Edge
// middleware sandbox. Next 14.2 does not inline non-NEXT_PUBLIC_ variables at
// build time (a build with marker values set leaves none of them in .next/),
// so a secret is never baked into the build.

export interface AuthConfig {
  /** scrypt$N$r$p$salt$hash, from `node scripts/hash-password.mjs`. */
  adminPasswordHash: string;
  /** HMAC key for session cookies. Rotating it logs everyone out. */
  sessionSecret: string;
  /** HMAC key the per-agent tokens are derived from. */
  fleetSecret: string;
  /** Bearer key for /v1/* and /api/mcp. */
  apiKey: string;
  /** The dashboard's public origin, without a trailing slash. Also an allowed Origin for writes. */
  publicUrl: string | null;
  /** Only changes the login page hint. */
  demoMode: boolean;
}

export const REQUIRED_ENV = ['ADMIN_PASSWORD_HASH', 'SESSION_SECRET', 'FLEET_SECRET', 'API_KEY'] as const;

// A short HMAC key or API key can be brute-forced offline from one captured
// cookie or token. The installer generates 32 random bytes (43+ characters).
export const MIN_SECRET_LENGTH = 32;


export class MissingConfigError extends Error {
  readonly missing: string[];
  readonly invalid: string[];

  constructor(missing: string[], invalid: string[] = [], problems: string[] = []) {
    const lines = ['Fleetlight cannot start: required settings are missing or invalid.'];
    if (missing.length) lines.push(`Missing: ${missing.join(', ')}.`);
    lines.push(...problems);
    lines.push(
      'Set them in the dashboard environment (for development, packages/dashboard/.env.local).',
      'Create ADMIN_PASSWORD_HASH with `node scripts/hash-password.mjs` (it reads the password from stdin).',
      'Create SESSION_SECRET, FLEET_SECRET and API_KEY with `node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64url\'))"` (run it once per value).',
    );
    super(lines.join('\n'));
    this.name = 'MissingConfigError';
    this.missing = missing;
    this.invalid = invalid;
  }
}

type Env = Record<string, string | undefined>;

export function getAuthConfig(env: Env = process.env): AuthConfig {
  const read = (name: string): string => (env[name] ?? '').trim();

  const missing = REQUIRED_ENV.filter(name => !read(name));
  const invalid: string[] = [];
  const problems: string[] = [];

  const hash = read('ADMIN_PASSWORD_HASH');
  if (hash) {
    // The same parser verifyPassword uses, so a hash that passes here can be
    // verified at login (cost parameters included).
    const parsed = parsePasswordHash(hash);
    if (!parsed.ok) {
      invalid.push('ADMIN_PASSWORD_HASH');
      problems.push(parsed.error);
    }
  }
  for (const name of ['SESSION_SECRET', 'FLEET_SECRET', 'API_KEY'] as const) {
    const v = read(name);
    if (v && v.length < MIN_SECRET_LENGTH) {
      invalid.push(name);
      problems.push(`${name} is shorter than ${MIN_SECRET_LENGTH} characters.`);
    }
  }

  let publicUrl: string | null = null;
  const rawPublic = read('PUBLIC_URL');
  if (rawPublic) {
    try {
      const u = new URL(rawPublic);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('not http(s)');
      publicUrl = rawPublic.replace(/\/+$/, '');
    } catch {
      invalid.push('PUBLIC_URL');
      problems.push(`PUBLIC_URL must be an http(s) URL, such as https://198.51.100.10:3030.`);
    }
  }

  if (missing.length || invalid.length) throw new MissingConfigError([...missing], invalid, problems);

  return {
    adminPasswordHash: hash,
    sessionSecret: read('SESSION_SECRET'),
    fleetSecret: read('FLEET_SECRET'),
    apiKey: read('API_KEY'),
    publicUrl,
    demoMode: read('DEMO_MODE') === '1' || read('DEMO_MODE').toLowerCase() === 'true',
  };
}
