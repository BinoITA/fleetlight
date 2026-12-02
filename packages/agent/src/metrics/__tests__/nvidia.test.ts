import { describe, it, expect } from 'vitest';
import { parseNvidiaSmi, formatGpuSpec } from '../nvidia.js';

describe('parseNvidiaSmi', () => {
  it('parses a single GPU line (MiB → GB, 1 decimal)', () => {
    const out = parseNvidiaSmi('12, 41, 37683, 46068\n');
    expect(out).toEqual({ percent: 12, tempC: 41, memUsedGb: 36.8, memTotalGb: 45 });
  });

  it('aggregates multiple GPUs: mean util, max temp, summed memory', () => {
    const out = parseNvidiaSmi('100, 70, 20480, 24576\n0, 50, 1024, 24576\n');
    expect(out.percent).toBe(50);
    expect(out.tempC).toBe(70);
    expect(out.memUsedGb).toBe(21);
    expect(out.memTotalGb).toBe(48);
  });

  it('returns nulls for empty / garbage output', () => {
    const empty = { percent: null, tempC: null, memUsedGb: null, memTotalGb: null };
    expect(parseNvidiaSmi('')).toEqual(empty);
    expect(parseNvidiaSmi('No devices were found\n')).toEqual(empty);
  });

  it('tolerates [N/A] fields (e.g. utilisation on some drivers)', () => {
    const out = parseNvidiaSmi('[N/A], 35, 512, 8192\n');
    expect(out.percent).toBeNull();
    expect(out.tempC).toBe(35);
    expect(out.memTotalGb).toBe(8);
  });
});

describe('formatGpuSpec', () => {
  it('names the GPU with rounded VRAM', () => {
    expect(formatGpuSpec('NVIDIA A40, 46068\n')).toBe('NVIDIA A40 (45 GB)');
  });
  it('counts identical GPUs', () => {
    expect(formatGpuSpec('NVIDIA H100, 81559\nNVIDIA H100, 81559\n')).toBe('2× NVIDIA H100 (80 GB)');
  });
  it('returns null when nothing parses', () => {
    expect(formatGpuSpec('')).toBeNull();
  });
});
