import si from 'systeminformation';
import { exec } from 'child_process';
import { promisify } from 'util';

const execAsync = promisify(exec);
import type { Metrics } from '@fleetlight/shared';
import { parseNvidiaSmi, NVIDIA_METRICS_QUERY, type NvidiaGpuMetrics } from './nvidia.js';

// Cache for network stats to calculate deltas
let prevNetStats: { rx: number; tx: number; timestamp: number } | null = null;

export async function collectMetrics(): Promise<Omit<Metrics, 'id' | 'machineId' | 'timestamp'>> {
  const [cpuLoad, mem, fsSize, netStats] = await Promise.all([
    si.currentLoad(),
    si.mem(),
    si.fsSize(),
    si.networkStats(),
  ]);

  // CPU
  const cpuPercent = Math.round(cpuLoad.currentLoad * 10) / 10;

  // RAM — use `total - available` (Linux MemAvailable / mac equivalent), not `mem.used`.
  // `mem.used = total - free` counts buffers and page-cache as in-use, which makes a box
  // with lots of cached model weights look near-full when only a fraction is committed.
  // System monitors such as htop and Activity Monitor use the available-based number.
  // Fall back to `mem.used` only if `available` is somehow missing/zero.
  const availableBytes = (mem as { available?: number }).available;
  const usedBytes = availableBytes && availableBytes > 0 ? mem.total - availableBytes : mem.used;
  const ramUsedGb = Math.round((usedBytes / (1024 ** 3)) * 100) / 100;
  const ramTotalGb = Math.round((mem.total / (1024 ** 3)) * 100) / 100;

  // Disk — root filesystem only. Summing every mount multiply-counts APFS:
  // each volume in a container (System, Data, VM, Preboot, the sealed root
  // snapshot) is a distinct device node that reports the CONTAINER's size,
  // so a 500GB Mac summed to ~2.5TB "total" and disk% collapsed (observed:
  // a Mac at ~95% full showing 14%). On the root mount, `size` is the
  // container size and `available` is the container's real free space, so
  // size - available = space consumed across all volumes — matching df /
  // Disk Utility. Root-only is also the right alerting semantics: the boot
  // volume filling up is the emergency, not a mounted external.
  let root = fsSize.find(f => f.mount === '/') ?? null;
  if (!root && fsSize.length > 0) root = fsSize.reduce((a, b) => (b.size > a.size ? b : a));
  const diskUsedGb = root && root.size > 0 ? Math.round(((root.size - root.available) / (1024 ** 3)) * 100) / 100 : null;
  const diskTotalGb = root && root.size > 0 ? Math.round((root.size / (1024 ** 3)) * 100) / 100 : null;

  // Network (sum all interfaces)
  const totalRx = netStats.reduce((acc, n) => acc + n.rx_bytes, 0);
  const totalTx = netStats.reduce((acc, n) => acc + n.tx_bytes, 0);
  const now = Date.now();

  let netInBytes: number | null = null;
  let netOutBytes: number | null = null;
  if (prevNetStats) {
    const elapsed = (now - prevNetStats.timestamp) / 1000;
    const rxDelta = totalRx - prevNetStats.rx;
    const txDelta = totalTx - prevNetStats.tx;
    // Negative deltas mean the counter rolled over or the interface was reset
    // (common on agent restart) — drop the sample rather than clamp to 0, which
    // would render as a misleading "no traffic" tick on the dashboard.
    if (elapsed > 0 && rxDelta >= 0 && txDelta >= 0) {
      netInBytes = Math.round(rxDelta / elapsed);
      netOutBytes = Math.round(txDelta / elapsed);
    }
  }
  prevNetStats = { rx: totalRx, tx: totalTx, timestamp: now };

  // GPU & Temperature (platform-specific)
  const gpu = await getGpuMetrics();
  const temps = await getTemperatures();

  return {
    cpuPercent,
    gpuPercent: gpu.percent,
    ramUsedGb,
    ramTotalGb,
    diskUsedGb,
    diskTotalGb,
    gpuTempC: gpu.tempC ?? temps.gpu,
    cpuTempC: temps.cpu,
    gpuMemUsedGb: gpu.memUsedGb,
    gpuMemTotalGb: gpu.memTotalGb,
    netInBytes: netInBytes ?? 0,
    netOutBytes: netOutBytes ?? 0,
  };
}

type GpuMetrics = NvidiaGpuMetrics;
const NO_GPU: GpuMetrics = { percent: null, tempC: null, memUsedGb: null, memTotalGb: null };

async function getGpuMetrics(): Promise<GpuMetrics> {
  if (process.platform === 'linux') {
    return getNvidiaGpuMetrics();
  }
  // macOS: no reliable non-sudo source for GPU% on Apple Silicon (powermetrics
  // requires root) and memory is unified. Nulls let the dashboard hide the
  // chart / VRAM row instead of pinning them at 0.
  return { ...NO_GPU };
}

async function getNvidiaGpuMetrics(): Promise<GpuMetrics> {
  try {
    const { stdout } = await execAsync(NVIDIA_METRICS_QUERY, { timeout: 5000 });
    return parseNvidiaSmi(stdout);
  } catch {
    // nvidia-smi absent (a host without an NVIDIA GPU) or failing.
    return { ...NO_GPU };
  }
}

interface Temperatures {
  cpu: number | null;
  gpu: number | null;
}

async function getTemperatures(): Promise<Temperatures> {
  try {
    const temps = await si.cpuTemperature();
    return {
      cpu: temps.main !== null && temps.main > 0 ? Math.round(temps.main) : null,
      gpu: null,
    };
  } catch {
    return { cpu: null, gpu: null };
  }
}
