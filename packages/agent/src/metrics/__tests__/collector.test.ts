import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// A Linux host with no NVIDIA driver: `nvidia-smi` is not on PATH, so the exec
// fails with ENOENT. The collector must still report CPU/RAM/disk/network and
// leave every GPU field null (the dashboard shows "not available" for null),
// instead of throwing or reporting a fake 0 %.

const exec = vi.hoisted(() => vi.fn());

vi.mock('child_process', () => ({ exec }));

vi.mock('systeminformation', () => ({
  default: {
    currentLoad: async () => ({ currentLoad: 12.34 }),
    mem: async () => ({ total: 16 * 1024 ** 3, used: 10 * 1024 ** 3, available: 12 * 1024 ** 3 }),
    fsSize: async () => [{ mount: '/', size: 500 * 1024 ** 3, available: 200 * 1024 ** 3 }],
    networkStats: async () => [{ rx_bytes: 1000, tx_bytes: 2000 }],
    cpuTemperature: async () => ({ main: 48 }),
  },
}));

import { collectMetrics } from '../collector.js';
import { NVIDIA_METRICS_QUERY } from '../nvidia.js';

const realPlatform = process.platform;

describe('collectMetrics', () => {
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    exec.mockReset();
    exec.mockImplementation(() => {
      throw Object.assign(new Error('spawn nvidia-smi ENOENT'), { code: 'ENOENT', errno: -2, syscall: 'spawn nvidia-smi' });
    });
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: realPlatform });
  });

  it('collector reports null GPU fields when nvidia-smi is absent', async () => {
    const m = await collectMetrics();

    // The Linux GPU path ran and asked nvidia-smi.
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec.mock.calls[0][0]).toBe(NVIDIA_METRICS_QUERY);

    // No GPU data: null, not 0 and not an error.
    expect(m.gpuPercent).toBeNull();
    expect(m.gpuTempC).toBeNull();
    expect(m.gpuMemUsedGb).toBeNull();
    expect(m.gpuMemTotalGb).toBeNull();

    // Everything else is still reported.
    expect(m.cpuPercent).toBe(12.3);
    expect(m.cpuTempC).toBe(48);
    expect(m.ramTotalGb).toBe(16);
    expect(m.ramUsedGb).toBe(4);
    expect(m.diskTotalGb).toBe(500);
    expect(m.diskUsedGb).toBe(300);
  });
});
