import { describe, it, expect } from 'vitest';
import type { MachineStatus, Metrics, ModelInstanceRow } from '@fleetlight/shared';
import type { IncidentRow } from '../incidents/types';
import {
  COMPACT_FLEET_THRESHOLD, isCompactFleet, fleetState, countByState, diskPercent, vramPercent, ramPercent,
  needsAttention, groupTilesBySite, fleetLoad, groupModelsByModel, sortAndFilterMachines,
  ATTENTION_LIMIT, compactOverview, machineSeriesFromChart, groupRunningByModel, machineOptions,
  MACHINE_CHIP_LIMIT, wantsMachineDropdown, searchMachineOptions, MODEL_LIST_LIMIT, visibleModelGroups,
  DEFAULT_TABLE_SORT, defaultSortDir, parseTableQuery, tableQueryString, toggleSort, hasTableFilters,
  tableFilterOptions, cpuHistory, compareSites, OTHER_SITE, fleetMachineOptions, BUSY_LIMIT,
  statusDotClass, machineHealth, type MachineSeries,
} from '../fleetView';

const metrics = (id: string, o: Partial<Metrics> = {}): Metrics => ({
  machineId: id, cpuPercent: 20, gpuPercent: 10, ramUsedGb: 16, ramTotalGb: 64,
  diskUsedGb: 100, diskTotalGb: 1000, gpuTempC: null, cpuTempC: null, gpuMemUsedGb: 10, gpuMemTotalGb: 96,
  netInBytes: 0, netOutBytes: 0, timestamp: '2026-11-19 10:00:00', ...o,
});
const mach = (name: string, o: Partial<MachineStatus> = {}, m: Partial<Metrics> | null = {}): MachineStatus => ({
  id: name, name, ip: '192.0.2.1', port: 3101, createdAt: '2026-11-01 00:00:00',
  status: 'online', subStatus: 'live', backends: [], modelCount: 0,
  latestMetrics: m === null ? undefined : metrics(name, m), ...o,
});
const incident = (machineId: string, severity: 'critical' | 'warn', resolvedAt: string | null = null): IncidentRow => ({
  id: 1, machineId, machineName: machineId, source: 'agent', firstSeenAt: '', lastSeenAt: '', resolvedAt,
  incident: { key: 'k', playbook: 'zombie', severity, title: 't', summary: 's', since: '', evidence: [], fixes: [] },
});

describe('isCompactFleet', () => {
  it('switches only above the threshold', () => {
    expect(COMPACT_FLEET_THRESHOLD).toBe(6);
    expect(isCompactFleet(0)).toBe(false);
    expect(isCompactFleet(6)).toBe(false);
    expect(isCompactFleet(7)).toBe(true);
  });
});

describe('fleetState / countByState', () => {
  it('maps sub-statuses', () => {
    expect(fleetState(mach('a'))).toBe('online');
    expect(fleetState(mach('a', { subStatus: 'lagging' }))).toBe('lagging');
    expect(fleetState(mach('a', { status: 'offline', subStatus: 'silent' }))).toBe('down');
    expect(fleetState(mach('a', { status: 'offline', subStatus: 'down' }))).toBe('down');
    expect(fleetState(mach('a', { status: 'offline', subStatus: undefined }))).toBe('down');
    expect(fleetState(mach('a', { subStatus: undefined }))).toBe('online');
  });
  it('counts, including an empty fleet', () => {
    expect(countByState([])).toEqual({ online: 0, lagging: 0, down: 0 });
    expect(countByState([mach('a'), mach('b', { subStatus: 'lagging' }), mach('c', { status: 'offline', subStatus: 'down' })]))
      .toEqual({ online: 1, lagging: 1, down: 1 });
  });
});

describe('statusDotClass (sidebar) / machineHealth (Overview tiles)', () => {
  // A lagging machine is still status 'online' (app/api/state/stream): it must
  // not get the green dot that live machines get.
  it('gives a lagging machine the amber dot, not the green one', () => {
    expect(statusDotClass(mach('a', { subStatus: 'lagging' }))).toBe('fl-dot-warn');
    expect(statusDotClass(mach('a', { status: 'offline', subStatus: 'silent' }))).toBe('fl-dot-warn');
  });
  it('keeps green for live and red for down', () => {
    expect(statusDotClass(mach('a'))).toBe('fl-dot-service');
    expect(statusDotClass(mach('a', { status: 'offline', subStatus: 'down' }))).toBe('fl-dot-err');
    expect(statusDotClass(mach('a', { subStatus: undefined }))).toBe('fl-dot-service');
    expect(statusDotClass(mach('a', { status: 'offline', subStatus: undefined }))).toBe('fl-dot-err');
  });
  it('marks a lagging tile as warn unless its load is already worse', () => {
    expect(machineHealth(mach('a', { subStatus: 'lagging' }))).toBe('warn');
    expect(machineHealth(mach('a', { subStatus: 'lagging' }, { cpuPercent: 95 }))).toBe('critical');
  });
  it('keeps the load and offline rules', () => {
    expect(machineHealth(mach('a'))).toBe('ok');
    expect(machineHealth(mach('a', {}, { cpuPercent: 75 }))).toBe('warn');
    expect(machineHealth(mach('a', {}, { gpuPercent: 92 }))).toBe('critical');
    expect(machineHealth(mach('a', { status: 'offline', subStatus: 'down' }))).toBe('critical');
    expect(machineHealth(mach('a', {}, null))).toBe('ok');
  });
});

describe('percent helpers', () => {
  it('derive percentages and return null when unknown', () => {
    expect(diskPercent(metrics('a', { diskUsedGb: 900, diskTotalGb: 1000 }))).toBe(90);
    expect(diskPercent(metrics('a', { diskUsedGb: null }))).toBeNull();
    expect(diskPercent(metrics('a', { diskTotalGb: 0 }))).toBeNull();
    expect(vramPercent(metrics('a', { gpuMemUsedGb: 48, gpuMemTotalGb: 96 }))).toBe(50);
    expect(vramPercent(metrics('a', { gpuMemUsedGb: null, gpuMemTotalGb: null }))).toBeNull();
    expect(vramPercent(metrics('a', { gpuMemUsedGb: undefined, gpuMemTotalGb: undefined }))).toBeNull();
    expect(ramPercent(metrics('a', { ramUsedGb: 32, ramTotalGb: 64 }))).toBe(50);
    expect(ramPercent(undefined)).toBeNull();
  });
});

describe('needsAttention', () => {
  it('returns nothing for empty or healthy input', () => {
    expect(needsAttention([], [])).toEqual([]);
    expect(needsAttention([mach('gpu-box-1')], [])).toEqual([]);
  });

  it('ranks down > lagging > critical incident > disk > VRAM > RAM', () => {
    const machines = [
      mach('ram', {}, { ramUsedGb: 62, ramTotalGb: 64 }),
      mach('vram', {}, { gpuMemUsedGb: 92, gpuMemTotalGb: 96 }),
      mach('disk', {}, { diskUsedGb: 950, diskTotalGb: 1000 }),
      mach('inc'),
      mach('lag', { subStatus: 'lagging' }),
      mach('down', { status: 'offline', subStatus: 'down' }),
    ];
    const out = needsAttention(machines, [incident('inc', 'critical')], 10);
    expect(out.map(i => i.machineId)).toEqual(['down', 'lag', 'inc', 'disk', 'vram', 'ram']);
    expect(out[0]).toMatchObject({ name: 'down', severity: 'critical' });
    expect(out[1].severity).toBe('warn');
    expect(out[2].severity).toBe('critical');
    expect(out.every(i => i.reason.length > 0)).toBe(true);
  });

  it('lists a machine once, with its worst reason', () => {
    const m = mach('gpu-box-1', { status: 'offline', subStatus: 'down' }, { diskUsedGb: 990, diskTotalGb: 1000 });
    const out = needsAttention([m], [incident('gpu-box-1', 'critical')]);
    expect(out).toHaveLength(1);
    expect(out[0].reason).toMatch(/down/i);
  });

  it('ignores resolved and non-critical incidents', () => {
    expect(needsAttention([mach('a'), mach('b')], [incident('a', 'warn'), incident('b', 'critical', '2026-11-19 09:00:00')])).toEqual([]);
  });

  it('caps the list, keeping the worst', () => {
    const machines = Array.from({ length: 8 }, (_, i) => mach(`edge-${i + 1}`, { status: 'offline', subStatus: 'down' }));
    expect(needsAttention(machines, [])).toHaveLength(5);
    expect(needsAttention(machines, [], 3)).toHaveLength(3);
    const mixed = [...Array.from({ length: 6 }, (_, i) => mach(`ram-${i}`, {}, { ramUsedGb: 63, ramTotalGb: 64 })), mach('down', { status: 'offline', subStatus: 'down' })];
    expect(needsAttention(mixed, [])[0].machineId).toBe('down');
  });

  it('handles a null GPU and missing metrics without crashing', () => {
    const mac = mach('mac-studio-1', {}, { gpuPercent: null, gpuMemUsedGb: null, gpuMemTotalGb: null });
    expect(needsAttention([mac, mach('noMetrics', {}, null)], [])).toEqual([]);
  });

  it('reports all-offline fleets', () => {
    const out = needsAttention([mach('a', { status: 'offline', subStatus: 'down' }, null), mach('b', { status: 'offline', subStatus: 'silent' })], []);
    expect(out.map(i => i.machineId)).toEqual(['a', 'b']);
  });

  it('says only what a silent machine shows: no metrics, not that its agent is alive', () => {
    const [item] = needsAttention([mach('b', { status: 'offline', subStatus: 'silent' })], []);
    expect(item).toMatchObject({ severity: 'critical', reason: 'No metrics for 30 s' });
    expect(item.reason).not.toMatch(/alive|heartbeat/i);
  });

  it('uses the thresholds exactly (>= 90, 95, 95)', () => {
    expect(needsAttention([mach('a', {}, { diskUsedGb: 899, diskTotalGb: 1000 })], [])).toEqual([]);
    expect(needsAttention([mach('a', {}, { diskUsedGb: 900, diskTotalGb: 1000 })], [])).toHaveLength(1);
    expect(needsAttention([mach('a', {}, { gpuMemUsedGb: 94, gpuMemTotalGb: 100 })], [])).toEqual([]);
    expect(needsAttention([mach('a', {}, { gpuMemUsedGb: 95, gpuMemTotalGb: 100 })], [])).toHaveLength(1);
    expect(needsAttention([mach('a', {}, { ramUsedGb: 95, ramTotalGb: 100 })], [])).toHaveLength(1);
    // Not an attention reason: the CPU and GPU meters' red line.
    expect(BUSY_LIMIT).toBe(90);
  });
});

describe('compareSites', () => {
  it('sorts sites A-Z (numbers in order), with Other last', () => {
    expect(['Other', 'lab-10', 'cloud', 'lab-2'].sort(compareSites)).toEqual(['cloud', 'lab-2', 'lab-10', OTHER_SITE]);
    expect(compareSites(OTHER_SITE, OTHER_SITE)).toBe(0);
  });
});

describe('groupTilesBySite', () => {
  it('groups by site, Other last, machines by name', () => {
    const out = groupTilesBySite([
      mach('mac-studio-1'),
      mach('gpu-box-10', { site: 'lab' }),
      mach('gpu-box-2', { site: 'lab' }),
      mach('edge-1', { site: 'cloud' }),
      mach('edge-2', { site: '  ' }),
    ]);
    expect(out.map(g => g.site)).toEqual(['cloud', 'lab', 'Other']);
    expect(out[1].machines.map(t => t.name)).toEqual(['gpu-box-2', 'gpu-box-10']);
    expect(out[2].machines.map(t => t.name)).toEqual(['edge-2', 'mac-studio-1']);
  });
  it('builds tiles with null GPU and missing metrics', () => {
    const [g] = groupTilesBySite([mach('a', { site: 'lab' }, { cpuPercent: 40, gpuPercent: null }), mach('b', { site: 'lab', status: 'offline', subStatus: 'down' }, null)]);
    expect(g.machines[0]).toMatchObject({ id: 'a', name: 'a', state: 'online', cpu: 40, gpu: null });
    expect(g.machines[1]).toMatchObject({ id: 'b', state: 'down', cpu: null, gpu: null });
  });
  it('is empty for no machines', () => expect(groupTilesBySite([])).toEqual([]));
});

describe('fleetLoad', () => {
  const s = (name: string, pts: [string, number | null, number | null][]): MachineSeries =>
    ({ machineId: name, name, points: pts.map(([time, cpu, gpu]) => ({ time, cpu, gpu })) });
  const series = [
    s('a', [['10:00:00', 10, 50], ['10:00:05', 20, 60]]),
    s('b', [['10:00:00', 30, null], ['10:00:05', 40, null]]),
    s('c', [['10:00:05', null, null]]),
  ];

  it('aggregates avg and max per timestamp, skipping null GPU', () => {
    expect(fleetLoad(series, 'aggregate')).toEqual([
      { time: '10:00:00', cpu: { avg: 20, max: 30 }, gpu: { avg: 50, max: 50 } },
      { time: '10:00:05', cpu: { avg: 30, max: 40 }, gpu: { avg: 60, max: 60 } },
    ]);
  });
  it('gives null gpu when nobody has a GPU, and handles empty input', () => {
    expect(fleetLoad([s('m', [['t', 5, null]])], 'aggregate')).toEqual([{ time: 't', cpu: { avg: 5, max: 5 }, gpu: null }]);
    expect(fleetLoad([], 'aggregate')).toEqual([]);
    expect(fleetLoad([], 'top')).toEqual([]);
  });
  it('picks the n busiest by recent mean CPU', () => {
    const many = [s('lo', [['1', 5, null]]), s('hi', [['1', 90, null]]), s('mid', [['1', 50, null]]), s('nodata', [['1', null, null]])];
    const top = fleetLoad(many, 'top', 2);
    expect(top.map(x => x.machineId)).toEqual(['hi', 'mid']);
    expect(top[0].meanCpu).toBe(90);
    expect(fleetLoad(many, 'top').map(x => x.machineId)).toEqual(['hi', 'mid', 'lo']);
  });
  it('uses only the recent window and breaks ties by name', () => {
    const old = s('old', [['1', 100, null], ['2', 0, null], ['3', 0, null], ['4', 0, null], ['5', 0, null], ['6', 0, null], ['7', 0, null]]);
    const steady = s('steady', [['7', 10, null]]);
    expect(fleetLoad([old, steady], 'top', 1)[0].machineId).toBe('steady');
    expect(fleetLoad([s('b', [['1', 10, null]]), s('a', [['1', 10, null]])], 'top', 1)[0].machineId).toBe('a');
  });
});

describe('groupModelsByModel', () => {
  const inst = (machineId: string, port: number, modelNames: string[], loaded?: string[]): ModelInstanceRow => ({
    machineId, machineName: machineId, machineIp: '192.0.2.1', lastSeen: '', firstSeen: '',
    port, backend: 'vllm', endpoint: `http://127.0.0.1:${port}`, modelNames, loadedModelNames: loaded, detectionMethod: 'process',
  });
  it('groups by model, most machines first, then name', () => {
    const out = groupModelsByModel([
      inst('gpu-box-2', 3101, ['zeta', 'alpha']),
      inst('gpu-box-1', 3102, ['alpha']),
      inst('mac-studio-1', 3103, ['beta']),
      inst('gpu-box-1', 3104, ['beta']),
      inst('edge-1', 3105, ['alpha']),
    ]);
    expect(out.map(g => g.model)).toEqual(['alpha', 'beta', 'zeta']);
    expect(out[0].machines.map(m => m.id)).toEqual(['edge-1', 'gpu-box-1', 'gpu-box-2']);
    expect(out[0].machines[0]).toEqual({ id: 'edge-1', name: 'edge-1', port: 3105 });
  });
  it('counts a model once per machine and port, and prefers loaded models', () => {
    const out = groupModelsByModel([inst('a', 1, ['x', 'x']), inst('a', 1, ['x']), inst('b', 2, ['x', 'y'], ['y'])]);
    expect(out.find(g => g.model === 'x')!.machines).toHaveLength(1);
    expect(out.find(g => g.model === 'y')!.machines).toHaveLength(1);
  });
  it('is empty for no instances', () => expect(groupModelsByModel([])).toEqual([]));
});

describe('sortAndFilterMachines', () => {
  const rows = [
    mach('gpu-box-1', { site: 'lab', modelCount: 2, backends: [{ machineId: 'x', type: 'vllm', port: 1, status: 'running' }] }, { cpuPercent: 80 }),
    mach('mac-studio-1', { site: 'lab', subStatus: 'lagging' }, { cpuPercent: 10, gpuPercent: null, gpuMemUsedGb: null, gpuMemTotalGb: null }),
    mach('edge-1', { site: 'cloud', status: 'offline', subStatus: 'down', backends: [{ machineId: 'x', type: 'ollama', port: 2, status: 'running' }] }, null),
    mach('edge-2', {}, { cpuPercent: 80 }),
  ];
  const names = (r: MachineStatus[]) => r.map(m => m.name);

  it('sorts by name asc and desc', () => {
    expect(names(sortAndFilterMachines(rows, { sort: 'name', dir: 'asc' }))).toEqual(['edge-1', 'edge-2', 'gpu-box-1', 'mac-studio-1']);
    expect(names(sortAndFilterMachines(rows, { sort: 'name', dir: 'desc' }))).toEqual(['mac-studio-1', 'gpu-box-1', 'edge-2', 'edge-1']);
  });
  it('puts nulls last in both directions (CPU, GPU, no metrics)', () => {
    expect(names(sortAndFilterMachines(rows, { sort: 'cpu', dir: 'asc' }))).toEqual(['mac-studio-1', 'gpu-box-1', 'edge-2', 'edge-1']);
    expect(names(sortAndFilterMachines(rows, { sort: 'cpu', dir: 'desc' })).at(-1)).toBe('edge-1');
    const gpu = names(sortAndFilterMachines(rows, { sort: 'gpu', dir: 'desc' }));
    expect(gpu.slice(-2).sort()).toEqual(['edge-1', 'mac-studio-1']);
    expect(names(sortAndFilterMachines(rows, { sort: 'vram', dir: 'asc' })).slice(-2).sort()).toEqual(['edge-1', 'mac-studio-1']);
  });
  it('is stable for equal keys', () => {
    expect(names(sortAndFilterMachines(rows, { sort: 'cpu', dir: 'desc' })).slice(0, 2)).toEqual(['gpu-box-1', 'edge-2']);
    expect(names(sortAndFilterMachines(rows, { sort: 'cpu', dir: 'asc' })).slice(1, 3)).toEqual(['gpu-box-1', 'edge-2']);
  });
  it('does not mutate its input', () => {
    const copy = [...rows];
    sortAndFilterMachines(rows, { sort: 'name', dir: 'desc' });
    expect(rows).toEqual(copy);
  });
  it('sorts by status severity (down first when ascending)', () => {
    expect(names(sortAndFilterMachines(rows, { sort: 'status', dir: 'asc' }))[0]).toBe('edge-1');
  });
  it('filters by status, site and backend', () => {
    expect(names(sortAndFilterMachines(rows, { sort: 'name', dir: 'asc', status: 'down' }))).toEqual(['edge-1']);
    expect(names(sortAndFilterMachines(rows, { sort: 'name', dir: 'asc', status: 'lagging' }))).toEqual(['mac-studio-1']);
    expect(names(sortAndFilterMachines(rows, { sort: 'name', dir: 'asc', site: 'lab' }))).toEqual(['gpu-box-1', 'mac-studio-1']);
    expect(names(sortAndFilterMachines(rows, { sort: 'name', dir: 'asc', site: 'Other' }))).toEqual(['edge-2']);
    expect(names(sortAndFilterMachines(rows, { sort: 'name', dir: 'asc', backend: 'ollama' }))).toEqual(['edge-1']);
  });
  it('searches name and site, case-insensitively', () => {
    expect(names(sortAndFilterMachines(rows, { sort: 'name', dir: 'asc', q: 'MAC' }))).toEqual(['mac-studio-1']);
    expect(names(sortAndFilterMachines(rows, { sort: 'name', dir: 'asc', q: ' Cloud ' }))).toEqual(['edge-1']);
    expect(sortAndFilterMachines(rows, { sort: 'name', dir: 'asc', q: '' })).toHaveLength(4);
  });
  it('gives an empty list, not an error, for a status that matches nothing (Review Focus 4)', () => {
    expect(sortAndFilterMachines(rows, { sort: 'name', dir: 'asc', status: 'nonsense' })).toEqual([]);
    expect(sortAndFilterMachines([], { sort: 'cpu', dir: 'asc', status: 'down' })).toEqual([]);
  });
  it('handles no-GPU machines in every numeric sort (Review Focus 3)', () => {
    for (const sort of ['cpu', 'gpu', 'ram', 'vram', 'disk', 'models', 'lastSeen'] as const)
      for (const dir of ['asc', 'desc'] as const)
        expect(sortAndFilterMachines(rows, { sort, dir })).toHaveLength(4);
  });
});

// --- S2: the UI wiring's helpers ------------------------------------------

describe('compactOverview', () => {
  const down = (name: string, site?: string) => mach(name, { status: 'offline', subStatus: 'down', site }, null);

  it('lists at most 5, counts the rest, and tiles every machine not listed', () => {
    const machines = [
      ...Array.from({ length: 7 }, (_, i) => down(`edge-${i + 1}`, 'cloud')),
      mach('gpu-box-1', { site: 'lab' }),
      mach('gpu-box-2', { site: 'lab' }, { diskUsedGb: 950, diskTotalGb: 1000 }),
      mach('mac-studio-1', {}, { gpuPercent: null, gpuMemUsedGb: null, gpuMemTotalGb: null }),
    ];
    const out = compactOverview(machines, []);
    expect(ATTENTION_LIMIT).toBe(5);
    expect(out.attention.map(a => a.machineId)).toEqual(['edge-1', 'edge-2', 'edge-3', 'edge-4', 'edge-5']);
    expect(out.moreAttention).toBe(3); // edge-6, edge-7, gpu-box-2 (disk)
    const tiled = out.tiles.flatMap(s => s.machines.map(t => t.id));
    expect(tiled.sort()).toEqual(['edge-6', 'edge-7', 'gpu-box-1', 'gpu-box-2', 'mac-studio-1']);
    expect(out.tiles.map(s => s.site)).toEqual(['cloud', 'lab', 'Other']);
    expect(out.tiles[2].machines[0].gpu).toBeNull();
  });

  it('shows every machine exactly once', () => {
    const machines = Array.from({ length: 9 }, (_, i) => i % 2 ? down(`edge-${i}`) : mach(`gpu-box-${i}`));
    const out = compactOverview(machines, []);
    const ids = [...out.attention.map(a => a.machineId), ...out.tiles.flatMap(s => s.machines.map(t => t.id))];
    expect(ids.sort()).toEqual(machines.map(m => m.id).sort());
  });

  it('is all healthy with no attention items', () => {
    const out = compactOverview(Array.from({ length: 7 }, (_, i) => mach(`gpu-box-${i + 1}`)), []);
    expect(out.attention).toEqual([]);
    expect(out.moreAttention).toBe(0);
    expect(out.tiles[0].machines).toHaveLength(7);
  });

  it('handles an empty and an all-offline fleet (Review Focus 2)', () => {
    expect(compactOverview([], [])).toEqual({ attention: [], moreAttention: 0, tiles: [] });
    const out = compactOverview(Array.from({ length: 8 }, (_, i) => down(`edge-${i + 1}`)), []);
    expect(out.attention).toHaveLength(5);
    expect(out.moreAttention).toBe(3);
    expect(out.tiles.flatMap(s => s.machines).every(t => t.state === 'down')).toBe(true);
  });

  it('counts open critical incidents as attention', () => {
    const out = compactOverview([mach('a'), mach('b')], [incident('b', 'critical')]);
    expect(out.attention.map(a => a.machineId)).toEqual(['b']);
    expect(out.tiles.flatMap(s => s.machines.map(t => t.id))).toEqual(['a']);
  });
});

describe('machineSeriesFromChart', () => {
  const machines = [mach('gpu-box-1'), mach('mac-studio-1'), mach('edge-1')];

  it('puts every machine on the page\'s own time grid, carrying values forward and the first back', () => {
    const rows = [
      { time: '10:00:00', 'gpu-box-1 CPU': 10, 'gpu-box-1 GPU': 50 },
      { time: '10:00:05', 'mac-studio-1 CPU': 30 },
      { time: '10:00:10', 'gpu-box-1 CPU': 20, 'mac-studio-1 CPU': 40 },
    ];
    const out = machineSeriesFromChart(rows, machines);
    expect(out.map(s => s.machineId)).toEqual(['gpu-box-1', 'mac-studio-1']); // edge-1 has no samples
    expect(out[0].points).toEqual([
      { time: '10:00:00', cpu: 10, gpu: 50 },
      { time: '10:00:05', cpu: 10, gpu: 50 },
      { time: '10:00:10', cpu: 20, gpu: 50 },
    ]);
    expect(out[1].points).toEqual([
      { time: '10:00:00', cpu: 30, gpu: null },
      { time: '10:00:05', cpu: 30, gpu: null },
      { time: '10:00:10', cpu: 40, gpu: null },
    ]);
  });

  it('keeps the page order across midnight instead of sorting the strings', () => {
    const rows = [
      { time: '23:59:55', 'gpu-box-1 CPU': 10 },
      { time: '00:00:00', 'gpu-box-1 CPU': 20 },
      { time: '00:00:05', 'gpu-box-1 CPU': 30 },
    ];
    const [s] = machineSeriesFromChart(rows, machines);
    expect(s.points.map(p => p.time)).toEqual(['23:59:55', '00:00:00', '00:00:05']);
    expect(fleetLoad([s], 'aggregate').map(p => p.time)).toEqual(['23:59:55', '00:00:00', '00:00:05']);
  });

  it('merges rows that share a time (later values win)', () => {
    const rows = [
      { time: '10:00:00', 'gpu-box-1 CPU': 10 },
      { time: '10:00:00', 'gpu-box-1 CPU': 12, 'mac-studio-1 CPU': 30 },
      { time: '10:00:05', 'gpu-box-1 CPU': 14 },
    ];
    const out = machineSeriesFromChart(rows, machines);
    expect(out[0].points).toEqual([{ time: '10:00:00', cpu: 12, gpu: null }, { time: '10:00:05', cpu: 14, gpu: null }]);
    expect(out[1].points.map(p => p.time)).toEqual(['10:00:00', '10:00:05']);
  });

  it('gives one grid to every series, so the aggregate compares like with like', () => {
    const rows = [
      { time: '10:00:00', 'gpu-box-1 CPU': 80 },
      { time: '10:00:02', 'mac-studio-1 CPU': 20 },
      { time: '10:00:05', 'gpu-box-1 CPU': 60 },
    ];
    const out = machineSeriesFromChart(rows, machines);
    expect(out.every(s => s.points.length === 3)).toBe(true);
    expect(fleetLoad(out, 'aggregate').map(p => p.cpu)).toEqual([
      { avg: 50, max: 80 }, { avg: 50, max: 80 }, { avg: 40, max: 60 },
    ]);
  });

  it('is empty for no rows or no machines, and ignores non-numeric values', () => {
    expect(machineSeriesFromChart([], machines)).toEqual([]);
    expect(machineSeriesFromChart([{ time: '10:00:00', 'gpu-box-1 CPU': 5 }], [])).toEqual([]);
    expect(machineSeriesFromChart([{ time: '10:00:00', 'gpu-box-1 CPU': 'n/a' }], machines)).toEqual([]);
  });
});

describe('running models by model', () => {
  type Running = Parameters<typeof groupRunningByModel>[0][number];
  const run = (machineId: string, name: string, backendPort = 8000, displayName?: string): Running =>
    ({ machineId, machineName: machineId, name, displayName, backendPort });

  it('groups by model with the placements, most machines first, keeping a sample row', () => {
    const models = [
      run('gpu-box-2', 'qwen3-8b', 8000, 'Qwen3 8B'),
      run('gpu-box-1', 'qwen3-8b', 8001),
      run('mac-studio-1', 'llama-3.1-8b', 8080),
      run('gpu-box-1', 'qwen3-8b', 8002),
    ];
    const out = groupRunningByModel(models);
    expect(out.map(g => g.model)).toEqual(['qwen3-8b', 'llama-3.1-8b']);
    expect(out[0].machines).toEqual([
      { id: 'gpu-box-1', name: 'gpu-box-1', port: 8001 },
      { id: 'gpu-box-1', name: 'gpu-box-1', port: 8002 },
      { id: 'gpu-box-2', name: 'gpu-box-2', port: 8000 },
    ]);
    expect(out[0].machineCount).toBe(2);
    expect(out[0].sample.displayName).toBe('Qwen3 8B');
    expect(groupRunningByModel([])).toEqual([]);
  });

  it('lists the machines that run models, once each, in fleet order', () => {
    expect(machineOptions([run('gpu-box-10', 'a'), run('gpu-box-2', 'b'), run('gpu-box-10', 'c')]))
      .toEqual([{ id: 'gpu-box-2', name: 'gpu-box-2' }, { id: 'gpu-box-10', name: 'gpu-box-10' }]);
    expect(machineOptions([])).toEqual([]);
  });

  it('uses a dropdown only above 5 machines', () => {
    expect(MACHINE_CHIP_LIMIT).toBe(5);
    expect(wantsMachineDropdown(5)).toBe(false);
    expect(wantsMachineDropdown(6)).toBe(true);
  });

  it('lists every machine as an option for the Services page, in fleet order', () => {
    const fleet = Array.from({ length: 25 }, (_, i) => mach(`gpu-box-${25 - i}`, { status: i % 4 ? 'online' : 'offline' }));
    const out = fleetMachineOptions(fleet);
    expect(out).toHaveLength(25); // offline machines too, as the chips list them
    expect(out.slice(0, 3)).toEqual([{ id: 'gpu-box-1', name: 'gpu-box-1' }, { id: 'gpu-box-2', name: 'gpu-box-2' }, { id: 'gpu-box-3', name: 'gpu-box-3' }]);
    expect(out[24].id).toBe('gpu-box-25');
    expect(wantsMachineDropdown(out.length)).toBe(true);
    expect(wantsMachineDropdown(fleetMachineOptions(fleet.slice(0, 5)).length)).toBe(false);
    expect(fleetMachineOptions([])).toEqual([]);
  });

  it('searches machine options case-insensitively', () => {
    const opts = [{ id: 'a', name: 'gpu-box-1' }, { id: 'b', name: 'Mac-Studio-1' }, { id: 'c', name: 'edge-1' }];
    expect(searchMachineOptions(opts, 'mac').map(o => o.id)).toEqual(['b']);
    expect(searchMachineOptions(opts, '  -1 ').map(o => o.id)).toEqual(['a', 'b', 'c']);
    expect(searchMachineOptions(opts, '')).toEqual(opts);
    expect(searchMachineOptions(opts, 'zzz')).toEqual([]);
  });

  it('filters to one machine and shows the top 10, then the rest on request', () => {
    const groups = Array.from({ length: 12 }, (_, i) => ({ model: `m${i}`, machines: [{ id: i < 3 ? 'gpu-box-1' : 'edge-1' }] }));
    expect(MODEL_LIST_LIMIT).toBe(10);
    const all = visibleModelGroups(groups, {});
    expect(all.shown).toHaveLength(10);
    expect(all).toMatchObject({ total: 12, hidden: 2 });
    expect(visibleModelGroups(groups, { showAll: true })).toMatchObject({ total: 12, hidden: 0 });
    expect(visibleModelGroups(groups, { showAll: true }).shown).toHaveLength(12);
    const one = visibleModelGroups(groups, { machineId: 'gpu-box-1' });
    expect(one.shown.map(g => g.model)).toEqual(['m0', 'm1', 'm2']);
    expect(one).toMatchObject({ total: 3, hidden: 0 });
    expect(visibleModelGroups(groups, { machineId: 'gone' })).toMatchObject({ shown: [], total: 0, hidden: 0 });
    expect(visibleModelGroups([], {})).toEqual({ shown: [], total: 0, hidden: 0 });
  });
});

// --- S3: the Machines table -------------------------------------------------

describe('Machines table URL query', () => {
  const params = (qs: string) => new URLSearchParams(qs);

  it('defaults to worst first (status ascending) with no filters', () => {
    expect(DEFAULT_TABLE_SORT).toBe('status');
    expect(parseTableQuery(params(''))).toEqual({ sort: 'status', dir: 'asc' });
  });

  it('reads every parameter', () => {
    expect(parseTableQuery(params('status=down&site=lab&backend=vllm&q=gpu&sort=cpu&dir=asc')))
      .toEqual({ status: 'down', site: 'lab', backend: 'vllm', q: 'gpu', sort: 'cpu', dir: 'asc' });
  });

  it('drops unknown status, sort and dir values instead of failing', () => {
    expect(parseTableQuery(params('status=bogus&sort=nope&dir=sideways'))).toEqual({ sort: 'status', dir: 'asc' });
    // A known sort with a bad dir gets that column's own default direction.
    expect(parseTableQuery(params('sort=disk&dir=up'))).toEqual({ sort: 'disk', dir: 'desc' });
  });

  it('trims text values and ignores empty ones', () => {
    expect(parseTableQuery(params('q=%20%20mac%20&site=&backend=%20'))).toEqual({ sort: 'status', dir: 'asc', q: 'mac' });
  });

  it('sorts numbers biggest first and text A-Z on the first click', () => {
    for (const k of ['cpu', 'gpu', 'ram', 'vram', 'disk', 'models'] as const) expect(defaultSortDir(k), k).toBe('desc');
    // lastSeen ascending: the machine heard from longest ago comes first.
    for (const k of ['status', 'name', 'site', 'lastSeen'] as const) expect(defaultSortDir(k), k).toBe('asc');
  });

  it('writes a query string without defaults, in a fixed order', () => {
    expect(tableQueryString({ sort: 'status', dir: 'asc' })).toBe('');
    expect(tableQueryString({ sort: 'cpu', dir: 'desc' })).toBe('sort=cpu');
    expect(tableQueryString({ sort: 'cpu', dir: 'asc' })).toBe('sort=cpu&dir=asc');
    expect(tableQueryString({ sort: 'status', dir: 'desc', q: ' gpu box ', backend: 'vllm', site: 'lab', status: 'down' }))
      .toBe('status=down&site=lab&backend=vllm&q=gpu+box&dir=desc');
    expect(tableQueryString({ sort: 'name', dir: 'asc', q: '  ' })).toBe('sort=name');
  });

  it('round-trips through the URL', () => {
    const q = { sort: 'vram', dir: 'asc', status: 'lagging', site: 'Other', backend: 'mlx', q: 'studio' } as const;
    expect(parseTableQuery(params(tableQueryString(q)))).toEqual(q);
  });

  it('flips the direction on the same column and starts a new column at its default', () => {
    expect(toggleSort({ sort: 'cpu', dir: 'desc' }, 'cpu')).toEqual({ sort: 'cpu', dir: 'asc' });
    expect(toggleSort({ sort: 'cpu', dir: 'asc' }, 'cpu')).toEqual({ sort: 'cpu', dir: 'desc' });
    expect(toggleSort({ sort: 'cpu', dir: 'asc' }, 'name')).toEqual({ sort: 'name', dir: 'asc' });
    expect(toggleSort({ sort: 'name', dir: 'asc' }, 'disk')).toEqual({ sort: 'disk', dir: 'desc' });
  });

  it('knows when a filter is set (sorting is not a filter)', () => {
    expect(hasTableFilters({ sort: 'cpu', dir: 'asc' })).toBe(false);
    expect(hasTableFilters({ sort: 'status', dir: 'asc', q: '  ' })).toBe(false);
    for (const f of [{ status: 'down' }, { site: 'lab' }, { backend: 'vllm' }, { q: 'x' }])
      expect(hasTableFilters({ sort: 'status', dir: 'asc', ...f }), JSON.stringify(f)).toBe(true);
  });
});

describe('Machines table filters and data', () => {
  const backend = (type: 'vllm' | 'ollama' | 'mlx') => ({ machineId: 'x', type, port: 1, status: 'running' as const });

  it('offers sites A-Z with untagged machines as "Other" last, and backend types A-Z', () => {
    const ms = [
      mach('a', { site: 'lab', backends: [backend('vllm'), backend('ollama')] }),
      mach('b', { site: 'cloud', backends: [backend('mlx')] }),
      mach('c', { site: '  ', backends: [backend('vllm')] }),
      mach('d', { site: 'lab' }),
    ];
    expect(tableFilterOptions(ms)).toEqual({ sites: ['cloud', 'lab', 'Other'], backends: ['mlx', 'ollama', 'vllm'] });
    expect(tableFilterOptions([])).toEqual({ sites: [], backends: [] });
  });

  it('sorts and counts models by running models when given, missing counts last', () => {
    const ms = [mach('a', { modelCount: 9 }), mach('b', { modelCount: 1 }), mach('c', { modelCount: 5 })];
    const running = (id: string) => ({ a: 1, b: 3 } as Record<string, number>)[id] ?? null;
    expect(sortAndFilterMachines(ms, { sort: 'models', dir: 'desc' }, { runningModels: running }).map(m => m.id)).toEqual(['b', 'a', 'c']);
    expect(sortAndFilterMachines(ms, { sort: 'models', dir: 'asc' }, { runningModels: running }).map(m => m.id)).toEqual(['a', 'b', 'c']);
    // Without the accessor, modelCount (every model row) as before.
    expect(sortAndFilterMachines(ms, { sort: 'models', dir: 'desc' }).map(m => m.id)).toEqual(['a', 'c', 'b']);
  });

  it('collects each machine\'s CPU samples in time order, newest kept, gaps not filled', () => {
    const rows = [
      { time: '23:59:50', 'gpu-box-1 CPU': 10, 'gpu-box-1 GPU': 50 },
      { time: '23:59:55', 'gpu-box-1 CPU': 20, 'mac-studio CPU': 5 },
      { time: '00:00:00', 'gpu-box-1 CPU': 30 },
      { time: '00:00:05', 'gpu-box-1 CPU': 'n/a' },
    ];
    const ms = [{ id: 'g', name: 'gpu-box-1' }, { id: 'm', name: 'mac-studio' }, { id: 'e', name: 'edge-1' }];
    const h = cpuHistory(rows, ms);
    expect(h.get('g')).toEqual([10, 20, 30]);
    expect(h.get('m')).toEqual([5]);
    expect(h.has('e')).toBe(false);
    expect(cpuHistory(rows, ms, 2).get('g')).toEqual([20, 30]);
    expect(cpuHistory([], ms).size).toBe(0);
  });
});
