import { describe, it, expect } from 'vitest';
import type { Model } from '@fleetlight/shared';
import { isOnDisk, modelCountsByMachine } from '../modelCounts';

const m = (machineId: string, name: string, status: Model['status']) => ({ machineId, name, status });

// Shaped like real /api/models output: a running llama.cpp file is listed
// twice (the served name + its disk-scan entry), Ollama's catalog adds
// 'available' rows, and the same GGUF runs on both GPU boxes.
const models = [
  m('mac-studio', 'gemma-2-27b-it-Q8_0', 'running'),
  m('mac-studio', 'gguf:gemma-2-27b-it-Q8_0', 'discovered'),
  m('mac-studio', 'hf:meta-llama/Llama-3.3-70B', 'discovered'),
  m('mac-studio', 'llama3:8b', 'available'),
  m('edge-node', 'mistral:7b', 'loading'),
  m('edge-node', 'gguf:gemma-2-9b-it-Q8_0', 'discovered'),
  m('gpu-box-2', 'Llama-3.3-70B-Q4_K_M', 'running'),
  m('gpu-box-2', 'gguf:Llama-3.3-70B-Q4_K_M', 'discovered'),
  m('gpu-box-3', 'Llama-3.3-70B-Q4_K_M', 'running'),
  m('gpu-box-3', 'gguf:Llama-3.3-70B-Q4_K_M', 'discovered'),
  m('gpu-box-1', 'gguf:gpt-oss-120b', 'discovered'),
];
const machineIds = ['gpu-box-1', 'edge-node', 'mac-studio', 'gpu-box-2', 'gpu-box-3', 'gateway-box'];

describe('isOnDisk', () => {
  it('means a disk-scan entry, as on the ON DISK tile and the "on disk" badge', () => {
    expect((['discovered', 'running', 'available', 'loading'] as const).filter(status => isOnDisk({ status })))
      .toEqual(['discovered']);
  });
});

describe('modelCountsByMachine', () => {
  const counts = modelCountsByMachine(models);

  it('counts running and on-disk models per machine, catalog and loading entries as neither', () => {
    expect(counts('mac-studio')).toEqual({ running: 1, onDisk: 2 });
    expect(counts('edge-node')).toEqual({ running: 0, onDisk: 1 });
    expect(counts('gpu-box-1')).toEqual({ running: 0, onDisk: 1 });
  });

  it('counts the same model on each machine it is on', () => {
    expect(counts('gpu-box-2')).toEqual({ running: 1, onDisk: 1 });
    expect(counts('gpu-box-3')).toEqual({ running: 1, onDisk: 1 });
  });

  it('gives zeros for a machine with no models', () => {
    expect(counts('gateway-box')).toEqual({ running: 0, onDisk: 0 });
  });

  it('adds up to the tiles: on disk across machines = ON DISK, running = RUNNING NOW', () => {
    const sum = (key: 'running' | 'onDisk') => machineIds.reduce((n, id) => n + counts(id)[key], 0);
    expect(sum('onDisk')).toBe(models.filter(isOnDisk).length);
    expect(sum('onDisk')).toBe(6);
    expect(sum('running')).toBe(models.filter(x => x.status === 'running').length);
  });
});
