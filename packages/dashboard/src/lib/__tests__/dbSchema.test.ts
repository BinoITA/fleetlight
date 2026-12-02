import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db';

// Regression: initSchema used to ALTER gateway_requests before creating it, which
// threw "no such table" and aborted schema init on every fresh DB (it bit a
// fresh gateway install). Empty file → every table + migration must apply cleanly.
describe('initSchema on an empty database', () => {
  const fresh = () => {
    const db = new Database(':memory:');
    initSchema(db);
    return db;
  };
  const columns = (db: Database.Database, table: string) =>
    new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(c => c.name));

  it('completes without throwing', () => {
    expect(() => fresh()).not.toThrow();
  });

  it('is idempotent when run twice on the same connection', () => {
    const db = fresh();
    expect(() => initSchema(db)).not.toThrow();
  });

  it('creates gateway_requests with the migrated kind column', () => {
    expect(columns(fresh(), 'gateway_requests').has('kind')).toBe(true);
  });

  it('adds the GPU memory columns to metrics', () => {
    const cols = columns(fresh(), 'metrics');
    expect(cols.has('gpu_mem_used_gb')).toBe(true);
    expect(cols.has('gpu_mem_total_gb')).toBe(true);
  });

  it('migrates a pre-existing metrics table that lacks the GPU memory columns', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE metrics (id INTEGER PRIMARY KEY, machine_id TEXT NOT NULL, cpu_percent REAL, timestamp DATETIME)');
    initSchema(db);
    expect(columns(db, 'metrics').has('gpu_mem_total_gb')).toBe(true);
  });

  it('creates the incident tables, columns and the incident alert rule', () => {
    const db = fresh();
    expect(columns(db, 'incidents').has('incident_json')).toBe(true);
    expect(columns(db, 'incident_runs').has('verify_json')).toBe(true);
    expect(columns(db, 'machines').has('lan_ip')).toBe(true);
    expect(columns(db, 'machines').has('incident_fixes_enabled')).toBe(true);
    expect(columns(db, 'alert_config').has('dashboard_public_url')).toBe(true);
    expect(db.prepare("SELECT COUNT(*) AS n FROM alert_rules WHERE kind = 'incident'").get()).toEqual({ n: 1 });
  });

  it('adds the site column to machines', () => {
    expect(columns(fresh(), 'machines').has('site')).toBe(true);
  });

  it('migrates a pre-existing machines table that lacks site', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE machines (id TEXT PRIMARY KEY, name TEXT NOT NULL, ip TEXT NOT NULL, port INTEGER DEFAULT 3001, user TEXT, specs TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)');
    db.prepare("INSERT INTO machines (id, name, ip) VALUES ('gpu-box-2', 'GPU Box 2', '127.0.0.1')").run();
    initSchema(db);
    expect(columns(db, 'machines').has('site')).toBe(true);
    expect(db.prepare('SELECT site FROM machines').get()).toEqual({ site: null });
  });
});
