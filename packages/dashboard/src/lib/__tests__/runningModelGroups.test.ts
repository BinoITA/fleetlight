import { describe, it, expect } from 'vitest';
import { groupRunningModels, splitModelLabel } from '../runningModelGroups';

const m = (machineId: string, machineName: string, name: string, displayName?: string, machineSite?: string) =>
  ({ machineId, machineName, name, displayName, machineSite });

describe('splitModelLabel', () => {
  it('splits GGUF quant suffixes off the base', () => {
    expect(splitModelLabel('Llama-3.3-70B-Instruct-Q4_K_M')).toEqual({ base: 'Llama-3.3-70B-Instruct', quant: 'Q4_K_M' });
    expect(splitModelLabel('gemma-2-9b-it-Q8_0')).toEqual({ base: 'gemma-2-9b-it', quant: 'Q8_0' });
    expect(splitModelLabel('Llama-3.1-8B-Instruct-Q5_K_S')).toEqual({ base: 'Llama-3.1-8B-Instruct', quant: 'Q5_K_S' });
    expect(splitModelLabel('Mistral-Small-24B-IQ4_XS')).toEqual({ base: 'Mistral-Small-24B', quant: 'IQ4_XS' });
  });

  it('keeps the Unsloth Dynamic UD- prefix with the quant', () => {
    expect(splitModelLabel('gemma-2-27b-it-UD-Q8_K_XL')).toEqual({ base: 'gemma-2-27b-it', quant: 'UD-Q8_K_XL' });
  });

  it('splits float, MLX bit-width and AWQ suffixes', () => {
    expect(splitModelLabel('nomic-embed-text-v1.5-F16')).toEqual({ base: 'nomic-embed-text-v1.5', quant: 'F16' });
    expect(splitModelLabel('gemma-3-27b-it-BF16')).toEqual({ base: 'gemma-3-27b-it', quant: 'BF16' });
    expect(splitModelLabel('Meta-Llama-3.1-8B-Instruct-4bit')).toEqual({ base: 'Meta-Llama-3.1-8B-Instruct', quant: '4bit' });
    expect(splitModelLabel('Mistral-7B-Instruct-v0.3-8bit')).toEqual({ base: 'Mistral-7B-Instruct-v0.3', quant: '8bit' });
    expect(splitModelLabel('Mistral-Small-24B-Instruct-FP8')).toEqual({ base: 'Mistral-Small-24B-Instruct', quant: 'FP8' });
    expect(splitModelLabel('Llama-3.3-70B-Instruct-AWQ')).toEqual({ base: 'Llama-3.3-70B-Instruct', quant: 'AWQ' });
  });

  it('leaves names without a quant suffix whole', () => {
    // The last one carries a quant mid-name, not at the end.
    for (const name of ['invoice-extractor', 'llama-3.1-8b', 'mistral-7b', 'embeddings-svc', 'support-bot', 'Llama-3.1-8B-Q8_0-finetune']) {
      expect(splitModelLabel(name)).toEqual({ base: name, quant: null });
    }
  });

  it('does not mistake sizes, versions or tags for a quant', () => {
    for (const name of ['x-F1', 'foo-v2', 'Qwen3-8B', 'gpt-oss-120b', 'llama3:latest']) {
      expect(splitModelLabel(name)).toEqual({ base: name, quant: null });
    }
  });

  it('splits the quant off an Ollama tag', () => {
    expect(splitModelLabel('deepseek-r1:70b-q4_K_M')).toEqual({ base: 'deepseek-r1:70b', quant: 'q4_K_M' });
  });

  it('strips the HF org prefix from the base', () => {
    expect(splitModelLabel('mlx-community/Meta-Llama-3.1-8B-Instruct-4bit')).toEqual({ base: 'Meta-Llama-3.1-8B-Instruct', quant: '4bit' });
    expect(splitModelLabel('meta-llama/Llama-3.1-8B-Instruct')).toEqual({ base: 'Llama-3.1-8B-Instruct', quant: null });
  });

  it('never returns an empty base', () => {
    expect(splitModelLabel('Q4_K_M')).toEqual({ base: 'Q4_K_M', quant: null });
    expect(splitModelLabel('4bit')).toEqual({ base: '4bit', quant: null });
    expect(splitModelLabel('mlx-community/')).toEqual({ base: 'mlx-community/', quant: null });
  });
});

describe('groupRunningModels', () => {
  // A synthetic fleet, deliberately out of order (the order /api/models
  // returns is not the machine order).
  const fleet = [
    m('gpu-box-3', 'GPU Box 3', 'mistral-7b'),
    m('mac-studio', 'Mac Studio', 'Llama-3.3-70B-Instruct-Q4_K_M'),
    m('gpu-box-1', 'GPU Box 1', 'gemma-2-27b-it-UD-Q8_K_XL'),
    m('gpu-box-2', 'GPU Box 2', 'Llama-3.3-70B-Instruct-Q4_K_M'),
    m('edge-node', 'Edge Node', 'embeddings-svc'),
    m('gpu-box-3', 'GPU Box 3', 'llama-3.1-8b'),
    m('mac-studio', 'Mac Studio', 'invoice-extractor'),
  ];

  it('one group per machine, in the fleet-wide machine order', () => {
    const ids = groupRunningModels(fleet).map(g => g.machineId);
    expect(ids).toEqual(['edge-node', 'gpu-box-1', 'gpu-box-2', 'gpu-box-3', 'mac-studio']);
  });

  it('orders by machine name where a plain sort by id would not', () => {
    // A machine whose id sorts last but whose name sorts first.
    const ids = groupRunningModels([
      ...fleet,
      m('z-box', 'Alpha box', 'x'),
    ]).map(g => g.machineId);
    expect(ids).toEqual(['z-box', 'edge-node', 'gpu-box-1', 'gpu-box-2', 'gpu-box-3', 'mac-studio']);
  });

  it('gives the same model on two machines a line in each group', () => {
    const groups = groupRunningModels([
      m('gpu-box-2', 'GPU Box 2', 'Llama-3.3-70B-Instruct-Q4_K_M'),
      m('mac-studio', 'Mac Studio', 'Llama-3.3-70B-Instruct-Q4_K_M'),
    ]);
    expect(groups.map(g => [g.machineId, g.models.map(x => x.name)])).toEqual([
      ['gpu-box-2', ['Llama-3.3-70B-Instruct-Q4_K_M']],
      ['mac-studio', ['Llama-3.3-70B-Instruct-Q4_K_M']],
    ]);
  });

  it('orders numbers in machine names by value', () => {
    const names = groupRunningModels([m('box-10', 'Box #10', 'a'), m('box-2', 'Box #2', 'b')]).map(g => g.machineName);
    expect(names).toEqual(['Box #2', 'Box #10']);
  });

  it('orders numbers in model labels by value', () => {
    const [group] = groupRunningModels([m('mac-studio', 'Mac Studio', 'Qwen3-14B'), m('mac-studio', 'Mac Studio', 'Qwen3-8B')]);
    expect(group.models.map(x => x.name)).toEqual(['Qwen3-8B', 'Qwen3-14B']);
  });

  it('tags each group with its machine’s site, as given (null when none)', () => {
    const groups = groupRunningModels([
      m('gpu-box-2', 'GPU Box 2', 'a', undefined, 'cloud'),
      m('gateway-box', 'Gateway Box', 'b', undefined, ' cloud '),
      m('mac-studio', 'Mac Studio', 'c'),
      m('edge-node', 'Edge Node', 'd', undefined, ' '),
    ]);
    expect(groups.map(g => [g.machineId, g.site])).toEqual([
      ['edge-node', null],
      ['gateway-box', 'cloud'],
      ['gpu-box-2', 'cloud'],
      ['mac-studio', null],
    ]);
  });

  it('does not let the site change the machine order (the card groups by site)', () => {
    const ids = groupRunningModels([
      m('mac-studio', 'Mac Studio', 'a', undefined, 'lab'),
      m('gateway-box', 'Gateway Box', 'b', undefined, 'cloud'),
      m('edge-node', 'Edge Node', 'c', undefined, 'lab'),
    ]).map(g => g.machineId);
    expect(ids).toEqual(['edge-node', 'gateway-box', 'mac-studio']);
  });

  it('sorts models inside a machine by the label shown, by letter rather than byte', () => {
    const [group] = groupRunningModels([
      m('mac-studio', 'Mac Studio', 'Llama-3.3-70B-Instruct-Q4_K_M'),
      m('mac-studio', 'Mac Studio', 'mlx-community/Meta-Llama-3.1-8B-Instruct-4bit', 'Meta-Llama-3.1-8B-Instruct-4bit'),
      m('mac-studio', 'Mac Studio', 'support-bot'),
      m('mac-studio', 'Mac Studio', 'invoice-extractor'),
      m('mac-studio', 'Mac Studio', 'mlx-community/Mistral-7B-Instruct-v0.3-4bit'),
      // No displayName: sorts by the label shown (Gemma…), not by "mlx-community/".
      m('mac-studio', 'Mac Studio', 'mlx-community/Gemma-3-27B-4bit'),
      // The displayName wins: sorts as "deepseek-r1…", not "ollama-cache:…".
      m('mac-studio', 'Mac Studio', 'ollama-cache:deepseek-r1:70b', 'deepseek-r1:70b'),
    ]);
    expect(group.models.map(x => x.name)).toEqual([
      'ollama-cache:deepseek-r1:70b',
      'mlx-community/Gemma-3-27B-4bit',
      'invoice-extractor',
      'Llama-3.3-70B-Instruct-Q4_K_M',
      'mlx-community/Meta-Llama-3.1-8B-Instruct-4bit',
      'mlx-community/Mistral-7B-Instruct-v0.3-4bit',
      'support-bot',
    ]);
  });

  it('returns no groups for no models', () => {
    expect(groupRunningModels([])).toEqual([]);
  });
});
