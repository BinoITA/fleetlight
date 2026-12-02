import type { ModelWithMachine } from '@fleetlight/shared';

import { byText, compareMachines } from './machineOrder';
import { siteLabel } from './site';

// Shapes the Overview's RUNNING MODELS card: one group per machine, in the
// fleet-wide machine order whatever order /api/models returns them in, each
// carrying its machine's site tag so the card can group by site.

type RunningModel = Pick<ModelWithMachine, 'machineId' | 'machineName' | 'machineSite' | 'name' | 'displayName'>;

export interface RunningModelGroup<T extends RunningModel = ModelWithMachine> {
  machineId: string;
  machineName: string;
  /** The machine's site tag, or null when it has none. */
  site: string | null;
  models: T[];
}

// A quant tag at the end of a GGUF / MLX / HF name: llama.cpp types (Q4_K_M,
// IQ4_XS, with Unsloth's UD- prefix), float weights (F16, BF16, FP8), MLX
// bit-widths (4bit) and AWQ. Lazy base, so "UD-Q8_K_XL" wins over "Q8_K_XL".
const QUANT_SUFFIX = /^(.+?)[-._]((?:UD-)?(?:I?Q\d+(?:_[A-Z0-9]+)*|B?F(?:16|32)|FP\d+|\d+bit|AWQ))$/i;

/** Display parts of a model name: the base to read and the quant tag, if any. */
export function splitModelLabel(name: string): { base: string; quant: string | null } {
  // "mlx-community/Meta-Llama-3.1-8B-Instruct-4bit" → the repo name; the org is noise here.
  const repo = name.slice(name.lastIndexOf('/') + 1) || name;
  const match = QUANT_SUFFIX.exec(repo);
  return match ? { base: match[1], quant: match[2] } : { base: repo, quant: null };
}

const labelOf = (m: RunningModel) => m.displayName || m.name;

export function groupRunningModels<T extends RunningModel>(models: T[]): RunningModelGroup<T>[] {
  const byMachine = new Map<string, RunningModelGroup<T>>();
  for (const m of models) {
    let group = byMachine.get(m.machineId);
    if (!group) {
      group = { machineId: m.machineId, machineName: m.machineName, site: siteLabel(m.machineSite), models: [] };
      byMachine.set(m.machineId, group);
    }
    group.models.push(m);
  }

  const groups = Array.from(byMachine.values());
  for (const g of groups) {
    // Numeric, so "Qwen3-8B" sorts before "Qwen3-14B".
    g.models.sort((a, b) =>
      byText(splitModelLabel(labelOf(a)).base, splitModelLabel(labelOf(b)).base) || byText(labelOf(a), labelOf(b)));
  }
  // The fleet-wide machine order (lib/machineOrder.ts), as on the machine cards.
  return groups.sort((a, b) =>
    compareMachines({ id: a.machineId, name: a.machineName }, { id: b.machineId, name: b.machineName }));
}
