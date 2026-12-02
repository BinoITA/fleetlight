// The one order every machine list uses (Overview strip + cards, running
// models, sidebar agents, Machines page): by name, then id. The API returns
// SQL `ORDER BY name`, which is byte order — every capital before every
// lowercase letter — so lists re-sort here. Views that group by site
// (lib/site.ts) group after sorting, so each section keeps this order.

type MachineKey = { id: string; name: string };

// Numeric, so "#2" sorts before "#10". localeCompare weighs letters before
// case (case only breaks a tie), so "edge node" sits among the "Edge …"
// boxes instead of after every capitalised name as in byte order.
export const byText = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

export function compareMachines(a: MachineKey, b: MachineKey): number {
  return byText(a.name, b.name) || a.id.localeCompare(b.id);
}

export const sortMachines = <T extends MachineKey>(machines: T[]): T[] => [...machines].sort(compareMachines);
