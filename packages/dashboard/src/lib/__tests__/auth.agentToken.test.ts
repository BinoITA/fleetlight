import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { execFileSync, spawnSync } from 'child_process';
import path from 'path';
import { AGENT_TOKEN_HEADER, deriveAgentToken, requireAgent } from '../auth/agentToken';
import { stubAuthEnv, TEST_FLEET_SECRET } from './authTestEnv';

const REPO_ROOT = path.resolve(__dirname, '../../../../..');

// requireAgent consults blocked_machines; give it an in-memory DB instead of
// the real getDb(), which would open fleetlight.db in the cwd.
const held = vi.hoisted(() => ({ db: null as Database.Database | null }));
vi.mock('../db', () => ({
  getDb: () => {
    if (!held.db) throw new Error('test DB not seeded');
    return held.db;
  },
}));

beforeAll(async () => {
  const { initSchema } = await vi.importActual<typeof import('../db')>('../db');
  held.db = new Database(':memory:');
  initSchema(held.db);
  held.db.prepare('INSERT INTO blocked_machines (machine_id, hostname, reason) VALUES (?, ?, ?)').run('old-box', 'old-box', 'retired');
});
beforeEach(() => stubAuthEnv());
afterEach(() => { vi.unstubAllEnvs(); });

function ingest(token?: string): Request {
  return new Request('http://127.0.0.1:3030/api/agents/metrics', {
    method: 'POST',
    headers: token === undefined ? {} : { [AGENT_TOKEN_HEADER]: token },
  });
}

describe('per-agent token', () => {
  it('deriveAgentToken is stable per id and differs across ids', () => {
    const a1 = deriveAgentToken('gpu-box-1', TEST_FLEET_SECRET);
    const a2 = deriveAgentToken('gpu-box-1', TEST_FLEET_SECRET);
    const b = deriveAgentToken('mac-studio', TEST_FLEET_SECRET);
    const c = deriveAgentToken('gpu-box-1', 'a-different-fleet-secret-0123456789ab');
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
    expect(a1).not.toBe(c);
    // base64url of a 32-byte HMAC: 43 characters, no padding.
    expect(a1).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('is HMAC-SHA256(FLEET_SECRET, "agent:" + machineId), base64url', async () => {
    const { createHmac } = await import('crypto');
    const expected = createHmac('sha256', TEST_FLEET_SECRET).update('agent:edge-node').digest('base64url');
    expect(deriveAgentToken('edge-node', TEST_FLEET_SECRET)).toBe(expected);
  });

  it('requireAgent passes the right token and answers 401 JSON otherwise', async () => {
    const good = deriveAgentToken('gpu-box-1', TEST_FLEET_SECRET);
    expect(requireAgent(ingest(good), 'gpu-box-1')).toBeNull();

    // Missing, wrong, and another machine's token (no impersonation).
    for (const token of [undefined, '', 'wrong', deriveAgentToken('mac-studio', TEST_FLEET_SECRET)]) {
      const res = requireAgent(ingest(token), 'gpu-box-1');
      expect(res).not.toBeNull();
      expect(res!.status).toBe(401);
      expect(res!.headers.get('content-type')).toMatch(/application\/json/);
      const body = await res!.json() as { error: string };
      expect(body.error).toMatch(/agent token/i);
      expect(body.error).toMatch(/AGENT_TOKEN/);
    }

    // An empty machine id never matches.
    expect(requireAgent(ingest(good), '')!.status).toBe(401);
  });

  it('requireAgent returns 403 for a blocked machine with a valid token', async () => {
    const res = requireAgent(ingest(deriveAgentToken('old-box', TEST_FLEET_SECRET)), 'old-box');
    expect(res).not.toBeNull();
    expect(res!.status).toBe(403);
    expect(await res!.json()).toEqual({ error: 'machine is blocked' });

    // Without a valid token the answer stays 401: block status is not
    // disclosed to unauthenticated callers.
    expect(requireAgent(ingest('wrong'), 'old-box')!.status).toBe(401);
    // Other machines are unaffected.
    expect(requireAgent(ingest(deriveAgentToken('gpu-box-1', TEST_FLEET_SECRET)), 'gpu-box-1')).toBeNull();
  });

  it('scripts/print-agent-token.mjs reads FLEET_SECRET from --env-file when it is not in the environment', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('fs');
    const { tmpdir } = await import('os');
    const dir = mkdtempSync(path.join(tmpdir(), 'fleetlight-env-'));
    try {
      const envFile = path.join(dir, 'dashboard.env');
      writeFileSync(envFile, `# dashboard secrets\nexport SESSION_SECRET=unused\nFLEET_SECRET="${TEST_FLEET_SECRET}"\n`, { mode: 0o600 });
      const env = { ...process.env };
      delete env.FLEET_SECRET;
      const out = execFileSync('node', [path.join(REPO_ROOT, 'scripts/print-agent-token.mjs'), 'gpu-box-1', '--env-file', envFile], { env, encoding: 'utf8' }).trim();
      expect(out).toBe(deriveAgentToken('gpu-box-1', TEST_FLEET_SECRET));

      // Without either, it says how to supply the secret, and never suggests
      // putting it on the command line.
      let stderr = '';
      try {
        execFileSync('node', [path.join(REPO_ROOT, 'scripts/print-agent-token.mjs'), 'gpu-box-1'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) { stderr = String((e as { stderr?: string }).stderr); }
      expect(stderr).toMatch(/--env-file/);
      expect(stderr).not.toMatch(/FLEET_SECRET=/);

      // Both given: --env-file wins, and stderr says so in one line.
      const both = spawnSync('node', [path.join(REPO_ROOT, 'scripts/print-agent-token.mjs'), 'gpu-box-1', '--env-file', envFile], {
        env: { ...env, FLEET_SECRET: 'a-different-env-fleet-secret-0123456789' },
        encoding: 'utf8',
      });
      expect(both.status).toBe(0);
      expect(both.stdout.trim()).toBe(deriveAgentToken('gpu-box-1', TEST_FLEET_SECRET));
      expect(both.stderr.trim().split('\n')).toHaveLength(1);
      expect(both.stderr).toMatch(/--env-file.*overrides FLEET_SECRET in the environment/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scripts/print-agent-token.mjs reads env files like a shell: last line wins, inline comments and quotes', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('fs');
    const { tmpdir } = await import('os');
    const dir = mkdtempSync(path.join(tmpdir(), 'fleetlight-env-'));
    const env = { ...process.env };
    delete env.FLEET_SECRET;
    const run = (contents: string) => {
      const f = path.join(dir, 'dashboard.env');
      writeFileSync(f, contents, { mode: 0o600 });
      return execFileSync('node', [path.join(REPO_ROOT, 'scripts/print-agent-token.mjs'), 'gpu-box-1', '--env-file', f], { env, encoding: 'utf8' }).trim();
    };
    const want = deriveAgentToken('gpu-box-1', TEST_FLEET_SECRET);
    try {
      // The last assignment wins (shell, systemd and dotenv agree).
      expect(run(`FLEET_SECRET=an-old-secret-that-was-rotated-0123456\nFLEET_SECRET=${TEST_FLEET_SECRET}\n`)).toBe(want);
      // An inline comment after whitespace is not part of the value.
      expect(run(`FLEET_SECRET=${TEST_FLEET_SECRET} # rotated 2026-02-08\n`)).toBe(want);
      // Quoted values, with a comment after the closing quote.
      expect(run(`export FLEET_SECRET='${TEST_FLEET_SECRET}' # note\n`)).toBe(want);
      expect(run(`FLEET_SECRET="${TEST_FLEET_SECRET}"\n`)).toBe(want);
      // A commented-out line is ignored.
      expect(run(`FLEET_SECRET=${TEST_FLEET_SECRET}\n# FLEET_SECRET=commented-out-value-0123456789abcdef\n`)).toBe(want);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scripts/print-agent-token.mjs prints the same token', () => {
    const out = execFileSync('node', [path.join(REPO_ROOT, 'scripts/print-agent-token.mjs'), 'gpu-box-1'], {
      env: { ...process.env, FLEET_SECRET: TEST_FLEET_SECRET },
      encoding: 'utf8',
    }).trim();
    expect(out).toBe(deriveAgentToken('gpu-box-1', TEST_FLEET_SECRET));
  });
});
