import type { Backend } from '@fleetlight/shared';
import { detectModelInstances } from './instances.js';

// Project the unified instance list down to the Backend[] shape for the
// dashboard's `backends` table. One row per (backend-type, port).
//
// This is an identity projection: BackendType includes the
// full instance-backend enum, and the backends table is what /api/models
// joins against for each model's backend label — down-mapping here is why
// MLX servers used to show up as "vllm" everywhere.
//
// The instance layer maintains its own ~4s cache, so we re-derive on every call.
export async function detectBackends(): Promise<Omit<Backend, 'id' | 'machineId'>[]> {
  const instances = await detectModelInstances();

  const seen = new Set<string>();
  const out: Omit<Backend, 'id' | 'machineId'>[] = [];
  const now = new Date().toISOString();
  for (const inst of instances) {
    const key = `${inst.backend}:${inst.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ type: inst.backend, port: inst.port, status: 'running', lastSeen: now });
  }
  return out;
}
