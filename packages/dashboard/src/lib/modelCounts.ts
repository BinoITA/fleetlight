import type { Model } from '@fleetlight/shared';

// Per-machine model counts for the Overview's machine cards, from the same
// /api/models list as the RUNNING NOW and ON DISK tiles above them, so the
// cards add up to the tiles. The machine's own `modelCount` doesn't: it counts
// every models row — served names, Ollama / LM Studio catalog entries
// ('available') and disk-scan files — so a running GGUF counted twice, and
// the cards' "on disk" summed to TOTAL MODELS instead.

/** "On disk" everywhere in the UI (ON DISK tile, StatusBadge): a disk-scan entry. */
export const isOnDisk = (m: Pick<Model, 'status'>): boolean => m.status === 'discovered';

export interface MachineModelCounts {
  running: number;
  onDisk: number;
}

export function modelCountsByMachine(models: Pick<Model, 'machineId' | 'status'>[]): (machineId: string) => MachineModelCounts {
  const byMachine = new Map<string, MachineModelCounts>();
  for (const m of models) {
    const counts = byMachine.get(m.machineId) ?? { running: 0, onDisk: 0 };
    if (m.status === 'running') counts.running++;
    else if (isOnDisk(m)) counts.onDisk++;
    byMachine.set(m.machineId, counts);
  }
  return machineId => byMachine.get(machineId) ?? { running: 0, onDisk: 0 };
}
