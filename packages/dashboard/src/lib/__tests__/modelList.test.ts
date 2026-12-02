import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db';
import { listModels } from '../modelList';

// Regression: GET /api/models took each model's port from the legacy backends
// table (one row per machine + type), so every llama.cpp model on edge-node read
// :8097 and every mlx model on mac-studio :8092, whatever server it was on. The
// Overview pills and the Models page curl block showed those ports.
describe('listModels', () => {
  const seeded = () => {
    const db = new Database(':memory:');
    initSchema(db);
    const machine = db.prepare('INSERT INTO machines (id, name, ip) VALUES (?, ?, ?)');
    machine.run('edge-node', 'Edge Node', '10.0.0.116');
    machine.run('mac-studio', 'Mac Studio', '10.0.0.134');
    machine.run('gpu-box-1', 'GPU Box 1', '10.0.0.136');
    const backend = db.prepare('INSERT INTO backends (machine_id, type, port, status) VALUES (?, ?, ?, ?)');
    const edgeLlama = backend.run('edge-node', 'llamacpp', 8097, 'running').lastInsertRowid;
    const macMlx = backend.run('mac-studio', 'mlx', 8092, 'running').lastInsertRowid;
    const gpuLlama = backend.run('gpu-box-1', 'llamacpp', 8097, 'running').lastInsertRowid;
    const model = db.prepare('INSERT INTO models (machine_id, backend_id, name, status, source) VALUES (?, ?, ?, ?, ?)');
    model.run('edge-node', edgeLlama, 'nomic-embed-text-v1.5-Q8_0', 'running', null);
    model.run('edge-node', edgeLlama, 'gemma-2-27b-it-UD-Q8_K_XL', 'running', null);
    model.run('edge-node', edgeLlama, 'gemma-2-9b-it-Q8_0', 'running', null);
    model.run('mac-studio', macMlx, 'mlx-community/Meta-Llama-3.1-8B-Instruct-4bit', 'running', null);
    model.run('mac-studio', null, 'gguf:Phi-3.5-mini-instruct', 'discovered', 'gguf');
    model.run('gpu-box-1', gpuLlama, 'gemma-2-27b-it-UD-Q8_K_XL', 'running', null);
    const instance = db.prepare(`
      INSERT INTO model_instances (machine_id, port, backend, endpoint, model_names, first_seen, last_seen, gone_at)
      VALUES (?, ?, 'llamacpp', ?, ?, '2026-01-29T11:00:00Z', '2026-01-29T11:00:00Z', ?)
    `);
    const serve = (machineId: string, port: number, name: string, goneAt: string | null = null) =>
      instance.run(machineId, port, `http://127.0.0.1:${port}`, JSON.stringify([name]), goneAt);
    serve('edge-node', 8081, 'nomic-embed-text-v1.5-Q8_0');
    serve('edge-node', 8096, 'gemma-2-27b-it-UD-Q8_K_XL');
    serve('edge-node', 8095, 'gemma-2-9b-it-Q8_0', '2026-01-29T10:00:00Z');
    serve('edge-node', 8098, 'gemma-2-9b-it-Q8_0');
    serve('gpu-box-1', 8099, 'gemma-2-27b-it-UD-Q8_K_XL');
    return listModels(db);
  };
  const find = (models: ReturnType<typeof listModels>, machineId: string, name: string) =>
    models.find(m => m.machineId === machineId && m.name === name);

  it('gives two llama.cpp servers on one machine their own ports', () => {
    const models = seeded();
    expect(find(models, 'edge-node', 'nomic-embed-text-v1.5-Q8_0')?.backendPort).toBe(8081);
    expect(find(models, 'edge-node', 'gemma-2-27b-it-UD-Q8_K_XL')?.backendPort).toBe(8096);
    expect(find(models, 'edge-node', 'nomic-embed-text-v1.5-Q8_0')?.backendType).toBe('llamacpp');
  });

  it('falls back to the backends port when no live instance serves the model', () => {
    const model = find(seeded(), 'mac-studio', 'mlx-community/Meta-Llama-3.1-8B-Instruct-4bit');
    expect(model).toMatchObject({ backendType: 'mlx', backendPort: 8092 });
  });

  it('ignores instances that are gone', () => {
    expect(find(seeded(), 'edge-node', 'gemma-2-9b-it-Q8_0')?.backendPort).toBe(8098);
  });

  it('resolves the same model name on two machines to each machine\'s own port', () => {
    const models = seeded();
    expect(find(models, 'edge-node', 'gemma-2-27b-it-UD-Q8_K_XL')?.backendPort).toBe(8096);
    expect(find(models, 'gpu-box-1', 'gemma-2-27b-it-UD-Q8_K_XL')?.backendPort).toBe(8099);
  });

  it('keeps a disk-only model at port 0 with backend type disk', () => {
    const model = find(seeded(), 'mac-studio', 'gguf:Phi-3.5-mini-instruct');
    expect(model).toMatchObject({ backendType: 'disk', backendPort: 0, status: 'discovered', source: 'gguf' });
  });

  it('carries the machine’s VPN address (curl host) and site tag (grouping)', () => {
    const db = new Database(':memory:');
    initSchema(db);
    const machine = db.prepare('INSERT INTO machines (id, name, ip, vpn_ip, site) VALUES (?, ?, ?, ?, ?)');
    machine.run('gpu-box-2', 'GPU Box 2', '127.0.0.1', '127.0.0.1', 'cloud');
    machine.run('edge-node', 'Edge Node', '10.0.0.116', '10.0.0.3', null);
    const model = db.prepare("INSERT INTO models (machine_id, name, status) VALUES (?, ?, 'running')");
    model.run('gpu-box-2', 'llama-3.3-70b');
    model.run('edge-node', 'gemma-2-27b-it-UD-Q8_K_XL');
    const models = listModels(db);
    expect(find(models, 'gpu-box-2', 'llama-3.3-70b')).toMatchObject({
      machineIp: '127.0.0.1', machineVpnIp: '127.0.0.1', machineSite: 'cloud',
    });
    const mac = find(models, 'edge-node', 'gemma-2-27b-it-UD-Q8_K_XL');
    expect(mac).toMatchObject({ machineIp: '10.0.0.116', machineVpnIp: '10.0.0.3' });
    expect(mac?.machineSite).toBeUndefined();
  });
});
