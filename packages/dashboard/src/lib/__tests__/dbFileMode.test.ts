import { describe, it, expect, afterEach } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { openDatabase } from '../db';

// The database holds LiteLLM keys, the webhook URL and the audit log, so only
// the dashboard's own user may read it.

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function tempDbPath(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'fleetlight-db-'));
  dirs.push(dir);
  return path.join(dir, 'fleetlight.db');
}

const mode = (p: string) => statSync(p).mode & 0o777;

describe('database file permissions', () => {
  it('db file is created with mode 0600', () => {
    const file = tempDbPath();
    const db = openDatabase(file);
    db.prepare('INSERT INTO blocked_machines (machine_id) VALUES (?)').run('edge-node');
    expect(mode(file)).toBe(0o600);
    // WAL mode: the -wal and -shm side files hold the same data.
    for (const side of [`${file}-wal`, `${file}-shm`]) {
      if (existsSync(side)) expect(mode(side), side).toBe(0o600);
    }
    db.close();
  });

  it('tightens an existing database file that was readable by others', () => {
    const file = tempDbPath();
    writeFileSync(file, '');
    chmodSync(file, 0o644);
    const db = openDatabase(file);
    expect(mode(file)).toBe(0o600);
    db.close();
  });
});
