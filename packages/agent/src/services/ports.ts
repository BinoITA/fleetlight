import { execFile } from 'child_process';
import { promisify } from 'util';
import type { Port } from '@fleetlight/shared';

const execFileAsync = promisify(execFile);

// Multiple callers ask for the listening-port snapshot on each push tick:
//   - detectModelInstances() in the agent's push loop
//   - the dashboard's state-stream proxy → /api/ports
//   - the docker / fingerprint passthroughs
// Without coordination they each shell out to `ss -tlnpH` / `lsof`, and on
// heavily-loaded GPU hosts these calls take 10–20s. Under that latency the
// pile keeps growing each tick, CPU saturates, and `ss` gets slower (feedback
// loop). Real-world impact: a GPU box hit 100% CPU with 42 concurrent `ss`
// processes after a detector rewrite started calling collectListeningPorts
// more aggressively.
//
// The fix is two-layered:
//   1. 5s result cache — most callers in a single tick share the same answer.
//   2. In-flight promise sharing — concurrent callers within one cycle await
//      the same shell-out, so the second caller doesn't spawn a duplicate `ss`.
const CACHE_TTL_MS = 5_000;
let portsCache: { ports: Omit<Port, 'machineId'>[]; expiresAt: number } | null = null;
let inFlight: Promise<Omit<Port, 'machineId'>[]> | null = null;

export async function collectListeningPorts(): Promise<Omit<Port, 'machineId'>[]> {
  const now = Date.now();
  if (portsCache && portsCache.expiresAt > now) return portsCache.ports;
  if (inFlight) return inFlight;

  inFlight = (async () => {
    try {
      let ports: Omit<Port, 'machineId'>[] = [];
      if (process.platform === 'linux') {
        ports = await collectLinuxPorts();
      } else if (process.platform === 'darwin') {
        ports = await collectMacPorts();
      }
      portsCache = { ports, expiresAt: Date.now() + CACHE_TTL_MS };
      return ports;
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

export function invalidatePortsCache(): void {
  portsCache = null;
}

async function collectLinuxPorts(): Promise<Omit<Port, 'machineId'>[]> {
  const ports: Omit<Port, 'machineId'>[] = [];

  for (const proto of ['tcp', 'udp'] as const) {
    try {
      const flag = proto === 'tcp' ? '-tlnpH' : '-ulnpH';
      // 10s timeout: on heavily-loaded GPU hosts (vllm running inference), ss
      // with -p walks /proc for every listening fd, which can take several
      // seconds. With the in-flight cache wrapper above, only one ss runs at
      // a time, so feedback-loop saturation can't happen — 10s is plenty.
      const { stdout } = await execFileAsync('ss', [flag], {
        timeout: 10_000,
        maxBuffer: 5 * 1024 * 1024,
      });

      for (const line of stdout.split('\n')) {
        const parsed = parseSsLine(line, proto);
        if (parsed) ports.push(parsed);
      }
    } catch {
      // Fallback: try netstat
      try {
        const flag = proto === 'tcp' ? '-tlnp' : '-ulnp';
        const { stdout } = await execFileAsync('netstat', [flag], {
          timeout: 5000,
          maxBuffer: 5 * 1024 * 1024,
        });
        for (const line of stdout.split('\n')) {
          const parsed = parseNetstatLine(line, proto);
          if (parsed) ports.push(parsed);
        }
      } catch { /* skip */ }
    }
  }

  return dedupPorts(ports);
}

function parseSsLine(line: string, proto: 'tcp' | 'udp'): Omit<Port, 'machineId'> | null {
  // State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process
  const trimmed = line.trim();
  if (!trimmed) return null;

  const parts = trimmed.split(/\s+/);
  // TCP LISTEN has state in position 0, UDP has UNCONN
  const localIdx = parts[0] === 'LISTEN' || parts[0] === 'UNCONN' ? 3 : 4;
  const localAddr = parts[localIdx];
  if (!localAddr) return null;

  const lastColon = localAddr.lastIndexOf(':');
  if (lastColon === -1) return null;
  const address = localAddr.slice(0, lastColon);
  const port = parseInt(localAddr.slice(lastColon + 1), 10);
  if (isNaN(port)) return null;

  // Process info: users:(("name",pid=123,fd=4))
  const processPart = parts.slice(localIdx + 2).join(' ');
  const match = processPart.match(/users:\(\("([^"]+)",pid=(\d+)/);

  return {
    port,
    protocol: proto,
    address,
    processName: match?.[1],
    pid: match ? parseInt(match[2], 10) : undefined,
  };
}

function parseNetstatLine(line: string, proto: 'tcp' | 'udp'): Omit<Port, 'machineId'> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith(proto)) return null;

  const parts = trimmed.split(/\s+/);
  if (parts.length < 4) return null;

  const localAddr = parts[3];
  const lastColon = localAddr.lastIndexOf(':');
  if (lastColon === -1) return null;

  const address = localAddr.slice(0, lastColon);
  const port = parseInt(localAddr.slice(lastColon + 1), 10);
  if (isNaN(port)) return null;

  const processPart = parts[parts.length - 1];
  const match = processPart.match(/(\d+)\/(.+)/);

  return {
    port,
    protocol: proto,
    address,
    pid: match ? parseInt(match[1], 10) : undefined,
    processName: match?.[2],
  };
}

// lsof failures were historically swallowed silently, which left one Mac
// reporting zero ports for weeks (and disabled pid→port attribution in the
// instance detector) with nothing in the logs to show why. Log the failure —
// throttled, since this runs every ~5s — and fall back to `netstat -anv`,
// which also carries a pid column on modern macOS (no process name, but pid
// is what detection needs).
//
// Both binaries are addressed by their fixed macOS locations: the launchd
// agent plists set a PATH without /usr/sbin, which is exactly how that
// blackout happened (`spawn lsof ENOENT` — and the netstat fallback would
// have ENOENT'd the same way).
const LSOF_BIN = '/usr/sbin/lsof';
const NETSTAT_BIN = '/usr/sbin/netstat';
const LSOF_LOG_THROTTLE_MS = 10 * 60_000;
let lastLsofErrorLogAt = 0;
let lastNetstatErrorLogAt = 0;

async function collectMacPorts(): Promise<Omit<Port, 'machineId'>[]> {
  const ports: Omit<Port, 'machineId'>[] = [];

  for (const proto of ['tcp', 'udp'] as const) {
    try {
      const args = proto === 'tcp'
        ? ['-iTCP', '-sTCP:LISTEN', '-n', '-P', '-F', 'pcnPL']
        : ['-iUDP', '-n', '-P', '-F', 'pcnPL'];

      const { stdout } = await execFileAsync(LSOF_BIN, args, {
        timeout: 10000,
        maxBuffer: 10 * 1024 * 1024,
      });

      const parsed = parseLsofOutput(stdout, proto);
      ports.push(...parsed);
    } catch (err) {
      const now = Date.now();
      if (now - lastLsofErrorLogAt > LSOF_LOG_THROTTLE_MS) {
        lastLsofErrorLogAt = now;
        console.error(`[ports] lsof ${proto} failed, using netstat fallback:`, (err as Error).message);
      }
      try {
        const { stdout } = await execFileAsync(NETSTAT_BIN, ['-anv', '-p', proto], {
          timeout: 10000,
          maxBuffer: 10 * 1024 * 1024,
        });
        for (const line of stdout.split('\n')) {
          const parsed = parseMacNetstatLine(line, proto);
          if (parsed) ports.push(parsed);
        }
      } catch (netstatErr) {
        // Both collectors failed — nothing to report for this proto, but say so.
        const now2 = Date.now();
        if (now2 - lastNetstatErrorLogAt > LSOF_LOG_THROTTLE_MS) {
          lastNetstatErrorLogAt = now2;
          console.error(`[ports] netstat ${proto} fallback ALSO failed:`, (netstatErr as Error).message);
        }
      }
    }
  }

  return dedupPorts(ports);
}

// macOS `netstat -anv` columns:
//   tcp: Proto Recv-Q Send-Q Local Foreign (state) rhiwat shiwat pid epid …
//   udp: Proto Recv-Q Send-Q Local Foreign         rhiwat shiwat pid epid …
// (UDP rows have no state column, shifting pid from index 8 to 7.)
// Local address is dot-separated: `127.0.0.1.3030`, `*.8080`, `::1.42050`.
function parseMacNetstatLine(line: string, proto: 'tcp' | 'udp'): Omit<Port, 'machineId'> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith(proto)) return null;

  const parts = trimmed.split(/\s+/);
  if (parts.length < 8) return null;
  if (proto === 'tcp' && parts[5] !== 'LISTEN') return null;
  // Unconnected (listening) UDP sockets have a `*.*` foreign address.
  if (proto === 'udp' && parts[4] !== '*.*') return null;

  const localAddr = parts[3];
  const lastDot = localAddr.lastIndexOf('.');
  if (lastDot === -1) return null;
  const port = parseInt(localAddr.slice(lastDot + 1), 10);
  if (isNaN(port)) return null;

  const pidIdx = proto === 'tcp' ? 8 : 7;
  const pid = parseInt(parts[pidIdx] ?? '', 10);

  return {
    port,
    protocol: proto,
    address: localAddr.slice(0, lastDot) || '*',
    pid: isNaN(pid) || pid === 0 ? undefined : pid,
  };
}

function parseLsofOutput(output: string, proto: 'tcp' | 'udp'): Omit<Port, 'machineId'>[] {
  // -F format: record-per-line, field-prefixed
  // p=pid, c=command, n=name (address:port), P=protocol, L=login
  const ports: Omit<Port, 'machineId'>[] = [];
  let currentPid: number | undefined;
  let currentCmd: string | undefined;

  for (const line of output.split('\n')) {
    if (!line) continue;
    const prefix = line[0];
    const value = line.slice(1);

    if (prefix === 'p') {
      currentPid = parseInt(value, 10);
    } else if (prefix === 'c') {
      currentCmd = value;
    } else if (prefix === 'n') {
      const parsed = parseLsofAddr(value);
      if (parsed) {
        ports.push({
          port: parsed.port,
          protocol: proto,
          address: parsed.address,
          processName: currentCmd,
          pid: currentPid,
        });
      }
    }
  }

  return ports;
}

function parseLsofAddr(s: string): { address: string; port: number } | null {
  // Format can be: *:8080, 127.0.0.1:8080, [::1]:8080, 10.0.0.1:8080->10.0.0.2:1234
  // We only want listening, so no "->"
  if (s.includes('->')) return null;

  // IPv6 form: [::1]:8080 — address is in brackets, port follows ]
  const ipv6Match = s.match(/^\[([^\]]+)\]:(\d+)$/);
  if (ipv6Match) {
    const port = parseInt(ipv6Match[2], 10);
    if (isNaN(port)) return null;
    return { address: ipv6Match[1], port };
  }

  // IPv4 / wildcard form
  const lastColon = s.lastIndexOf(':');
  if (lastColon === -1) return null;

  const portStr = s.slice(lastColon + 1);
  const port = parseInt(portStr, 10);
  if (isNaN(port)) return null;

  return {
    address: s.slice(0, lastColon) || '*',
    port,
  };
}

function dedupPorts(ports: Omit<Port, 'machineId'>[]): Omit<Port, 'machineId'>[] {
  const seen = new Set<string>();
  return ports.filter(p => {
    const key = `${p.protocol}:${p.address}:${p.port}:${p.pid}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
