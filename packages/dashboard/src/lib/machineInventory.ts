import type Database from 'better-sqlite3';
import type { MachineStatus } from '@fleetlight/shared';

// Running backends and on-disk model count per machine, shared by GET
// /api/machines and the SSE state stream so both report the same thing. The
// stream used to send `backends: []` / `modelCount: 0`, which the Overview
// cards rendered as "0 models · —" for every machine.
// Two queries regardless of fleet size; rows are grouped in memory.

export interface MachineInventory {
  backends: MachineStatus['backends'];
  modelCount: number;
}

interface BackendRow {
  id: number; machine_id: string; type: string; port: number;
  status: string; last_seen: string;
}

export function machineInventory(db: Database.Database): (machineId: string) => MachineInventory {
  const backends = db.prepare(`
    SELECT * FROM backends WHERE status = 'running'
  `).all() as BackendRow[];
  const modelCounts = db.prepare(`
    SELECT machine_id, COUNT(*) AS cnt FROM models GROUP BY machine_id
  `).all() as { machine_id: string; cnt: number }[];

  const backendsByMachine = new Map<string, BackendRow[]>();
  for (const b of backends) {
    const arr = backendsByMachine.get(b.machine_id) || [];
    arr.push(b);
    backendsByMachine.set(b.machine_id, arr);
  }
  const countByMachine = new Map<string, number>();
  for (const c of modelCounts) countByMachine.set(c.machine_id, c.cnt);

  return machineId => ({
    backends: (backendsByMachine.get(machineId) || []).map(b => ({
      id: b.id,
      machineId: b.machine_id,
      type: b.type as MachineStatus['backends'][0]['type'],
      port: b.port,
      status: b.status as 'running',
      lastSeen: b.last_seen,
    })),
    modelCount: countByMachine.get(machineId) || 0,
  });
}
