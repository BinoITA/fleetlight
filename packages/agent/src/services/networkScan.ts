// Fleet-wide network-service discovery: correlate the kernel's TCP listener
// table with the process tree, supervisor chain, docker containers, and
// launchd/systemd units into one identified row per real service.
// Pure logic first (unit-tested); the cached collector wrapper
// (scanNetworkServices) lives at the bottom.

import type { DockerContainer, NetworkExposure, NetworkService, Port, Service } from '@fleetlight/shared';
import { classifySupervisor, listProcesses, redactSecrets, truncate, type ProcEntry } from './procTree.js';
import { collectListeningPorts } from './ports.js';
import { collectContainers } from './docker.js';
import { collectServices } from './collector.js';

const CMDLINE_MAX_LEN = 200;
const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', 'localhost']);

export interface NetworkScanInputs {
  ports: Omit<Port, 'machineId'>[];
  procs: ProcEntry[];
  containers: Omit<DockerContainer, 'machineId'>[];
  services: Omit<Service, 'machineId'>[];
}

type Row = Omit<NetworkService, 'machineId' | 'ports' | 'addresses' | 'exposure'> & {
  ports: Set<number>;
  addresses: Set<string>;
};

export function correlateNetworkServices(inputs: NetworkScanInputs): Omit<NetworkService, 'machineId'>[] {
  const { ports, procs, containers, services } = inputs;

  const tcp = ports.filter(p => p.protocol === 'tcp');
  const byPid = new Map<number, ProcEntry>(procs.map(p => [p.pid, p]));

  // Published host port → running container. "0.0.0.0:3001->3001/tcp" and
  // ":::3001->3001/tcp" both publish host port 3001.
  const containerByHostPort = new Map<number, Omit<DockerContainer, 'machineId'>>();
  for (const c of containers) {
    if (c.status !== 'running') continue;
    for (const portStr of c.ports) {
      const m = portStr.match(/:(\d+)->\d+\/tcp/);
      if (m) containerByHostPort.set(parseInt(m[1], 10), c);
    }
  }

  // pid → supervising unit name (launchd label / systemd unit), where the
  // unit list reports a live pid.
  const unitByPid = new Map<number, string>();
  for (const s of services) {
    if (s.pid != null) unitByPid.set(s.pid, s.name);
  }

  const dockerRows = new Map<string, Row>();   // keyed by container name
  const pidRows = new Map<number, Row>();      // keyed by owning pid
  const anonRows = new Map<number, Row>();     // pid-less, keyed by port

  for (const p of tcp) {
    // Docker mapping first: any listener on a running container's published
    // host port belongs to the container (covers docker-proxy on Linux and
    // com.docker.backend on macOS, whose own pids are transport, not service).
    const container = containerByHostPort.get(p.port);
    if (container) {
      const row = dockerRows.get(container.name) ?? {
        name: container.name,
        unit: container.name,
        processName: p.processName,
        supervisor: 'docker' as const,
        ports: new Set<number>(),
        addresses: new Set<string>(),
      };
      row.ports.add(p.port);
      row.addresses.add(p.address);
      dockerRows.set(container.name, row);
      continue;
    }

    if (p.pid !== undefined) {
      const row = pidRows.get(p.pid) ?? { name: '', pid: p.pid, ports: new Set<number>(), addresses: new Set<string>() };
      row.ports.add(p.port);
      row.addresses.add(p.address);
      if (!row.processName && p.processName) row.processName = p.processName;
      pidRows.set(p.pid, row);
      continue;
    }

    // pid-less (macOS netstat fallback / permission-hidden sockets): must not
    // be silently dropped — group by port.
    const row = anonRows.get(p.port) ?? { name: `unknown (:${p.port})`, ports: new Set<number>(), addresses: new Set<string>() };
    row.ports.add(p.port);
    row.addresses.add(p.address);
    anonRows.set(p.port, row);
  }

  // Enrich pid rows from the process table + unit list.
  for (const [pid, row] of pidRows) {
    const proc = byPid.get(pid);
    if (proc) {
      if (!row.processName) {
        const argv0 = proc.cmdline.split(/\s+/)[0] ?? '';
        row.processName = argv0.split('/').pop() || undefined;
      }
      row.cmdline = truncate(redactSecrets(proc.cmdline), CMDLINE_MAX_LEN);
      row.supervisor = classifySupervisor(pid, byPid);
    }
    if (row.supervisor === 'launchd' || row.supervisor === 'systemd') {
      row.unit = unitByPid.get(pid);
    }
    // Name precedence: unit > (container name — docker rows only) > process name.
    row.name = row.unit ?? row.processName ?? `unknown (:${Math.min(...row.ports)})`;
  }

  const finish = (row: Row): Omit<NetworkService, 'machineId'> => ({
    ...row,
    ports: [...row.ports].sort((a, b) => a - b),
    addresses: [...row.addresses],
    exposure: deriveExposure(row.addresses),
  });

  return [...dockerRows.values(), ...pidRows.values(), ...anonRows.values()]
    .map(finish)
    .sort((a, b) => a.ports[0] - b.ports[0]);
}

function deriveExposure(addresses: Set<string>): NetworkExposure {
  for (const a of addresses) {
    if (!LOOPBACK_ADDRS.has(a)) return 'network';
  }
  return 'loopback';
}

// Same two-layer guard as services/ports.ts::collectListeningPorts: result
// cache + in-flight promise sharing. The underlying collectors are themselves
// cached, so a scan tick costs at most one `ps`.
const SCAN_CACHE_TTL_MS = 5_000;
let scanCache: { result: Omit<NetworkService, 'machineId'>[]; expiresAt: number } | null = null;
let scanInFlight: Promise<Omit<NetworkService, 'machineId'>[]> | null = null;

export async function scanNetworkServices(): Promise<Omit<NetworkService, 'machineId'>[]> {
  const now = Date.now();
  if (scanCache && scanCache.expiresAt > now) return scanCache.result;
  if (scanInFlight) return scanInFlight;

  scanInFlight = (async () => {
    try {
      const [ports, containersResult, services, procs] = await Promise.all([
        collectListeningPorts().catch(() => []),
        collectContainers().catch(() => ({ available: false, items: [] })),
        collectServices().catch(() => []),
        // ps failure under load: still emit port-grouped rows with
        // supervisor undefined rather than failing the endpoint.
        listProcesses().catch(() => [] as ProcEntry[]),
      ]);
      const result = correlateNetworkServices({
        ports,
        procs,
        containers: containersResult.items,
        services,
      });
      scanCache = { result, expiresAt: Date.now() + SCAN_CACHE_TTL_MS };
      return result;
    } finally {
      scanInFlight = null;
    }
  })();
  return scanInFlight;
}
