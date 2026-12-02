import type { MachineStatus, Metrics, ModelInstanceRow, ModelWithMachine } from '@fleetlight/shared';

import { dbTimestampToMs, fillSeries, keysWithData } from './chartSeries';
import type { IncidentRow } from './incidents/types';
import { byText, compareMachines } from './machineOrder';
import { siteLabel } from './site';

// Pure selection logic for the large-fleet views (Overview, System Load,
// Running models, Machines table). No React, no fetching: the UI passes in
// data it already has.

/** A fleet with MORE machines than this gets the compact views. */
export const COMPACT_FLEET_THRESHOLD = 6;
export const isCompactFleet = (count: number): boolean => count > COMPACT_FLEET_THRESHOLD;

/** The label for machines with no site tag. */
export const OTHER_SITE = 'Other';

/** Site labels A-Z, with "Other" (untagged) last. */
export const compareSites = (a: string, b: string): number =>
  a === b ? 0 : a === OTHER_SITE ? 1 : b === OTHER_SITE ? -1 : byText(a, b);

// --- Status and percentages ---------------------------------------------

export type FleetState = 'online' | 'lagging' | 'down';

/**
 * online = live; lagging = within grace; down = silent, down or offline. The
 * same split as lib/machineStatus.ts: live and lagging are status 'online',
 * silent and down are 'offline'. Silent means no metrics for 30 s to 2 min;
 * the heartbeat is the metrics push, so the agent may well be gone.
 */
export function fleetState(m: Pick<MachineStatus, 'status' | 'subStatus'>): FleetState {
  if (m.subStatus === 'lagging') return 'lagging';
  if (m.subStatus === 'down' || m.subStatus === 'silent') return 'down';
  if (m.subStatus === 'live') return 'online';
  return m.status === 'online' ? 'online' : 'down';
}

export function countByState(machines: ReadonlyArray<Pick<MachineStatus, 'status' | 'subStatus'>>): Record<FleetState, number> {
  const out: Record<FleetState, number> = { online: 0, lagging: 0, down: 0 };
  for (const m of machines) out[fleetState(m)]++;
  return out;
}

/**
 * The sidebar's status dot: green when live, amber when lagging or silent, red
 * when down. Reads subStatus first: a lagging machine is still status 'online'.
 */
export function statusDotClass(m: Pick<MachineStatus, 'status' | 'subStatus'>): 'fl-dot-service' | 'fl-dot-warn' | 'fl-dot-err' {
  if (m.subStatus === 'lagging' || m.subStatus === 'silent') return 'fl-dot-warn';
  if (m.subStatus === 'live') return 'fl-dot-service';
  if (m.subStatus === 'down') return 'fl-dot-err';
  return m.status === 'online' ? 'fl-dot-service' : 'fl-dot-err';
}

/**
 * An Overview tile's health: critical when offline or CPU/GPU at 90 % or more,
 * warn at 70 % or when the metrics are lagging. RAM is left out on purpose:
 * macOS unified memory always looks full (the OS uses free RAM as cache), and
 * Linux's used memory includes buff/cache.
 */
export function machineHealth(m: Pick<MachineStatus, 'status' | 'subStatus' | 'latestMetrics'>): 'ok' | 'warn' | 'critical' {
  if (m.status === 'offline') return 'critical';
  const load = m.latestMetrics ? Math.max(m.latestMetrics.cpuPercent, m.latestMetrics.gpuPercent ?? 0) : 0;
  if (load >= 90) return 'critical';
  if (load >= 70 || m.subStatus === 'lagging') return 'warn';
  return 'ok';
}

const pct = (used: number | null | undefined, total: number | null | undefined): number | null =>
  used == null || total == null || !(total > 0) ? null : (used / total) * 100;

export const diskPercent = (m?: Metrics): number | null => (m ? pct(m.diskUsedGb, m.diskTotalGb) : null);
export const vramPercent = (m?: Metrics): number | null => (m ? pct(m.gpuMemUsedGb, m.gpuMemTotalGb) : null);
export const ramPercent = (m?: Metrics): number | null => (m ? pct(m.ramUsedGb, m.ramTotalGb) : null);

// --- Needs attention -----------------------------------------------------

export interface AttentionItem {
  machineId: string;
  name: string;
  reason: string;
  severity: 'critical' | 'warn';
}

/** A machine needs attention at or above these (percent); the Machines table colours its meters by them too. */
export const DISK_LIMIT = 90;
export const VRAM_LIMIT = 95;
export const RAM_LIMIT = 95;
/** CPU and GPU meters (Machines table, Overview tiles) turn red at or above this percent. */
export const BUSY_LIMIT = 90;
const round = (n: number) => Math.round(n);

/**
 * Machines that need a look, worst first (down > lagging > open critical
 * incident > disk >= 90 % > VRAM >= 95 % > RAM >= 95 %), each listed once with
 * its worst reason, at most `max`. Ties keep the fleet-wide machine order.
 */
export function needsAttention(machines: readonly MachineStatus[], incidents: readonly IncidentRow[], max = 5): AttentionItem[] {
  const critical = new Set(incidents.filter(i => i.resolvedAt == null && i.incident.severity === 'critical').map(i => i.machineId));
  const ranked: { rank: number; item: AttentionItem; m: MachineStatus }[] = [];

  for (const m of machines) {
    const lm = m.latestMetrics;
    const state = fleetState(m);
    const disk = diskPercent(lm), vram = vramPercent(lm), ram = ramPercent(lm);
    let rank: number, reason: string, severity: AttentionItem['severity'];
    if (state === 'down') { rank = 0; severity = 'critical'; reason = m.subStatus === 'silent' ? 'No metrics for 30 s' : 'Down'; }
    else if (state === 'lagging') { rank = 1; severity = 'warn'; reason = 'Lagging'; }
    else if (critical.has(m.id)) { rank = 2; severity = 'critical'; reason = 'Open critical incident'; }
    else if (disk != null && disk >= DISK_LIMIT) { rank = 3; severity = 'warn'; reason = `Disk ${round(disk)}% full`; }
    else if (vram != null && vram >= VRAM_LIMIT) { rank = 4; severity = 'warn'; reason = `VRAM ${round(vram)}% used`; }
    else if (ram != null && ram >= RAM_LIMIT) { rank = 5; severity = 'warn'; reason = `RAM ${round(ram)}% used`; }
    else continue;
    ranked.push({ rank, item: { machineId: m.id, name: m.name, reason, severity }, m });
  }

  ranked.sort((a, b) => a.rank - b.rank || compareMachines(a.m, b.m));
  return ranked.slice(0, Math.max(0, max)).map(r => r.item);
}

// --- Tiles by site -------------------------------------------------------

export interface Tile {
  id: string;
  name: string;
  state: FleetState;
  /** Latest CPU %, or null without metrics. */
  cpu: number | null;
  /** Latest GPU %, or null (no GPU, or no metrics). */
  gpu: number | null;
}

export interface SiteTiles { site: string; machines: Tile[] }

/** Tiles grouped by site tag, sites A-Z with "Other" (untagged) last, machines by name. */
export function groupTilesBySite(machines: readonly MachineStatus[]): SiteTiles[] {
  const bySite = new Map<string, MachineStatus[]>();
  for (const m of machines) {
    const key = siteLabel(m.site) ?? OTHER_SITE;
    const list = bySite.get(key);
    if (list) list.push(m); else bySite.set(key, [m]);
  }
  const sites = [...bySite.keys()].sort(compareSites);
  return sites.map(site => ({
    site,
    machines: [...bySite.get(site)!].sort(compareMachines).map(m => ({
      id: m.id,
      name: m.name,
      state: fleetState(m),
      cpu: m.latestMetrics?.cpuPercent ?? null,
      gpu: m.latestMetrics?.gpuPercent ?? null,
    })),
  }));
}

// --- Fleet load ----------------------------------------------------------

export interface SeriesPoint { time: string; cpu: number | null; gpu: number | null }
export interface MachineSeries { machineId: string; name: string; points: SeriesPoint[] }

export interface LoadStat { avg: number; max: number }
export interface FleetLoadPoint { time: string; cpu: LoadStat | null; gpu: LoadStat | null }
export interface TopMachine extends MachineSeries { meanCpu: number }

/** Samples per machine that count as "recent" when ranking the busiest. */
const RECENT_SAMPLES = 6;

const stat = (xs: number[]): LoadStat | null =>
  xs.length === 0 ? null : { avg: xs.reduce((a, b) => a + b, 0) / xs.length, max: Math.max(...xs) };

export function fleetLoad(series: readonly MachineSeries[], mode: 'aggregate', n?: number): FleetLoadPoint[];
export function fleetLoad(series: readonly MachineSeries[], mode: 'top', n?: number): TopMachine[];
export function fleetLoad(series: readonly MachineSeries[], mode: 'aggregate' | 'top', n?: number): FleetLoadPoint[] | TopMachine[];
/**
 * 'aggregate': avg and max across machines per timestamp, for CPU and GPU
 * (null GPU samples are skipped; gpu is null when nobody reported one). Times
 * keep their first-seen order.
 * 'top': the n (default 5) busiest machines by mean CPU over their last
 * samples; machines without CPU samples are left out; ties by name.
 */
export function fleetLoad(series: readonly MachineSeries[], mode: 'aggregate' | 'top', n = 5): FleetLoadPoint[] | TopMachine[] {
  if (mode === 'aggregate') {
    const cpu = new Map<string, number[]>();
    const gpu = new Map<string, number[]>();
    for (const s of series) {
      for (const p of s.points) {
        if (!cpu.has(p.time)) { cpu.set(p.time, []); gpu.set(p.time, []); }
        if (p.cpu != null) cpu.get(p.time)!.push(p.cpu);
        if (p.gpu != null) gpu.get(p.time)!.push(p.gpu);
      }
    }
    return [...cpu.keys()]
      .map(time => ({ time, cpu: stat(cpu.get(time)!), gpu: stat(gpu.get(time)!) }))
      .filter(p => p.cpu != null || p.gpu != null);
  }
  const scored: TopMachine[] = [];
  for (const s of series) {
    const recent = s.points.map(p => p.cpu).filter((v): v is number => v != null).slice(-RECENT_SAMPLES);
    if (recent.length === 0) continue;
    scored.push({ ...s, meanCpu: recent.reduce((a, b) => a + b, 0) / recent.length });
  }
  return scored.sort((a, b) => b.meanCpu - a.meanCpu || byText(a.name, b.name)).slice(0, Math.max(0, n));
}

// --- Running models by model --------------------------------------------

export interface ModelPlacement { id: string; name: string; port: number }
export interface ModelGroup { model: string; machines: ModelPlacement[] }

/** What groupModelsByModel reads from an instance row. */
export type ModelInstanceLike = Pick<ModelInstanceRow, 'machineId' | 'machineName' | 'port' | 'modelNames' | 'loadedModelNames'>;

/** One group per model name: where it runs, most machines first, then name. */
export function groupModelsByModel(instances: readonly ModelInstanceLike[]): ModelGroup[] {
  const groups = new Map<string, Map<string, ModelPlacement>>();
  for (const inst of instances) {
    for (const model of inst.loadedModelNames ?? inst.modelNames) {
      let where = groups.get(model);
      if (!where) { where = new Map(); groups.set(model, where); }
      where.set(`${inst.machineId}:${inst.port}`, { id: inst.machineId, name: inst.machineName, port: inst.port });
    }
  }
  return [...groups.entries()]
    .map(([model, where]) => ({
      model,
      machines: [...where.values()].sort((a, b) => compareMachines(a, b) || a.port - b.port),
    }))
    .sort((a, b) => b.machines.length - a.machines.length || byText(a.model, b.model));
}

// --- Overview wiring (S2) -------------------------------------------------

/** The Overview's "Needs attention" list shows at most this many machines. */
export const ATTENTION_LIMIT = 5;

export interface CompactOverview {
  /** The worst machines, at most `max`. */
  attention: AttentionItem[];
  /** Machines that also need attention but did not fit in the list. */
  moreAttention: number;
  /** Every machine not in `attention`, by site, so each machine shows once. */
  tiles: SiteTiles[];
}

/** The compact Overview: the attention list, and tiles for everything else. */
export function compactOverview(machines: readonly MachineStatus[], incidents: readonly IncidentRow[], max = ATTENTION_LIMIT): CompactOverview {
  const all = needsAttention(machines, incidents, Number.POSITIVE_INFINITY);
  const attention = all.slice(0, Math.max(0, max));
  const listed = new Set(attention.map(a => a.machineId));
  return {
    attention,
    moreAttention: all.length - attention.length,
    tiles: groupTilesBySite(machines.filter(m => !listed.has(m.id))),
  };
}

/** A System Load point: `{ time: 'HH:MM:SS', '<name> CPU': n, '<name> GPU': n }`. */
export type LoadChartRow = { time: string } & Record<string, unknown>;

/**
 * The adapter from the Overview's System Load points to fleetLoad's input.
 * The page's points are sparse (a point carries only the machines that
 * reported at that moment), so this puts every machine on ONE shared time
 * grid: the page's own sample times, in the page's order. trimToWindow has
 * already ordered them by real time, so a window across midnight stays in
 * order; nothing here sorts the strings. Rows with the same time merge (later
 * values win). A machine's gaps carry its last sample forward and its first
 * one back, as the per-machine chart does (fillSeries), so every series has a
 * value at every grid time and avg/max compare the same machines throughout.
 * Machines with no sample in the window are left out.
 */
export function machineSeriesFromChart(rows: readonly LoadChartRow[], machines: ReadonlyArray<Pick<MachineStatus, 'id' | 'name'>>): MachineSeries[] {
  const merged = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    const at = merged.get(row.time);
    if (at) Object.assign(at, row); else merged.set(row.time, { ...row });
  }
  const grid = [...merged.keys()];
  const gridRows = [...merged.values()];
  const keys = keysWithData(gridRows, machines.flatMap(m => [`${m.name} CPU`, `${m.name} GPU`]));
  const present = new Set(keys);
  const filled = fillSeries(gridRows, keys);
  const out: MachineSeries[] = [];
  for (const m of machines) {
    const cpuKey = `${m.name} CPU`, gpuKey = `${m.name} GPU`;
    if (!present.has(cpuKey) && !present.has(gpuKey)) continue;
    out.push({
      machineId: m.id,
      name: m.name,
      points: grid.map((time, i) => ({ time, cpu: filled[i][cpuKey] ?? null, gpu: filled[i][gpuKey] ?? null })),
    });
  }
  return out;
}

/** What the running-models view reads from a /api/models row. */
export type RunningModelLike = Pick<ModelWithMachine, 'machineId' | 'machineName' | 'name' | 'displayName' | 'backendPort'>;

export interface RunningModelGroup<T extends RunningModelLike> extends ModelGroup {
  /** Distinct machines (a model can run on two ports of one machine). */
  machineCount: number;
  /** The first row for this model, for its label, badges and copy actions. */
  sample: T;
}

/** Running models (from /api/models) grouped by model, via groupModelsByModel. */
export function groupRunningByModel<T extends RunningModelLike>(models: readonly T[]): RunningModelGroup<T>[] {
  const sample = new Map<string, T>();
  for (const m of models) if (!sample.has(m.name)) sample.set(m.name, m);
  return groupModelsByModel(models.map(m => ({ machineId: m.machineId, machineName: m.machineName, port: m.backendPort, modelNames: [m.name] })))
    .map(g => ({ ...g, machineCount: new Set(g.machines.map(p => p.id)).size, sample: sample.get(g.model)! }));
}

export interface MachineOption { id: string; name: string }

/** The machines that run models, once each, in the fleet-wide order. */
export function machineOptions(models: ReadonlyArray<Pick<ModelWithMachine, 'machineId' | 'machineName'>>): MachineOption[] {
  const byId = new Map<string, MachineOption>();
  for (const m of models) if (!byId.has(m.machineId)) byId.set(m.machineId, { id: m.machineId, name: m.machineName });
  return [...byId.values()].sort(compareMachines);
}

/** Every machine as a filter option (the Services page), in the fleet-wide order. */
export function fleetMachineOptions(machines: ReadonlyArray<Pick<MachineStatus, 'id' | 'name'>>): MachineOption[] {
  return machines.map(m => ({ id: m.id, name: m.name })).sort(compareMachines);
}

/** Up to this many machines get filter chips; more get a searchable dropdown. */
export const MACHINE_CHIP_LIMIT = 5;
export const wantsMachineDropdown = (machineCount: number): boolean => machineCount > MACHINE_CHIP_LIMIT;

/** Options whose name contains the query, ignoring case and outer spaces. */
export function searchMachineOptions(options: readonly MachineOption[], query: string): MachineOption[] {
  const q = query.trim().toLowerCase();
  return q ? options.filter(o => o.name.toLowerCase().includes(q)) : [...options];
}

/** The running-models list shows this many models until "Show all". */
export const MODEL_LIST_LIMIT = 10;

/** The groups to show: those on `machineId` (all when unset), the first `limit` unless `showAll`. */
export function visibleModelGroups<G extends { machines: ReadonlyArray<{ id: string }> }>(
  groups: readonly G[],
  opts: { machineId?: string | null; limit?: number; showAll?: boolean },
): { shown: G[]; total: number; hidden: number } {
  const matching = opts.machineId ? groups.filter(g => g.machines.some(p => p.id === opts.machineId)) : [...groups];
  const shown = opts.showAll ? matching : matching.slice(0, Math.max(0, opts.limit ?? MODEL_LIST_LIMIT));
  return { shown, total: matching.length, hidden: matching.length - shown.length };
}

// --- Machines table ------------------------------------------------------

export type SortKey = 'status' | 'name' | 'site' | 'cpu' | 'gpu' | 'ram' | 'vram' | 'disk' | 'models' | 'lastSeen';

export interface TableQuery {
  sort: SortKey;
  dir: 'asc' | 'desc';
  /** 'online' | 'lagging' | 'down'; any other value matches nothing. */
  status?: string;
  /** A site tag, or "Other" for untagged machines. */
  site?: string;
  /** A backend type, e.g. 'vllm'. */
  backend?: string;
  /** Free text, matched against name and site. */
  q?: string;
}

const STATE_RANK: Record<FleetState, number> = { down: 0, lagging: 1, online: 2 };

export interface TableOptions {
  /** Models running on a machine (from /api/models), or null while unknown. Without it, `models` sorts by modelCount. */
  runningModels?: (machineId: string) => number | null;
}

function sortValue(m: MachineStatus, key: SortKey, opts: TableOptions): number | string | null {
  const lm = m.latestMetrics;
  switch (key) {
    case 'status': return STATE_RANK[fleetState(m)];
    case 'name': return m.name;
    case 'site': return siteLabel(m.site);
    case 'cpu': return lm?.cpuPercent ?? null;
    case 'gpu': return lm?.gpuPercent ?? null;
    case 'ram': return ramPercent(lm);
    case 'vram': return vramPercent(lm);
    case 'disk': return diskPercent(lm);
    case 'models': return opts.runningModels ? opts.runningModels(m.id) : m.modelCount;
    case 'lastSeen': return dbTimestampToMs(m.lastSeen);
  }
}

/**
 * Filter then stable-sort. Missing values (no GPU, no metrics) always sort
 * last, in both directions. Does not mutate `rows`.
 */
export function sortAndFilterMachines(rows: readonly MachineStatus[], query: TableQuery, opts: TableOptions = {}): MachineStatus[] {
  const q = query.q?.trim().toLowerCase() ?? '';
  const filtered = rows.filter(m => {
    if (query.status && fleetState(m) !== query.status) return false;
    if (query.site && (siteLabel(m.site) ?? OTHER_SITE) !== query.site) return false;
    if (query.backend && !m.backends.some(b => b.type === query.backend)) return false;
    if (q && !m.name.toLowerCase().includes(q) && !(siteLabel(m.site) ?? '').toLowerCase().includes(q)) return false;
    return true;
  });
  const sign = query.dir === 'desc' ? -1 : 1;
  return filtered
    .map((m, i) => ({ m, i, v: sortValue(m, query.sort, opts) }))
    .sort((a, b) => {
      if (a.v == null || b.v == null) return a.v == null && b.v == null ? a.i - b.i : a.v == null ? 1 : -1;
      const c = typeof a.v === 'string' || typeof b.v === 'string' ? byText(String(a.v), String(b.v)) : a.v - b.v;
      return c * sign || a.i - b.i;
    })
    .map(x => x.m);
}

// --- Machines table: URL query, filters, sparklines (S3) ------------------

export const TABLE_SORT_KEYS: readonly SortKey[] = ['status', 'name', 'site', 'cpu', 'gpu', 'ram', 'vram', 'disk', 'models', 'lastSeen'];
export const FLEET_STATES: readonly FleetState[] = ['online', 'lagging', 'down'];

/** The table's order with nothing in the URL: worst state first, then by name. */
export const DEFAULT_TABLE_SORT: SortKey = 'status';

const NUMERIC_KEYS: ReadonlySet<SortKey> = new Set(['cpu', 'gpu', 'ram', 'vram', 'disk', 'models']);

/**
 * The direction a column takes when first clicked: numbers biggest first;
 * status, name and site A-Z (status ascending is worst first); last seen
 * ascending, so the machine heard from longest ago leads.
 */
export const defaultSortDir = (sort: SortKey): 'asc' | 'desc' => (NUMERIC_KEYS.has(sort) ? 'desc' : 'asc');

const isSortKey = (v: string | null): v is SortKey => v != null && (TABLE_SORT_KEYS as readonly string[]).includes(v);
const isFleetState = (v: string | null): v is FleetState => v != null && (FLEET_STATES as readonly string[]).includes(v);

/**
 * The Machines table's query from the URL (?status=&site=&backend=&q=&sort=&dir=).
 * Unknown status, sort and dir values are dropped for the defaults, so a stale
 * or mistyped link still shows a table; site, backend and q are kept as given
 * (trimmed): a site with no machines is an empty result, not an error.
 */
export function parseTableQuery(params: { get(name: string): string | null }): TableQuery {
  const text = (name: string) => params.get(name)?.trim() || undefined;
  const rawSort = params.get('sort');
  const sort = isSortKey(rawSort) ? rawSort : DEFAULT_TABLE_SORT;
  const rawDir = params.get('dir');
  const dir = rawDir === 'asc' || rawDir === 'desc' ? rawDir : defaultSortDir(sort);
  const status = params.get('status');
  const out: TableQuery = { sort, dir };
  if (isFleetState(status)) out.status = status;
  const site = text('site'), backend = text('backend'), q = text('q');
  if (site) out.site = site;
  if (backend) out.backend = backend;
  if (q) out.q = q;
  return out;
}

/** The URL query for a table query, defaults left out, in a fixed order. */
export function tableQueryString(query: TableQuery): string {
  const p = new URLSearchParams();
  if (query.status) p.set('status', query.status);
  if (query.site?.trim()) p.set('site', query.site.trim());
  if (query.backend?.trim()) p.set('backend', query.backend.trim());
  if (query.q?.trim()) p.set('q', query.q.trim());
  if (query.sort !== DEFAULT_TABLE_SORT) p.set('sort', query.sort);
  if (query.dir !== defaultSortDir(query.sort)) p.set('dir', query.dir);
  return p.toString();
}

/** A click on a column header: the sorted column flips; another starts at its default direction. */
export function toggleSort(current: Pick<TableQuery, 'sort' | 'dir'>, key: SortKey): Pick<TableQuery, 'sort' | 'dir'> {
  if (current.sort === key) return { sort: key, dir: current.dir === 'asc' ? 'desc' : 'asc' };
  return { sort: key, dir: defaultSortDir(key) };
}

/** True when the query narrows the rows (sorting alone does not). */
export const hasTableFilters = (q: TableQuery): boolean => !!(q.status || q.site?.trim() || q.backend?.trim() || q.q?.trim());

/** The site and backend filter choices: sites A-Z with "Other" (untagged) last, backend types A-Z. */
export function tableFilterOptions(machines: readonly MachineStatus[]): { sites: string[]; backends: string[] } {
  const sites = new Set<string>();
  const backends = new Set<string>();
  for (const m of machines) {
    sites.add(siteLabel(m.site) ?? OTHER_SITE);
    for (const b of m.backends) backends.add(b.type);
  }
  return {
    sites: [...sites].sort(compareSites),
    backends: [...backends].sort(byText),
  };
}

/**
 * Each machine's CPU samples, oldest first, from /api/metrics/recent rows
 * (`{ time, '<name> CPU': n }`, already in time order), for the table's
 * sparklines. Only real samples: a machine that stops reporting has a line
 * that stops, not one carried flat. At most `max` (the newest) per machine;
 * machines with no sample are left out.
 */
export function cpuHistory(rows: readonly LoadChartRow[], machines: ReadonlyArray<Pick<MachineStatus, 'id' | 'name'>>, max = 120): Map<string, number[]> {
  const out = new Map<string, number[]>();
  for (const m of machines) {
    const key = `${m.name} CPU`;
    const values: number[] = [];
    for (const row of rows) {
      const v = row[key];
      if (typeof v === 'number' && Number.isFinite(v)) values.push(v);
    }
    if (values.length > 0) out.set(m.id, values.slice(-Math.max(1, max)));
  }
  return out;
}
