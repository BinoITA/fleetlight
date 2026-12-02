import { describe, it, expect } from 'vitest';
import { selectBlindCandidates, isAggregatorCatalog, isExoCatalog, exoLoadedModelIds, parseEtime, isOllamaRunner, NEVER_PROBE_PORTS } from '../instances.js';

type Listener = { port: number; protocol: 'tcp' | 'udp'; address: string; pid?: number; processName?: string };

const tcp = (port: number, pid?: number, address = '*'): Listener => ({ port, protocol: 'tcp', address, pid });

const OPTS = { agentPort: 3001 };

describe('selectBlindCandidates', () => {
  it('probes an unrecognized listener on an arbitrary port as openai-compat', () => {
    // mac-studio: a custom model_server.py (FastAPI) serving `invoice-extractor`
    // on :8093 — no cmdline regex matches, and 8093 was not on the old
    // hard-coded suspect list, so the dashboard never saw it.
    const out = selectBlindCandidates([tcp(8093, 1348)], new Set(), OPTS);
    expect(out).toEqual([{ backend: 'openai-compat', port: 8093, pid: 1348 }]);
  });

  it('keeps the well-known backend hints for LM Studio and ollama ports', () => {
    const out = selectBlindCandidates([tcp(1234, 459), tcp(11434, 1123)], new Set(), OPTS);
    expect(out).toEqual([
      { backend: 'lmstudio', port: 1234, pid: 459 },
      { backend: 'ollama', port: 11434, pid: 1123 },
    ]);
  });

  it('skips ports already claimed by the process or docker scan', () => {
    const out = selectBlindCandidates([tcp(8081, 1346), tcp(8093, 1348)], new Set([8081]), OPTS);
    expect(out.map(c => c.port)).toEqual([8093]);
  });

  it('never probes the agent itself, udp listeners, or privileged/system ports', () => {
    const listeners: Listener[] = [
      tcp(3001, 352),                                   // the agent
      { port: 5353, protocol: 'udp', address: '*' },    // mDNS
      tcp(22), tcp(53), tcp(631),                       // ssh / dns / cups
    ];
    expect(selectBlindCandidates(listeners, new Set(), OPTS)).toEqual([]);
  });

  it('never probes well-known database / broker ports (avoids protocol-error log noise)', () => {
    const listeners = [5432, 3306, 6379, 27017, 9092].map(p => tcp(p, 1020));
    expect(selectBlindCandidates(listeners, new Set(), OPTS)).toEqual([]);
    for (const p of [5432, 3306, 6379, 27017, 9092]) expect(NEVER_PROBE_PORTS.has(p)).toBe(true);
  });

  it('honours an operator exclude list', () => {
    const out = selectBlindCandidates([tcp(8093, 1348), tcp(8766, 2)], new Set(), {
      ...OPTS,
      excludePorts: new Set([8766]),
    });
    expect(out.map(c => c.port)).toEqual([8093]);
  });

  it('collapses a dual-stack listener (v4 + v6 rows) to one candidate', () => {
    const out = selectBlindCandidates([tcp(8093, 1348, '*'), tcp(8093, 1348, '::1')], new Set(), OPTS);
    expect(out).toHaveLength(1);
  });

  it('leaves out ports the backoff says to skip', () => {
    const out = selectBlindCandidates([tcp(8093, 1348), tcp(8766, 2)], new Set(), {
      ...OPTS,
      shouldSkip: (port) => port === 8766,
    });
    expect(out.map(c => c.port)).toEqual([8093]);
  });
});

describe('isAggregatorCatalog', () => {
  it('recognizes the fleetlight dashboard gateway catalog by its extension fields', () => {
    // The dashboard's own /v1/models (on :3030 next to the mac-studio agent) lists
    // the whole fleet. Blind-probing it would report every fleet model as served
    // by the dashboard host — and route gateway traffic back into itself.
    expect(isAggregatorCatalog([
      { id: 'deepseek-v4-flash', object: 'model', owned_by: 'Mac Studio', backends: ['lmstudio'] },
    ])).toBe(true);
    expect(isAggregatorCatalog([
      { id: 'llama3', object: 'model', owned_by: 'alias', alias_for: 'llama3:latest' },
    ])).toBe(true);
  });

  it('accepts a plain OpenAI-shaped catalog', () => {
    expect(isAggregatorCatalog([{ id: 'invoice-extractor', object: 'model' }])).toBe(false);
    expect(isAggregatorCatalog([{ id: 'x', object: 'model', created: 1, owned_by: 'vllm' }])).toBe(false);
  });
});

describe('exo catalog handling', () => {
  // exo (:52415 on a Mac) answers /v1/models with its full
  // *downloadable* catalog (54 entries, `owned_by: "exo"`), not what is
  // loaded. Reporting those as running would flood the Models page and let
  // the gateway route a request to exo — which would start a 276 GB download.
  const catalog = [
    { id: 'mlx-community/Llama-3.3-70B-Instruct-4bit', object: 'model', owned_by: 'exo', storage_size_megabytes: 38769 },
    { id: 'mlx-community/GLM-4.7-4bit', object: 'model', owned_by: 'exo' },
  ];

  it('recognizes an exo catalog', () => {
    expect(isExoCatalog(catalog)).toBe(true);
    expect(isExoCatalog([{ id: 'invoice-extractor', object: 'model' }])).toBe(false);
    expect(isExoCatalog([{ id: 'x', object: 'model', owned_by: 'vllm' }])).toBe(false);
  });

  it('extracts loaded model ids from /state.instances regardless of nesting', () => {
    const state = {
      instances: {
        'inst-1': { MlxRing: { instanceId: 'inst-1', shardAssignments: { modelId: 'mlx-community/GLM-4.7-4bit', runnerToShard: {} } } },
        'inst-2': { MlxRing: { shardAssignments: { modelId: 'mlx-community/GLM-4.7-4bit' } } },
      },
      // Pending downloads also carry modelId — they must NOT count as loaded.
      downloads: { node: [{ DownloadPending: { shardMetadata: { modelCard: { modelId: 'mlx-community/Llama-3.3-70B-Instruct-4bit' } } } }] },
    };
    expect(exoLoadedModelIds(state)).toEqual(['mlx-community/GLM-4.7-4bit']);
  });

  it('reports nothing loaded for an idle exo, a malformed state, or no state at all', () => {
    expect(exoLoadedModelIds({ instances: {}, downloads: {} })).toEqual([]);
    expect(exoLoadedModelIds({ instances: 'nope' })).toEqual([]);
    expect(exoLoadedModelIds(null)).toEqual([]);
  });
});

describe('parseEtime', () => {
  it('parses every ps etime form', () => {
    expect(parseEtime('45')).toBe(45);
    expect(parseEtime('03:07')).toBe(187);
    expect(parseEtime('01:02:03')).toBe(3723);
    expect(parseEtime('2-01:02:03')).toBe(2 * 86400 + 3723);
    expect(parseEtime('garbage')).toBeUndefined();
  });
});

describe('isOllamaRunner', () => {
  // mac-studio: Ollama's bundled llama-server (pid 14360, child of
  // `ollama serve` pid 1123) showed up as a second llama.cpp endpoint named
  // by its blob sha256 on ephemeral port 64750.
  const ollama = { pid: 1123, ppid: 1, cmdline: '/Applications/Ollama.app/Contents/Resources/ollama serve' };
  const runner = {
    pid: 14360, ppid: 1123,
    cmdline: '/Applications/Ollama.app/Contents/Resources/llama-server --model /Users/Shared/OllamaModels/blobs/sha256-2049f5674b1e92b4464e5729975c9689fcfbf0b0e4443ccf10b5339f370f9a54 --port 64750 --host 127.0.0.1',
  };
  const byPid = new Map([[ollama.pid, ollama], [runner.pid, runner]]);

  it('recognizes the runner by its blob path even without the parent', () => {
    expect(isOllamaRunner(runner, new Map())).toBe(true);
  });

  it('recognizes a runner parented to ollama serve', () => {
    const r = { pid: 2, ppid: 1123, cmdline: '/x/llama-server --model /tmp/m.gguf --port 5' };
    expect(isOllamaRunner(r, byPid)).toBe(true);
  });

  it('leaves a normal llama-server alone', () => {
    const r = { pid: 1346, ppid: 1309, cmdline: '/Users/alice/llama.cpp/build/bin/llama-server -m ./models/Phi-3.5-mini-instruct-Q4_K_M.gguf --port 8081' };
    expect(isOllamaRunner(r, byPid)).toBe(false);
  });
});
