import { describe, it, expect, beforeAll, vi } from 'vitest';
import Database from 'better-sqlite3';
import { GET as health } from '../../app/api/health/route';
import { GET as healthDetails } from '../../app/api/health/details/route';

// The open health check says only "up, and which version"; machine counts and
// uptime are for signed-in users (the middleware gates /api/health/details).

const held = vi.hoisted(() => ({ db: null as Database.Database | null }));
vi.mock('../db', () => ({ getDb: () => held.db }));

beforeAll(async () => {
  const { initSchema } = await vi.importActual<typeof import('../db')>('../db');
  held.db = new Database(':memory:');
  initSchema(held.db);
});

describe('dashboard health', () => {
  it('GET /api/health returns only status and version', async () => {
    const res = await health();
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['status', 'version']);
    expect(body.status).toBe('ok');
  });

  it('GET /api/health/details keeps the operational numbers', async () => {
    const res = await healthDetails();
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body).toMatchObject({ status: 'ok', dbOk: true, machinesOnline: 0 });
    expect(typeof body.uptimeSeconds).toBe('number');
    expect(typeof body.version).toBe('string');
  });
});
