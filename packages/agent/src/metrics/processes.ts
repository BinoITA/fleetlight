import si from 'systeminformation';
import { exec } from 'child_process';
import { promisify } from 'util';
import { redactSecrets } from '../services/procTree.js';

const execAsync = promisify(exec);

export interface ProcessRow {
  pid: number;
  name: string;
  command: string;
  user: string;
  cpuPercent: number;
  ramMb: number;
}

export interface GpuProcessRow {
  pid: number;
  name: string;
  gpuMemMb: number;
}

export interface ProcessSnapshot {
  topByCpu: ProcessRow[];
  topByRam: ProcessRow[];
  topByGpu: GpuProcessRow[] | null;
  collectedAt: string;
}

const TOP_N = 12;
const CACHE_TTL_MS = 4_000;

let cached: { snapshot: ProcessSnapshot; expiresAt: number } | null = null;

export async function getTopProcesses(): Promise<ProcessSnapshot> {
  const now = Date.now();
  if (cached && cached.expiresAt > now) return cached.snapshot;

  const [procs, gpu] = await Promise.all([
    si.processes(),
    process.platform === 'linux' ? getNvidiaProcesses() : Promise.resolve(null),
  ]);

  const rows: ProcessRow[] = procs.list.map(p => ({
    pid: p.pid,
    name: trimName(p.name || p.command),
    // Command lines can carry API keys and tokens: redact before they leave the host.
    command: redactSecrets(p.command || '').slice(0, 220),
    user: p.user || '',
    cpuPercent: Math.round(p.cpu * 10) / 10,
    ramMb: Math.round(p.memRss / 1024),
  }));

  const topByCpu = [...rows]
    .filter(r => r.cpuPercent > 0)
    .sort((a, b) => b.cpuPercent - a.cpuPercent)
    .slice(0, TOP_N);
  const topByRam = [...rows]
    .filter(r => r.ramMb > 0)
    .sort((a, b) => b.ramMb - a.ramMb)
    .slice(0, TOP_N);

  const snapshot: ProcessSnapshot = {
    topByCpu,
    topByRam,
    topByGpu: gpu,
    collectedAt: new Date().toISOString(),
  };
  cached = { snapshot, expiresAt: now + CACHE_TTL_MS };
  return snapshot;
}

function trimName(s: string | undefined): string {
  if (!s) return '';
  const trimmed = s.split('/').pop() || s;
  return trimmed.slice(0, 80);
}

async function getNvidiaProcesses(): Promise<GpuProcessRow[] | null> {
  try {
    const { stdout } = await execAsync(
      'nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader,nounits',
      { timeout: 5000 },
    );
    const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
    const rows: GpuProcessRow[] = [];
    for (const line of lines) {
      const parts = line.split(',').map(s => s.trim());
      if (parts.length < 3) continue;
      const pid = parseInt(parts[0], 10);
      const name = parts[1];
      const memMb = parseInt(parts[2], 10);
      if (!Number.isFinite(pid) || !Number.isFinite(memMb)) continue;
      rows.push({ pid, name: trimName(name), gpuMemMb: memMb });
    }
    rows.sort((a, b) => b.gpuMemMb - a.gpuMemMb);
    return rows.slice(0, TOP_N);
  } catch {
    return null;
  }
}
