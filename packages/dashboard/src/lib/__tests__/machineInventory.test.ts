import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db';
import { machineInventory } from '../machineInventory';

// Regression: the SSE state stream sent `backends: []` and `modelCount: 0` for
// every machine, so each Overview card read "0 models · —" from the first tick
// on, while GET /api/machines had the real figures.
describe('machineInventory', () => {
  const seeded = () => {
    const db = new Database(':memory:');
    initSchema(db);
    db.prepare('INSERT INTO machines (id, name, ip) VALUES (?, ?, ?)').run('gpu-box-2', 'GPU Box 2', '127.0.0.1');
    db.prepare('INSERT INTO machines (id, name, ip) VALUES (?, ?, ?)').run('edge-node', 'Edge Node', '10.0.0.116');
    db.prepare('INSERT INTO machines (id, name, ip) VALUES (?, ?, ?)').run('idle', 'Idle box', '10.0.0.9');
    const backend = db.prepare('INSERT INTO backends (machine_id, type, port, status, last_seen) VALUES (?, ?, ?, ?, ?)');
    backend.run('gpu-box-2', 'llamacpp', 8072, 'running', '2026-01-29T11:00:00Z');
    backend.run('edge-node', 'mlx', 8090, 'running', '2026-01-29T11:00:00Z');
    backend.run('edge-node', 'ollama', 11434, 'stopped', '2026-01-28T11:00:00Z');
    const model = db.prepare('INSERT INTO models (machine_id, name) VALUES (?, ?)');
    for (let i = 0; i < 5; i++) model.run('gpu-box-2', `gpu-model-${i}`);
    for (let i = 0; i < 2; i++) model.run('edge-node', `mac-model-${i}`);
    return db;
  };

  it('counts the models each machine has on disk', () => {
    const inv = machineInventory(seeded());
    expect(inv('gpu-box-2').modelCount).toBe(5);
    expect(inv('edge-node').modelCount).toBe(2);
  });

  it('lists only running backends, in the MachineStatus shape', () => {
    const inv = machineInventory(seeded());
    expect(inv('gpu-box-2').backends).toEqual([
      expect.objectContaining({ machineId: 'gpu-box-2', type: 'llamacpp', port: 8072, status: 'running' }),
    ]);
    expect(inv('edge-node').backends.map(b => b.type)).toEqual(['mlx']);
  });

  it('gives a machine with nothing an empty list and zero', () => {
    const inv = machineInventory(seeded());
    expect(inv('idle')).toEqual({ backends: [], modelCount: 0 });
    expect(inv('unknown')).toEqual({ backends: [], modelCount: 0 });
  });
});
