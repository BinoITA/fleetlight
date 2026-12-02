import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db';
import { upsertRegisteredMachine } from '../registerMachine';

// The machines upsert behind POST /api/agents/register.
describe('upsertRegisteredMachine', () => {
  const fresh = () => {
    const db = new Database(':memory:');
    initSchema(db);
    return db;
  };
  const row = (db: Database.Database, id: string) =>
    db.prepare('SELECT ip, vpn_ip, lan_ip, site, port FROM machines WHERE id = ?').get(id);
  const gpuBox = { machineId: 'gpu-box-2', name: 'GPU Box 2', ip: '127.0.0.1', vpnIp: '127.0.0.1', port: 3101 };

  it('stores the site tag', () => {
    const db = fresh();
    upsertRegisteredMachine(db, { ...gpuBox, site: 'cloud' });
    expect(row(db, 'gpu-box-2')).toEqual({ ip: '127.0.0.1', vpn_ip: '127.0.0.1', lan_ip: null, site: 'cloud', port: 3101 });
  });

  it('updates the site tag on re-registration', () => {
    const db = fresh();
    upsertRegisteredMachine(db, { ...gpuBox, site: 'cloud' });
    upsertRegisteredMachine(db, { ...gpuBox, site: 'rack 2' });
    expect(row(db, 'gpu-box-2')).toMatchObject({ site: 'rack 2' });
  });

  it('clears the site tag when a registration no longer carries it', () => {
    // Configuration (MACHINE_SITE), not detection: removing the env clears it.
    const db = fresh();
    upsertRegisteredMachine(db, { ...gpuBox, site: 'cloud' });
    upsertRegisteredMachine(db, gpuBox);
    expect(row(db, 'gpu-box-2')).toMatchObject({ site: null });
  });

  it('keeps the last-known VPN and LAN addresses when a registration omits them', () => {
    const db = fresh();
    upsertRegisteredMachine(db, { machineId: 'edge-node', name: 'Edge Node', ip: '10.0.0.116', vpnIp: '10.0.0.3', lanIp: '10.0.0.116', port: 3001 });
    upsertRegisteredMachine(db, { machineId: 'edge-node', name: 'Edge Node', ip: '10.0.0.116', port: 3001 });
    expect(row(db, 'edge-node')).toEqual({ ip: '10.0.0.116', vpn_ip: '10.0.0.3', lan_ip: '10.0.0.116', site: null, port: 3001 });
  });
});
