import { createHash } from 'node:crypto';
import type { Incident, MachineSpecs, Model, ModelInstance, NetworkService, Port, Service } from '@fleetlight/shared';

// The synthetic machines of `pnpm demo`: four hand-written ones (the default
// fleet), plus generated extras for `pnpm demo --machines N` (buildFleet, at
// the end of this file). Everything here is made up:
// hosts gpu-box-1, mac-studio, edge-node and old-box; users alice and bob;
// the workloads invoice-extractor, support-bot and embeddings-svc; addresses
// only from 10.0.0.0/24 and the documentation ranges (RFC 5737). Model names
// are real public models.
//
// The fake agents listen on 127.0.0.1 (the dashboard must reach them), so
// each one registers ip 127.0.0.1 plus a lanIp in the documentation range
// 192.0.2.0/24. The dashboard dials the ip and shows the lanIp in its place
// (machineAddress). The documentation range, not 10.0.0.0/24: the dashboard
// probes a down machine's lanIp, and that must never reach a real host on the
// visitor's network.

export type Site = 'lab' | 'cloud';

/** NVIDIA cards, as the agent reports them from nvidia-smi: mean utilisation, summed VRAM. */
export interface GpuProfile {
  count: number;
  util: { idle: number; busy: number };
  /** VRAM in GB, summed over the cards. vLLM preallocates, so "used" sits near its share. */
  memTotalGb: number;
  memUsedGb: number;
  temp: { idle: number; perUtil: number };
}

/** Where each metric idles, and where it heads under full gateway load. */
export interface MetricProfile {
  cpu: { idle: number; busy: number };
  ramGb: { total: number; idle: number; busy: number };
  diskGb: { total: number; used: number };
  gpu?: GpuProfile;
  /** Absent: the host reports no CPU temperature (Apple Silicon without sudo). */
  cpuTemp?: { idle: number; perUtil: number };
  /** Bytes per second, as the agent reports them (a rate, not a counter). */
  netBytes: { inIdle: number; inBusy: number; outIdle: number; outBusy: number };
}

/** A model server the fake agent pretends to run, behind its /v1/proxy/<port>. */
export interface ServedInstance extends Omit<ModelInstance, 'startedAt'> {
  startedAgoMs: number;
  /** Decode speed and time to first token of the simulated server. */
  tokPerSec: number;
  ttftMs: number;
}

export type DiskModel = Omit<Model, 'id' | 'machineId' | 'backendId' | 'lastSeen'>;

export interface ContainerDef {
  id: string;
  name: string;
  image: string;
  state: 'running' | 'exited';
  exitCode?: number;
  ports: string[];
  createdAgoMs: number;
  /** Since when it has been up (running) or since it exited. */
  changedAgoMs: number;
}

export interface ImageDef { id: string; repository: string; tag: string; size: number; createdAgoMs: number }

export interface ProcessDef {
  pid: number;
  name: string;
  command: string;
  user: string;
  /** Typical CPU %, jittered per request. */
  cpuPercent: number;
  ramMb: number;
  gpuMemMb?: number;
}

export type IncidentDef = Omit<Incident, 'since'> & { ageMs: number };

export interface FleetMachine {
  /** Also the name: gpu-box-1, mac-studio, edge-node, old-box, then the generated gpu-box-N, mac-studio-N and edge-N. */
  id: string;
  name: string;
  site: Site;
  user: 'alice' | 'bob';
  platform: 'linux' | 'darwin';
  /** The fake agent's port on 127.0.0.1. */
  agentPort: number;
  /** Documentation-range address (192.0.2.0/24, then 198.51.100.0/24) the dashboard shows instead of 127.0.0.1. */
  lanIp: string;
  specs: MachineSpecs;
  bootAgoMs: number;
  codeMtime: string;
  profile: MetricProfile;
  instances: ServedInstance[];
  diskModels: DiskModel[];
  services: Omit<Service, 'machineId'>[];
  ports: Omit<Port, 'machineId'>[];
  networkServices: Omit<NetworkService, 'machineId'>[];
  /** null: docker is not installed (the agent answers available: false). */
  docker: { containers: ContainerDef[]; images: ImageDef[] } | null;
  processes: ProcessDef[];
  /** Static log tail per service name, container id or container name. */
  logs: Record<string, string[]>;
  incident?: IncidentDef;
  /** The agent stops pushing and closes its port this long after the start. */
  offlineAfterMs?: number;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const GB = 1024 ** 3;

const SYNTHETIC_RANGES = ['10.0.0.', '192.0.2.', '198.51.100.', '203.0.113.'];

/** True for addresses in 10.0.0.0/24 and the RFC 5737 documentation ranges. */
export function isSyntheticAddress(ip: string): boolean {
  const prefix = SYNTHETIC_RANGES.find(p => ip.startsWith(p));
  if (!prefix) return false;
  const last = ip.slice(prefix.length);
  return /^\d{1,3}$/.test(last) && Number(last) <= 255;
}

const AGENT_CODE_MTIME = '2026-11-12T09:30:00.000Z';

// Same texts as the agent's recipes (packages/agent/src/incidents/recipes.ts).
const OBSERVE_MODE = 'observe mode: fixes for crash-loop are not enabled on this agent (incidentFixes in the agent config file)';
const LLAMA_VISION = 'com.alice.llama-vision';
const DOMAIN_TARGET = `gui/501/${LLAMA_VISION}`;

const gpuBox1: FleetMachine = {
  id: 'gpu-box-1',
  name: 'gpu-box-1',
  site: 'cloud',
  user: 'alice',
  platform: 'linux',
  agentPort: 3101,
  lanIp: '192.0.2.11',
  specs: {
    cpu: 'AMD EPYC 7443P (48 cores)',
    gpu: '2× NVIDIA L40S (48 GB each)',
    ram: '256 GB',
    disk: '3.8 TB',
    os: 'Ubuntu 22.04',
  },
  bootAgoMs: 12 * DAY + 5 * HOUR,
  codeMtime: AGENT_CODE_MTIME,
  profile: {
    cpu: { idle: 6, busy: 38 },
    ramGb: { total: 256, idle: 74, busy: 82 },
    diskGb: { total: 3840, used: 1712 },
    gpu: { count: 2, util: { idle: 2, busy: 81 }, memTotalGb: 96, memUsedGb: 86.4, temp: { idle: 34, perUtil: 0.42 } },
    cpuTemp: { idle: 41, perUtil: 0.35 },
    netBytes: { inIdle: 40_000, inBusy: 3_000_000, outIdle: 25_000, outBusy: 2_200_000 },
  },
  instances: [
    {
      port: 8000, backend: 'vllm', pid: 41822, endpoint: 'http://127.0.0.1:8000',
      modelNames: ['meta-llama/Llama-3.1-8B-Instruct'], loadedModelNames: ['meta-llama/Llama-3.1-8B-Instruct'],
      contextLength: 32768, ramMb: 7340, gpuMb: 43180, startedAgoMs: 3 * DAY + 2 * HOUR,
      detectionMethod: 'docker', supervisor: 'docker',
      cmdline: 'python3 -m vllm.entrypoints.openai.api_server --model meta-llama/Llama-3.1-8B-Instruct --port 8000 --max-model-len 32768 --gpu-memory-utilization 0.90',
      tokPerSec: 92, ttftMs: 70,
    },
    {
      port: 8001, backend: 'vllm', pid: 41907, endpoint: 'http://127.0.0.1:8001',
      modelNames: ['mistralai/Mistral-7B-Instruct-v0.3'], loadedModelNames: ['mistralai/Mistral-7B-Instruct-v0.3'],
      contextLength: 32768, ramMb: 7110, gpuMb: 43020, startedAgoMs: 3 * DAY + 2 * HOUR,
      detectionMethod: 'docker', supervisor: 'docker',
      cmdline: 'python3 -m vllm.entrypoints.openai.api_server --model mistralai/Mistral-7B-Instruct-v0.3 --port 8001 --max-model-len 32768 --gpu-memory-utilization 0.90',
      tokPerSec: 98, ttftMs: 65,
    },
  ],
  diskModels: [
    {
      name: 'hf:microsoft/phi-4', displayName: 'microsoft/phi-4', type: 'text',
      status: 'discovered', backend: 'disk', source: 'huggingface', fileSizeBytes: Math.round(29.3 * GB),
      path: '/home/alice/.cache/huggingface/hub/models--microsoft--phi-4',
    },
  ],
  services: [
    { name: 'containerd.service', description: 'containerd container runtime', status: 'active', scope: 'system' },
    { name: 'cron.service', description: 'Regular background program processing daemon', status: 'active', scope: 'system' },
    { name: 'docker.service', description: 'Docker Application Container Engine', status: 'active', scope: 'system' },
    { name: 'fleetlight-agent.service', description: 'Fleetlight agent', status: 'active', scope: 'system' },
    { name: 'nvidia-persistenced.service', description: 'NVIDIA Persistence Daemon', status: 'active', scope: 'system' },
    { name: 'ssh.service', description: 'OpenBSD Secure Shell server', status: 'active', scope: 'system' },
    { name: 'systemd-journald.service', description: 'Journal Service', status: 'active', scope: 'system' },
    { name: 'unattended-upgrades.service', description: 'Unattended Upgrades Shutdown', status: 'inactive', scope: 'system' },
  ],
  ports: [
    { port: 22, protocol: 'tcp', processName: 'sshd', pid: 1022, address: '0.0.0.0' },
    { port: 3101, protocol: 'tcp', processName: 'node', pid: 2210, address: '*' },
    { port: 8000, protocol: 'tcp', processName: 'docker-proxy', pid: 41790, address: '0.0.0.0' },
    { port: 8001, protocol: 'tcp', processName: 'docker-proxy', pid: 41871, address: '0.0.0.0' },
    { port: 8070, protocol: 'tcp', processName: 'docker-proxy', pid: 52011, address: '0.0.0.0' },
  ],
  networkServices: [
    { name: 'ssh.service', processName: 'sshd', unit: 'ssh.service', ports: [22], addresses: ['0.0.0.0'], exposure: 'network', pid: 1022, supervisor: 'systemd', cmdline: 'sshd: /usr/sbin/sshd -D [listener] 0 of 10-100 startups' },
    { name: 'fleetlight-agent.service', processName: 'node', unit: 'fleetlight-agent.service', ports: [3101], addresses: ['*'], exposure: 'network', pid: 2210, supervisor: 'systemd', cmdline: '/usr/bin/node /opt/fleetlight/agent/current/agent.mjs' },
    { name: 'vllm-llama31-8b', unit: 'vllm-llama31-8b', ports: [8000], addresses: ['0.0.0.0'], exposure: 'network', supervisor: 'docker' },
    { name: 'vllm-mistral-7b', unit: 'vllm-mistral-7b', ports: [8001], addresses: ['0.0.0.0'], exposure: 'network', supervisor: 'docker' },
    { name: 'invoice-extractor', unit: 'invoice-extractor', ports: [8070], addresses: ['0.0.0.0'], exposure: 'network', supervisor: 'docker' },
  ],
  docker: {
    containers: [
      { id: '3f9c2a7d1b44', name: 'vllm-llama31-8b', image: 'vllm/vllm-openai:v0.6.4.post1', state: 'running', ports: ['0.0.0.0:8000->8000/tcp'], createdAgoMs: 9 * DAY, changedAgoMs: 3 * DAY + 2 * HOUR },
      { id: '8a41e0c6f2d9', name: 'vllm-mistral-7b', image: 'vllm/vllm-openai:v0.6.4.post1', state: 'running', ports: ['0.0.0.0:8001->8001/tcp'], createdAgoMs: 9 * DAY, changedAgoMs: 3 * DAY + 2 * HOUR },
      { id: 'c27b95e3a810', name: 'invoice-extractor', image: 'invoice-extractor:1.4.2', state: 'running', ports: ['0.0.0.0:8070->8070/tcp'], createdAgoMs: 6 * DAY, changedAgoMs: 6 * DAY },
    ],
    images: [
      { id: '5d1e9b0c2a47', repository: 'vllm/vllm-openai', tag: 'v0.6.4.post1', size: Math.round(9.8 * GB), createdAgoMs: 24 * DAY },
      { id: 'a7f03c81e9d2', repository: 'invoice-extractor', tag: '1.4.2', size: 412_000_000, createdAgoMs: 6 * DAY },
      { id: '19c3d7a40b6e', repository: 'invoice-extractor', tag: '1.4.1', size: 409_000_000, createdAgoMs: 15 * DAY },
    ],
  },
  processes: [
    { pid: 41822, name: 'python3', command: 'python3 -m vllm.entrypoints.openai.api_server --model meta-llama/Llama-3.1-8B-Instruct --port 8000', user: 'root', cpuPercent: 14, ramMb: 7340, gpuMemMb: 43180 },
    { pid: 41907, name: 'python3', command: 'python3 -m vllm.entrypoints.openai.api_server --model mistralai/Mistral-7B-Instruct-v0.3 --port 8001', user: 'root', cpuPercent: 11, ramMb: 7110, gpuMemMb: 43020 },
    { pid: 52044, name: 'node', command: 'node dist/server.js', user: 'alice', cpuPercent: 2.1, ramMb: 310 },
    { pid: 1188, name: 'dockerd', command: '/usr/bin/dockerd -H fd:// --containerd=/run/containerd/containerd.sock', user: 'root', cpuPercent: 0.8, ramMb: 142 },
    { pid: 2210, name: 'node', command: '/usr/bin/node /opt/fleetlight/agent/current/agent.mjs', user: 'alice', cpuPercent: 0.6, ramMb: 96 },
    { pid: 1003, name: 'containerd', command: '/usr/bin/containerd', user: 'root', cpuPercent: 0.3, ramMb: 61 },
    { pid: 412, name: 'systemd-journald', command: '/lib/systemd/systemd-journald', user: 'root', cpuPercent: 0.1, ramMb: 38 },
    { pid: 1022, name: 'sshd', command: 'sshd: /usr/sbin/sshd -D [listener] 0 of 10-100 startups', user: 'root', cpuPercent: 0.0, ramMb: 9 },
  ],
  logs: {
    'vllm-llama31-8b': [
      'INFO:     Started server process [1]',
      'INFO:     Uvicorn running on http://0.0.0.0:8000 (Press CTRL+C to quit)',
      'INFO 11-18 09:12:40 metrics.py:349] Avg prompt throughput: 412.6 tokens/s, Avg generation throughput: 88.1 tokens/s, Running: 2 reqs, Swapped: 0 reqs, Pending: 0 reqs, GPU KV cache usage: 3.1%, CPU KV cache usage: 0.0%.',
      'INFO:     172.17.0.1:51234 - "POST /v1/chat/completions HTTP/1.1" 200 OK',
    ],
    'vllm-mistral-7b': [
      'INFO:     Started server process [1]',
      'INFO:     Uvicorn running on http://0.0.0.0:8001 (Press CTRL+C to quit)',
      'INFO:     172.17.0.1:50122 - "POST /v1/chat/completions HTTP/1.1" 200 OK',
    ],
    'invoice-extractor': [
      '[invoice-extractor] listening on :8070',
      '[invoice-extractor] job 18233: 3 pages, model meta-llama/Llama-3.1-8B-Instruct, 1.4 s',
      '[invoice-extractor] job 18234: 1 page, model meta-llama/Llama-3.1-8B-Instruct, 0.6 s',
    ],
    'docker.service': ['Started Docker Application Container Engine.', 'API listen on /run/docker.sock'],
    'fleetlight-agent.service': ['[agent] listening on 0.0.0.0:3101', '[agent] registered with the dashboard as gpu-box-1'],
  },
};

const macStudio: FleetMachine = {
  id: 'mac-studio',
  name: 'mac-studio',
  site: 'lab',
  user: 'alice',
  platform: 'darwin',
  agentPort: 3102,
  lanIp: '192.0.2.21',
  specs: {
    cpu: 'Apple M2 Ultra (24 cores)',
    gpu: 'Apple M2 Ultra (76-core GPU)',
    ram: '192 GB',
    disk: '2 TB',
    os: 'macOS 15.1',
  },
  bootAgoMs: 3 * DAY + 7 * HOUR,
  codeMtime: AGENT_CODE_MTIME,
  profile: {
    cpu: { idle: 5, busy: 34 },
    // Unified memory: the models live in RAM, there is no separate VRAM.
    ramGb: { total: 192, idle: 61, busy: 67 },
    diskGb: { total: 1862, used: 1210 },
    netBytes: { inIdle: 15_000, inBusy: 1_200_000, outIdle: 9_000, outBusy: 900_000 },
  },
  instances: [
    {
      port: 8080, backend: 'mlx', pid: 3311, endpoint: 'http://127.0.0.1:8080',
      modelNames: ['mlx-community/Qwen2.5-7B-Instruct-4bit'], loadedModelNames: ['mlx-community/Qwen2.5-7B-Instruct-4bit'],
      ramMb: 5120, startedAgoMs: 2 * DAY + 4 * HOUR,
      detectionMethod: 'process', supervisor: 'launchd',
      cmdline: '/Users/alice/.venv/bin/python3 -m mlx_lm.server --model mlx-community/Qwen2.5-7B-Instruct-4bit --port 8080',
      tokPerSec: 58, ttftMs: 120,
    },
    {
      port: 8081, backend: 'llamacpp', pid: 3378, endpoint: 'http://127.0.0.1:8081',
      modelNames: ['Phi-3.5-mini-instruct-Q4_K_M'], loadedModelNames: ['Phi-3.5-mini-instruct-Q4_K_M'],
      contextLength: 8192, ramMb: 2600, startedAgoMs: 2 * DAY + 4 * HOUR,
      detectionMethod: 'process', supervisor: 'launchd',
      cmdline: '/opt/homebrew/bin/llama-server -m /Users/alice/models/Phi-3.5-mini-instruct-Q4_K_M.gguf --port 8081 -c 8192 -ngl 99',
      modelDetails: { 'Phi-3.5-mini-instruct-Q4_K_M': { quantization: 'Q4_K_M' } },
      tokPerSec: 74, ttftMs: 90,
    },
  ],
  diskModels: [
    {
      name: 'gguf:Mistral-7B-Instruct-v0.3', displayName: 'Mistral-7B-Instruct-v0.3', type: 'text', quantization: 'Q4_K_M',
      status: 'discovered', backend: 'disk', source: 'gguf', fileSizeBytes: 4_372_812_000,
      path: '/Users/alice/models/Mistral-7B-Instruct-v0.3-Q4_K_M.gguf',
    },
    {
      name: 'hf:mlx-community/Llama-3.2-3B-Instruct-4bit', displayName: 'mlx-community/Llama-3.2-3B-Instruct-4bit', type: 'text',
      status: 'discovered', backend: 'disk', source: 'huggingface', fileSizeBytes: 1_810_000_000,
      path: '/Users/alice/.cache/huggingface/hub/models--mlx-community--Llama-3.2-3B-Instruct-4bit',
    },
  ],
  services: [
    { name: 'com.alice.llama-server', status: 'active', pid: 3378, scope: 'user' },
    { name: LLAMA_VISION, status: 'failed', pid: null, scope: 'user' },
    { name: 'com.alice.mlx-server', status: 'active', pid: 3311, scope: 'user' },
    { name: 'com.alice.support-bot', status: 'active', pid: 3502, scope: 'user' },
    { name: 'dev.fleetlight.agent', status: 'active', pid: 1904, scope: 'user' },
    { name: 'homebrew.mxcl.redis', status: 'active', pid: 1712, scope: 'user' },
  ],
  ports: [
    { port: 3102, protocol: 'tcp', processName: 'node', pid: 1904, address: '*' },
    { port: 6379, protocol: 'tcp', processName: 'redis-server', pid: 1712, address: '127.0.0.1' },
    { port: 8080, protocol: 'tcp', processName: 'Python', pid: 3311, address: '127.0.0.1' },
    { port: 8081, protocol: 'tcp', processName: 'llama-server', pid: 3378, address: '*' },
    { port: 8090, protocol: 'tcp', processName: 'node', pid: 3502, address: '*' },
  ],
  networkServices: [
    { name: 'dev.fleetlight.agent', processName: 'node', unit: 'dev.fleetlight.agent', ports: [3102], addresses: ['*'], exposure: 'network', pid: 1904, supervisor: 'launchd', cmdline: '/opt/homebrew/bin/node /Users/alice/Library/Application Support/Fleetlight/agent/current/agent.mjs' },
    { name: 'homebrew.mxcl.redis', processName: 'redis-server', unit: 'homebrew.mxcl.redis', ports: [6379], addresses: ['127.0.0.1'], exposure: 'loopback', pid: 1712, supervisor: 'launchd', cmdline: '/opt/homebrew/opt/redis/bin/redis-server 127.0.0.1:6379' },
    { name: 'com.alice.mlx-server', processName: 'Python', unit: 'com.alice.mlx-server', ports: [8080], addresses: ['127.0.0.1'], exposure: 'loopback', pid: 3311, supervisor: 'launchd', cmdline: '/Users/alice/.venv/bin/python3 -m mlx_lm.server --model mlx-community/Qwen2.5-7B-Instruct-4bit --port 8080' },
    { name: 'com.alice.llama-server', processName: 'llama-server', unit: 'com.alice.llama-server', ports: [8081], addresses: ['*'], exposure: 'network', pid: 3378, supervisor: 'launchd', cmdline: '/opt/homebrew/bin/llama-server -m /Users/alice/models/Phi-3.5-mini-instruct-Q4_K_M.gguf --port 8081 -c 8192 -ngl 99' },
    { name: 'com.alice.support-bot', processName: 'node', unit: 'com.alice.support-bot', ports: [8090], addresses: ['*'], exposure: 'network', pid: 3502, supervisor: 'launchd', cmdline: 'node /Users/alice/support-bot/dist/index.js' },
  ],
  docker: null,
  processes: [
    { pid: 3311, name: 'Python', command: '/Users/alice/.venv/bin/python3 -m mlx_lm.server --model mlx-community/Qwen2.5-7B-Instruct-4bit --port 8080', user: 'alice', cpuPercent: 9, ramMb: 5120 },
    { pid: 3378, name: 'llama-server', command: '/opt/homebrew/bin/llama-server -m /Users/alice/models/Phi-3.5-mini-instruct-Q4_K_M.gguf --port 8081 -c 8192 -ngl 99', user: 'alice', cpuPercent: 4, ramMb: 2600 },
    { pid: 412, name: 'WindowServer', command: '/System/Library/PrivateFrameworks/SkyLight.framework/Resources/WindowServer -daemon', user: '_windowserver', cpuPercent: 2.4, ramMb: 410 },
    { pid: 3502, name: 'node', command: 'node /Users/alice/support-bot/dist/index.js', user: 'alice', cpuPercent: 1.2, ramMb: 182 },
    { pid: 1904, name: 'node', command: '/opt/homebrew/bin/node /Users/alice/Library/Application Support/Fleetlight/agent/current/agent.mjs', user: 'alice', cpuPercent: 0.5, ramMb: 91 },
    { pid: 1712, name: 'redis-server', command: '/opt/homebrew/opt/redis/bin/redis-server 127.0.0.1:6379', user: 'alice', cpuPercent: 0.2, ramMb: 12 },
  ],
  logs: {
    'com.alice.mlx-server': [
      '2026-11-18 09:10:02,114 - INFO - Starting httpd at 127.0.0.1 on port 8080...',
      '127.0.0.1 - - [18/Nov/2026 09:12:11] "POST /v1/chat/completions HTTP/1.1" 200 -',
    ],
    'com.alice.llama-server': [
      'main: server is listening on http://0.0.0.0:8081 - starting the main loop',
      'srv  update_slots: all slots are idle',
    ],
    [LLAMA_VISION]: [
      'llama_model_load: error loading model: failed to open /Users/alice/models/Qwen2-VL-7B-Instruct-Q4_K_M.gguf: No such file or directory',
      'llama_load_model_from_file: failed to load model',
      'main: error: unable to load model',
    ],
    'com.alice.support-bot': [
      '[support-bot] connected to redis at 127.0.0.1:6379',
      '[support-bot] answering with mlx-community/Qwen2.5-7B-Instruct-4bit via the gateway',
    ],
    'dev.fleetlight.agent': ['[agent] listening on 0.0.0.0:3102', '[agent] registered with the dashboard as mac-studio'],
  },
  incident: {
    ageMs: 7 * MIN,
    key: `crash-loop:launchd:${LLAMA_VISION}`,
    playbook: 'crash-loop',
    severity: 'critical',
    title: `${LLAMA_VISION} keeps restarting (9 restarts in 10 min)`,
    summary: `The launchd service ${LLAMA_VISION} is restarting over and over. The log tail usually says why.`,
    evidence: [
      { label: 'supervisor', value: 'launchd' },
      { label: 'status', value: 'spawn scheduled' },
      { label: 'restarts in the last 10 min', value: '9' },
      { label: 'restarts total', value: '214' },
      { label: 'last exit', value: '1' },
    ],
    logTail: [
      'llama_model_load: error loading model: failed to open /Users/alice/models/Qwen2-VL-7B-Instruct-Q4_K_M.gguf: No such file or directory',
      'llama_load_model_from_file: failed to load model',
      'common_init_from_params: failed to load model \'/Users/alice/models/Qwen2-VL-7B-Instruct-Q4_K_M.gguf\'',
      'main: error: unable to load model',
    ],
    ports: [8082],
    fixes: [
      {
        id: 'stop', label: 'Stop',
        description: 'Stop the service. pm2 apps come back at the next login (the pm2 LaunchAgent starts its ecosystem file); LaunchAgents at the next login; systemd units at the next boot if enabled.',
        commands: [`launchctl bootout ${DOMAIN_TARGET}`],
        touchesModels: true, needsPassword: false, enabled: false, disabledReason: OBSERVE_MODE,
      },
      {
        id: 'stop-disable', label: 'Stop and disable',
        description: 'Stop the service and keep it from starting again at the next login or boot.',
        commands: [`launchctl bootout ${DOMAIN_TARGET}`, `launchctl disable ${DOMAIN_TARGET}`],
        touchesModels: true, needsPassword: false, enabled: false, disabledReason: OBSERVE_MODE,
      },
      {
        id: 'restart', label: 'Restart',
        description: 'Restart the service once, for a failure that may be transient.',
        commands: [`launchctl kickstart -k ${DOMAIN_TARGET}`],
        touchesModels: true, needsPassword: false, enabled: false, disabledReason: OBSERVE_MODE,
      },
    ],
  },
};

const edgeNode: FleetMachine = {
  id: 'edge-node',
  name: 'edge-node',
  site: 'lab',
  user: 'bob',
  platform: 'linux',
  agentPort: 3103,
  lanIp: '192.0.2.22',
  specs: {
    cpu: 'Intel Core i5-1340P (16 cores)',
    ram: '32 GB',
    disk: '512 GB',
    os: 'Debian GNU/Linux 12',
  },
  bootAgoMs: 41 * DAY,
  codeMtime: AGENT_CODE_MTIME,
  profile: {
    // CPU inference: Ollama load shows up on the CPU.
    cpu: { idle: 9, busy: 72 },
    ramGb: { total: 32, idle: 9.5, busy: 13.5 },
    diskGb: { total: 476, used: 141 },
    cpuTemp: { idle: 44, perUtil: 0.4 },
    netBytes: { inIdle: 8_000, inBusy: 600_000, outIdle: 6_000, outBusy: 1_500_000 },
  },
  instances: [
    {
      port: 11434, backend: 'ollama', pid: 902, endpoint: 'http://127.0.0.1:11434',
      modelNames: ['llama3.2:3b', 'nomic-embed-text:latest', 'qwen2.5:7b'],
      loadedModelNames: ['llama3.2:3b', 'nomic-embed-text:latest'],
      ramMb: 4100, startedAgoMs: 41 * DAY,
      detectionMethod: 'process', supervisor: 'systemd',
      cmdline: '/usr/local/bin/ollama serve',
      modelDetails: {
        'llama3.2:3b': { size: '3.2B', quantization: 'Q4_K_M' },
        'nomic-embed-text:latest': { size: '137M', quantization: 'F16' },
        'qwen2.5:7b': { size: '7.6B', quantization: 'Q4_K_M' },
      },
      tokPerSec: 21, ttftMs: 220,
    },
  ],
  diskModels: [],
  services: [
    { name: 'containerd.service', description: 'containerd container runtime', status: 'active', scope: 'system' },
    { name: 'cron.service', description: 'Regular background program processing daemon', status: 'active', scope: 'system' },
    { name: 'docker.service', description: 'Docker Application Container Engine', status: 'active', scope: 'system' },
    { name: 'fleetlight-agent.service', description: 'Fleetlight agent', status: 'active', scope: 'system' },
    { name: 'ollama.service', description: 'Ollama Service', status: 'active', scope: 'system' },
    { name: 'ssh.service', description: 'OpenBSD Secure Shell server', status: 'active', scope: 'system' },
  ],
  ports: [
    { port: 22, protocol: 'tcp', processName: 'sshd', pid: 688, address: '0.0.0.0' },
    { port: 3103, protocol: 'tcp', processName: 'node', pid: 1450, address: '*' },
    { port: 8085, protocol: 'tcp', processName: 'docker-proxy', pid: 23120, address: '0.0.0.0' },
    { port: 11434, protocol: 'tcp', processName: 'ollama', pid: 902, address: '127.0.0.1' },
  ],
  networkServices: [
    { name: 'ssh.service', processName: 'sshd', unit: 'ssh.service', ports: [22], addresses: ['0.0.0.0'], exposure: 'network', pid: 688, supervisor: 'systemd', cmdline: 'sshd: /usr/sbin/sshd -D [listener] 0 of 10-100 startups' },
    { name: 'fleetlight-agent.service', processName: 'node', unit: 'fleetlight-agent.service', ports: [3103], addresses: ['*'], exposure: 'network', pid: 1450, supervisor: 'systemd', cmdline: '/usr/bin/node /opt/fleetlight/agent/current/agent.mjs' },
    { name: 'ollama.service', processName: 'ollama', unit: 'ollama.service', ports: [11434], addresses: ['127.0.0.1'], exposure: 'loopback', pid: 902, supervisor: 'systemd', cmdline: '/usr/local/bin/ollama serve' },
    { name: 'embeddings-svc', unit: 'embeddings-svc', ports: [8085], addresses: ['0.0.0.0'], exposure: 'network', supervisor: 'docker' },
  ],
  docker: {
    containers: [
      { id: 'e5d0a91c47b2', name: 'embeddings-svc', image: 'embeddings-svc:0.9.0', state: 'running', ports: ['0.0.0.0:8085->8085/tcp'], createdAgoMs: 20 * DAY, changedAgoMs: 20 * DAY },
    ],
    images: [
      { id: '7be2f1906c3a', repository: 'embeddings-svc', tag: '0.9.0', size: 188_000_000, createdAgoMs: 20 * DAY },
      { id: '0c4d8e2b17f5', repository: 'python', tag: '3.12-slim', size: 130_000_000, createdAgoMs: 34 * DAY },
    ],
  },
  processes: [
    { pid: 902, name: 'ollama', command: '/usr/local/bin/ollama serve', user: 'ollama', cpuPercent: 12, ramMb: 4100 },
    { pid: 23166, name: 'python3', command: 'python3 -m uvicorn app:app --host 0.0.0.0 --port 8085', user: 'root', cpuPercent: 1.6, ramMb: 220 },
    { pid: 734, name: 'dockerd', command: '/usr/bin/dockerd -H fd:// --containerd=/run/containerd/containerd.sock', user: 'root', cpuPercent: 0.4, ramMb: 88 },
    { pid: 1450, name: 'node', command: '/usr/bin/node /opt/fleetlight/agent/current/agent.mjs', user: 'bob', cpuPercent: 0.7, ramMb: 84 },
    { pid: 688, name: 'sshd', command: 'sshd: /usr/sbin/sshd -D [listener] 0 of 10-100 startups', user: 'root', cpuPercent: 0.0, ramMb: 7 },
  ],
  logs: {
    'ollama.service': [
      'Listening on 127.0.0.1:11434 (version 0.4.2)',
      '[GIN] 2026/11/18 - 09:11:52 | 200 |  412.338ms |       127.0.0.1 | POST     "/v1/embeddings"',
      '[GIN] 2026/11/18 - 09:11:58 | 200 |  2.104511s |       127.0.0.1 | POST     "/v1/chat/completions"',
    ],
    'embeddings-svc': [
      'INFO:     Uvicorn running on http://0.0.0.0:8085 (Press CTRL+C to quit)',
      'INFO:     embedded 32 chunks with nomic-embed-text in 0.41 s',
    ],
    'fleetlight-agent.service': ['[agent] listening on 0.0.0.0:3103', '[agent] registered with the dashboard as edge-node'],
  },
};

const oldBox: FleetMachine = {
  id: 'old-box',
  name: 'old-box',
  site: 'lab',
  user: 'bob',
  platform: 'linux',
  agentPort: 3104,
  // Once old-box has been silent for 2 min, the dashboard's down-path probe
  // (lib/alerts/pathProbe.ts) also tries this address (GET :3104/api/health,
  // 2 s timeout, at most every 30 s). 192.0.2.0/24 is reserved for
  // documentation, so the probe reaches no real host.
  lanIp: '192.0.2.24',
  specs: {
    cpu: 'Intel Xeon E5-2680 v4 (28 cores)',
    ram: '64 GB',
    disk: '2 TB',
    os: 'Ubuntu 20.04',
  },
  bootAgoMs: 97 * DAY,
  // An agent that was never updated: the Machines page shows the drift.
  codeMtime: '2026-09-02T16:05:00.000Z',
  profile: {
    cpu: { idle: 4, busy: 9 },
    ramGb: { total: 64, idle: 22, busy: 23 },
    diskGb: { total: 1863, used: 1544 },
    cpuTemp: { idle: 52, perUtil: 0.3 },
    netBytes: { inIdle: 4_000, inBusy: 20_000, outIdle: 3_000, outBusy: 15_000 },
  },
  instances: [],
  diskModels: [],
  services: [
    { name: 'backup-sync.service', description: 'Nightly backup sync', status: 'failed', scope: 'system' },
    { name: 'cron.service', description: 'Regular background program processing daemon', status: 'active', scope: 'system' },
    { name: 'docker.service', description: 'Docker Application Container Engine', status: 'active', scope: 'system' },
    { name: 'fleetlight-agent.service', description: 'Fleetlight agent', status: 'active', scope: 'system' },
    { name: 'postgresql@14-main.service', description: 'PostgreSQL Cluster 14-main', status: 'active', scope: 'system' },
    { name: 'ssh.service', description: 'OpenBSD Secure Shell server', status: 'active', scope: 'system' },
  ],
  ports: [
    { port: 22, protocol: 'tcp', processName: 'sshd', pid: 811, address: '0.0.0.0' },
    { port: 3005, protocol: 'tcp', processName: 'docker-proxy', pid: 7720, address: '0.0.0.0' },
    { port: 3104, protocol: 'tcp', processName: 'node', pid: 1302, address: '*' },
    { port: 5432, protocol: 'tcp', processName: 'postgres', pid: 1180, address: '127.0.0.1' },
  ],
  networkServices: [
    { name: 'ssh.service', processName: 'sshd', unit: 'ssh.service', ports: [22], addresses: ['0.0.0.0'], exposure: 'network', pid: 811, supervisor: 'systemd', cmdline: 'sshd: /usr/sbin/sshd -D [listener] 0 of 10-100 startups' },
    { name: 'fleetlight-agent.service', processName: 'node', unit: 'fleetlight-agent.service', ports: [3104], addresses: ['*'], exposure: 'network', pid: 1302, supervisor: 'systemd', cmdline: '/usr/bin/node /opt/fleetlight/agent/current/agent.mjs' },
    { name: 'postgresql@14-main.service', processName: 'postgres', unit: 'postgresql@14-main.service', ports: [5432], addresses: ['127.0.0.1'], exposure: 'loopback', pid: 1180, supervisor: 'systemd', cmdline: '/usr/lib/postgresql/14/bin/postgres -D /var/lib/postgresql/14/main' },
    { name: 'uptime-kuma', unit: 'uptime-kuma', ports: [3005], addresses: ['0.0.0.0'], exposure: 'network', supervisor: 'docker' },
  ],
  docker: {
    containers: [
      { id: '0b7e3c55d9a1', name: 'uptime-kuma', image: 'louislam/uptime-kuma:1', state: 'running', ports: ['0.0.0.0:3005->3001/tcp'], createdAgoMs: 80 * DAY, changedAgoMs: 80 * DAY },
      { id: '6d2f8b1e0c37', name: 'support-bot-staging', image: 'support-bot:0.7.0', state: 'exited', exitCode: 137, ports: [], createdAgoMs: 30 * DAY, changedAgoMs: 3 * DAY },
    ],
    images: [
      { id: '4a9b6c03d8e1', repository: 'louislam/uptime-kuma', tag: '1', size: 451_000_000, createdAgoMs: 120 * DAY },
      { id: 'd3e85a1f9c20', repository: 'support-bot', tag: '0.7.0', size: 236_000_000, createdAgoMs: 30 * DAY },
    ],
  },
  processes: [
    { pid: 1180, name: 'postgres', command: '/usr/lib/postgresql/14/bin/postgres -D /var/lib/postgresql/14/main', user: 'postgres', cpuPercent: 1.1, ramMb: 410 },
    { pid: 7750, name: 'node', command: 'node server/server.js', user: 'root', cpuPercent: 0.9, ramMb: 140 },
    { pid: 1302, name: 'node', command: '/usr/bin/node /opt/fleetlight/agent/current/agent.mjs', user: 'bob', cpuPercent: 0.4, ramMb: 79 },
    { pid: 990, name: 'dockerd', command: '/usr/bin/dockerd -H fd:// --containerd=/run/containerd/containerd.sock', user: 'root', cpuPercent: 0.3, ramMb: 70 },
    { pid: 811, name: 'sshd', command: 'sshd: /usr/sbin/sshd -D [listener] 0 of 10-100 startups', user: 'root', cpuPercent: 0.0, ramMb: 6 },
  ],
  logs: {
    'backup-sync.service': [
      'backup-sync.service: Main process exited, code=exited, status=23/n/a',
      'rsync: [sender] write error: No space left on device (28)',
      'backup-sync.service: Failed with result \'exit-code\'.',
    ],
    'uptime-kuma': ['Listening on 3001', 'Monitor #4 (gateway) is up'],
    'support-bot-staging': ['[support-bot] shutting down: SIGKILL'],
    'fleetlight-agent.service': ['[agent] listening on 0.0.0.0:3104', '[agent] registered with the dashboard as old-box'],
  },
  offlineAfterMs: 30_000,
};

export const FLEET: readonly FleetMachine[] = [gpuBox1, macStudio, edgeNode, oldBox];

// ---- `pnpm demo --machines N`: the default four plus generated extras ----
//
// The extras rotate three styles: gpu-box-N (Linux, NVIDIA, vLLM in docker),
// mac-studio-N (Apple Silicon, MLX or llama.cpp under launchd) and edge-N
// (Linux, CPU only, Ollama), alternating between the sites cloud and lab.
// Their fake agents take 127.0.0.1:3105 upwards; their lanIps continue in
// 192.0.2.0/24, then 198.51.100.0/24 (both RFC 5737 documentation ranges).
// Three of them are in trouble, so the large-fleet views have something to
// rank: mac-studio-2's disk is 93 % full, edge-1 goes offline after 30 s and
// gpu-box-3's VRAM is 97 % used. Loads vary per machine but are fixed (a
// hash of the index), so every run looks the same.

/** The default fleet size and the most `--machines` accepts. */
export const DEFAULT_MACHINES = FLEET.length;
export const MAX_MACHINES = 40;
/** The first fake agent's port; machine k (1-based) listens on FIRST_AGENT_PORT + k - 1. */
export const FIRST_AGENT_PORT = 3101;

/** The first `count` machines (1 to MAX_MACHINES): the default four, then the extras. */
export function buildFleet(count: number): FleetMachine[] {
  if (!Number.isInteger(count) || count < 1 || count > MAX_MACHINES) {
    throw new RangeError(`A demo fleet has 1 to ${MAX_MACHINES} machines, not ${count}.`);
  }
  if (count <= FLEET.length) return FLEET.slice(0, count);
  return [...FLEET, ...Array.from({ length: count - FLEET.length }, (_, i) => extraMachine(i))];
}

/** A fixed number in [0, 1) for extra machine i and a salt: variety without randomness. */
function unit(i: number, salt: number): number {
  let t = (Math.imul(i + 1, 0x9e3779b1) ^ Math.imul(salt + 1, 0x85ebca6b)) >>> 0;
  t = Math.imul(t ^ (t >>> 16), 0x7feb352d) >>> 0;
  t = Math.imul(t ^ (t >>> 15), 0x846ca68b) >>> 0;
  return ((t ^ (t >>> 16)) >>> 0) / 4294967296;
}
const between = (lo: number, hi: number, u: number) => Math.round((lo + (hi - lo) * u) * 10) / 10;
const hex12 = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 12);
/**
 * An idle level in [idleLo, idleHi] (some extras run background work, so the
 * fleet's loads vary), and a busy level in [busyLo, busyHi] at least `gap`
 * above it, capped at 95.
 */
const load = (idleLo: number, idleHi: number, busyLo: number, busyHi: number, gap: number, u1: number, u2: number) => {
  const idle = between(idleLo, idleHi, u1);
  return { idle, busy: Math.min(95, Math.max(idle + gap, between(busyLo, busyHi, u2))) };
};
/** RAM that idles at a share of `total` between lo and hi, and grows by 4 % of it under load. */
const ram = (total: number, lo: number, hi: number, u: number) => {
  const idle = between(total * lo, total * hi, u);
  return { total, idle, busy: Math.round((idle + total * 0.04) * 10) / 10 };
};

type Trouble = 'disk' | 'down' | 'vram';
/** Which extras are in trouble, by extra index (mac-studio-2, edge-1, gpu-box-3). */
const TROUBLE: Record<number, Trouble> = { 1: 'disk', 2: 'down', 3: 'vram' };

const LAN_FIRST = { test1: 31, test2: 11 };
/** Extras on 192.0.2.x before moving to 198.51.100.x. */
const LAN_TEST1_COUNT = 20;

function extraMachine(i: number): FleetMachine {
  const k = Math.floor(i / 3);
  const site: Site = i % 2 === 0 ? 'cloud' : 'lab';
  const base = {
    site,
    user: (i % 2 === 0 ? 'alice' : 'bob') as FleetMachine['user'],
    agentPort: FIRST_AGENT_PORT + FLEET.length + i,
    lanIp: i < LAN_TEST1_COUNT ? `192.0.2.${LAN_FIRST.test1 + i}` : `198.51.100.${LAN_FIRST.test2 + i - LAN_TEST1_COUNT}`,
    bootAgoMs: Math.round(between(2, 60, unit(i, 1)) * DAY),
    codeMtime: AGENT_CODE_MTIME,
    diskModels: [],
    trouble: TROUBLE[i] as Trouble | undefined,
    pid: (n: number) => 1000 + ((i * 7919 + n * 104_729) % 60_000),
    u: (salt: number) => unit(i, salt),
  };
  switch (i % 3) {
    case 0: return gpuBox(`gpu-box-${k + 2}`, k, base);
    case 1: return macStudioN(`mac-studio-${k + 2}`, k, base);
    default: return edgeN(`edge-${k + 1}`, k, base);
  }
}

type ExtraBase = Pick<FleetMachine, 'site' | 'user' | 'agentPort' | 'lanIp' | 'bootAgoMs' | 'codeMtime' | 'diskModels'> & {
  trouble?: Trouble;
  pid: (n: number) => number;
  u: (salt: number) => number;
};

const GPU_BOXES = [
  { count: 2, card: 'NVIDIA L40S', eachGb: 48, cpu: 'AMD EPYC 7443P (48 cores)', ramGb: 256, diskGb: 3840, disk: '3.8 TB' },
  { count: 4, card: 'NVIDIA RTX 6000 Ada', eachGb: 48, cpu: 'AMD EPYC 9354 (64 cores)', ramGb: 512, diskGb: 7680, disk: '7.7 TB' },
  { count: 1, card: 'NVIDIA H100 PCIe', eachGb: 80, cpu: 'Intel Xeon Gold 6430 (64 cores)', ramGb: 256, diskGb: 1920, disk: '1.9 TB' },
  { count: 2, card: 'NVIDIA A100 80GB', eachGb: 80, cpu: 'AMD EPYC 7513 (64 cores)', ramGb: 512, diskGb: 3840, disk: '3.8 TB' },
];
const VLLM_MODELS = ['meta-llama/Llama-3.1-8B-Instruct', 'Qwen/Qwen2.5-14B-Instruct', 'mistralai/Mistral-7B-Instruct-v0.3'];

function gpuBox(id: string, k: number, b: ExtraBase): FleetMachine {
  const hw = GPU_BOXES[k % GPU_BOXES.length];
  const model = VLLM_MODELS[k % VLLM_MODELS.length];
  const slug = `vllm-${model.split('/')[1].toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
  const memTotalGb = hw.count * hw.eachGb;
  const memUsedGb = b.trouble === 'vram' ? Math.round(memTotalGb * 0.975 * 10) / 10 : between(memTotalGb * 0.55, memTotalGb * 0.9, b.u(2));
  const vllm = b.pid(1), agent = b.pid(2), dockerd = b.pid(3), sshd = b.pid(4), proxy = b.pid(5);
  const container = hex12(`${id}:${slug}`);
  const cmd = `python3 -m vllm.entrypoints.openai.api_server --model ${model} --port 8000 --max-model-len 32768`;
  return {
    id, name: id, platform: 'linux', ...pick(b),
    specs: { cpu: hw.cpu, gpu: hw.count > 1 ? `${hw.count}× ${hw.card} (${hw.eachGb} GB each)` : `${hw.card} (${hw.eachGb} GB)`, ram: `${hw.ramGb} GB`, disk: hw.disk, os: 'Ubuntu 22.04' },
    profile: {
      cpu: load(4, 35, 30, 65, 15, b.u(3), b.u(4)),
      ramGb: ram(hw.ramGb, 0.2, 0.4, b.u(5)),
      diskGb: { total: hw.diskGb, used: between(hw.diskGb * 0.25, hw.diskGb * 0.7, b.u(6)) },
      gpu: { count: hw.count, util: load(2, 70, 60, 92, 10, b.u(7), b.u(8)), memTotalGb, memUsedGb, temp: { idle: between(30, 38, b.u(9)), perUtil: 0.4 } },
      cpuTemp: { idle: between(38, 46, b.u(10)), perUtil: 0.35 },
      netBytes: { inIdle: 30_000, inBusy: 2_500_000, outIdle: 20_000, outBusy: 2_000_000 },
    },
    instances: [{
      port: 8000, backend: 'vllm', pid: vllm, endpoint: 'http://127.0.0.1:8000',
      modelNames: [model], loadedModelNames: [model], contextLength: 32768,
      ramMb: 7200, gpuMb: Math.round(memUsedGb * 1024), startedAgoMs: Math.round(between(1, 20, b.u(11)) * DAY),
      detectionMethod: 'docker', supervisor: 'docker', cmdline: cmd,
      tokPerSec: Math.round(between(60, 110, b.u(12))), ttftMs: Math.round(between(50, 90, b.u(13))),
    }],
    services: [
      { name: 'containerd.service', description: 'containerd container runtime', status: 'active', scope: 'system' },
      { name: 'docker.service', description: 'Docker Application Container Engine', status: 'active', scope: 'system' },
      { name: 'fleetlight-agent.service', description: 'Fleetlight agent', status: 'active', scope: 'system' },
      { name: 'nvidia-persistenced.service', description: 'NVIDIA Persistence Daemon', status: 'active', scope: 'system' },
      { name: 'ssh.service', description: 'OpenBSD Secure Shell server', status: 'active', scope: 'system' },
    ],
    ports: [
      { port: 22, protocol: 'tcp', processName: 'sshd', pid: sshd, address: '0.0.0.0' },
      { port: b.agentPort, protocol: 'tcp', processName: 'node', pid: agent, address: '*' },
      { port: 8000, protocol: 'tcp', processName: 'docker-proxy', pid: proxy, address: '0.0.0.0' },
    ],
    networkServices: [
      { name: 'ssh.service', processName: 'sshd', unit: 'ssh.service', ports: [22], addresses: ['0.0.0.0'], exposure: 'network', pid: sshd, supervisor: 'systemd', cmdline: 'sshd: /usr/sbin/sshd -D [listener] 0 of 10-100 startups' },
      { name: 'fleetlight-agent.service', processName: 'node', unit: 'fleetlight-agent.service', ports: [b.agentPort], addresses: ['*'], exposure: 'network', pid: agent, supervisor: 'systemd', cmdline: '/usr/bin/node /opt/fleetlight/agent/current/agent.mjs' },
      { name: slug, unit: slug, ports: [8000], addresses: ['0.0.0.0'], exposure: 'network', supervisor: 'docker' },
    ],
    docker: {
      containers: [{ id: container, name: slug, image: 'vllm/vllm-openai:v0.6.4.post1', state: 'running', ports: ['0.0.0.0:8000->8000/tcp'], createdAgoMs: 20 * DAY, changedAgoMs: 3 * DAY }],
      images: [{ id: hex12(`${id}:image`), repository: 'vllm/vllm-openai', tag: 'v0.6.4.post1', size: Math.round(9.8 * GB), createdAgoMs: 24 * DAY }],
    },
    processes: [
      { pid: vllm, name: 'python3', command: cmd, user: 'root', cpuPercent: 12, ramMb: 7200, gpuMemMb: Math.round(memUsedGb * 1024) },
      { pid: dockerd, name: 'dockerd', command: '/usr/bin/dockerd -H fd:// --containerd=/run/containerd/containerd.sock', user: 'root', cpuPercent: 0.7, ramMb: 130 },
      { pid: agent, name: 'node', command: '/usr/bin/node /opt/fleetlight/agent/current/agent.mjs', user: b.user, cpuPercent: 0.6, ramMb: 92 },
      { pid: sshd, name: 'sshd', command: 'sshd: /usr/sbin/sshd -D [listener] 0 of 10-100 startups', user: 'root', cpuPercent: 0.0, ramMb: 8 },
    ],
    logs: {
      [slug]: [
        'INFO:     Started server process [1]',
        'INFO:     Uvicorn running on http://0.0.0.0:8000 (Press CTRL+C to quit)',
        'INFO:     172.17.0.1:50122 - "POST /v1/chat/completions HTTP/1.1" 200 OK',
      ],
      'fleetlight-agent.service': [`[agent] listening on 0.0.0.0:${b.agentPort}`, `[agent] registered with the dashboard as ${id}`],
    },
  };
}

const MACS = [
  { chip: 'Apple M2 Ultra', cores: 24, gpuCores: 76, ramGb: 192, diskGb: 1862, disk: '2 TB', os: 'macOS 15.1' },
  { chip: 'Apple M4 Max', cores: 16, gpuCores: 40, ramGb: 128, diskGb: 1862, disk: '2 TB', os: 'macOS 15.1' },
  { chip: 'Apple M2 Max', cores: 12, gpuCores: 38, ramGb: 96, diskGb: 931, disk: '1 TB', os: 'macOS 14.7' },
];

function macStudioN(id: string, k: number, b: ExtraBase): FleetMachine {
  const hw = MACS[k % MACS.length];
  const mlx = k % 2 === 0;
  const server = b.pid(1), agent = b.pid(2), ws = b.pid(3);
  const unitName = `com.${b.user}.${mlx ? 'mlx-server' : 'llama-server'}`;
  const instance: ServedInstance = mlx
    ? {
      port: 8080, backend: 'mlx', pid: server, endpoint: 'http://127.0.0.1:8080',
      modelNames: ['mlx-community/Qwen2.5-7B-Instruct-4bit'], loadedModelNames: ['mlx-community/Qwen2.5-7B-Instruct-4bit'],
      ramMb: 5120, startedAgoMs: Math.round(between(1, 10, b.u(11)) * DAY), detectionMethod: 'process', supervisor: 'launchd',
      cmdline: `/Users/${b.user}/.venv/bin/python3 -m mlx_lm.server --model mlx-community/Qwen2.5-7B-Instruct-4bit --port 8080`,
      tokPerSec: Math.round(between(45, 70, b.u(12))), ttftMs: Math.round(between(100, 150, b.u(13))),
    }
    : {
      port: 8081, backend: 'llamacpp', pid: server, endpoint: 'http://127.0.0.1:8081',
      modelNames: ['Phi-3.5-mini-instruct-Q4_K_M'], loadedModelNames: ['Phi-3.5-mini-instruct-Q4_K_M'], contextLength: 8192,
      ramMb: 2600, startedAgoMs: Math.round(between(1, 10, b.u(11)) * DAY), detectionMethod: 'process', supervisor: 'launchd',
      cmdline: `/opt/homebrew/bin/llama-server -m /Users/${b.user}/models/Phi-3.5-mini-instruct-Q4_K_M.gguf --port 8081 -c 8192 -ngl 99`,
      modelDetails: { 'Phi-3.5-mini-instruct-Q4_K_M': { quantization: 'Q4_K_M' } },
      tokPerSec: Math.round(between(60, 85, b.u(12))), ttftMs: Math.round(between(80, 110, b.u(13))),
    };
  return {
    id, name: id, platform: 'darwin', ...pick(b),
    specs: { cpu: `${hw.chip} (${hw.cores} cores)`, gpu: `${hw.chip} (${hw.gpuCores}-core GPU)`, ram: `${hw.ramGb} GB`, disk: hw.disk, os: hw.os },
    profile: {
      cpu: load(4, 30, 20, 50, 15, b.u(3), b.u(4)),
      // Unified memory: no separate VRAM, no GPU figures (as the real agent reports).
      ramGb: ram(hw.ramGb, 0.25, 0.45, b.u(5)),
      diskGb: { total: hw.diskGb, used: b.trouble === 'disk' ? Math.round(hw.diskGb * 0.93) : between(hw.diskGb * 0.3, hw.diskGb * 0.75, b.u(6)) },
      netBytes: { inIdle: 12_000, inBusy: 1_000_000, outIdle: 8_000, outBusy: 800_000 },
    },
    instances: [instance],
    services: [
      { name: unitName, status: 'active', pid: server, scope: 'user' },
      { name: 'dev.fleetlight.agent', status: 'active', pid: agent, scope: 'user' },
    ],
    ports: [
      { port: b.agentPort, protocol: 'tcp', processName: 'node', pid: agent, address: '*' },
      { port: instance.port, protocol: 'tcp', processName: mlx ? 'Python' : 'llama-server', pid: server, address: mlx ? '127.0.0.1' : '*' },
    ],
    networkServices: [
      { name: 'dev.fleetlight.agent', processName: 'node', unit: 'dev.fleetlight.agent', ports: [b.agentPort], addresses: ['*'], exposure: 'network', pid: agent, supervisor: 'launchd', cmdline: `/opt/homebrew/bin/node /Users/${b.user}/Library/Application Support/Fleetlight/agent/current/agent.mjs` },
      { name: unitName, processName: mlx ? 'Python' : 'llama-server', unit: unitName, ports: [instance.port], addresses: [mlx ? '127.0.0.1' : '*'], exposure: mlx ? 'loopback' : 'network', pid: server, supervisor: 'launchd', cmdline: instance.cmdline },
    ],
    docker: null,
    processes: [
      { pid: server, name: mlx ? 'Python' : 'llama-server', command: instance.cmdline!, user: b.user, cpuPercent: mlx ? 8 : 4, ramMb: instance.ramMb! },
      { pid: ws, name: 'WindowServer', command: '/System/Library/PrivateFrameworks/SkyLight.framework/Resources/WindowServer -daemon', user: '_windowserver', cpuPercent: 2.1, ramMb: 380 },
      { pid: agent, name: 'node', command: `/opt/homebrew/bin/node /Users/${b.user}/Library/Application Support/Fleetlight/agent/current/agent.mjs`, user: b.user, cpuPercent: 0.5, ramMb: 90 },
    ],
    logs: {
      [unitName]: mlx
        ? ['Starting httpd at 127.0.0.1 on port 8080...', '127.0.0.1 - - "POST /v1/chat/completions HTTP/1.1" 200 -']
        : ['main: server is listening on http://0.0.0.0:8081 - starting the main loop', 'srv  update_slots: all slots are idle'],
      'dev.fleetlight.agent': [`[agent] listening on 0.0.0.0:${b.agentPort}`, `[agent] registered with the dashboard as ${id}`],
    },
  };
}

const EDGES = [
  { cpu: 'Intel Core i5-1340P (16 cores)', ramGb: 32, diskGb: 476, disk: '512 GB', os: 'Debian GNU/Linux 12' },
  { cpu: 'AMD Ryzen 7 7840HS (16 cores)', ramGb: 64, diskGb: 953, disk: '1 TB', os: 'Ubuntu 24.04' },
];

function edgeN(id: string, k: number, b: ExtraBase): FleetMachine {
  const hw = EDGES[k % EDGES.length];
  const ollama = b.pid(1), agent = b.pid(2), sshd = b.pid(3);
  return {
    id, name: id, platform: 'linux', ...pick(b),
    specs: { cpu: hw.cpu, ram: `${hw.ramGb} GB`, disk: hw.disk, os: hw.os },
    profile: {
      // CPU inference: Ollama load shows up on the CPU.
      cpu: load(6, 40, 55, 85, 20, b.u(3), b.u(4)),
      ramGb: ram(hw.ramGb, 0.25, 0.4, b.u(5)),
      diskGb: { total: hw.diskGb, used: between(hw.diskGb * 0.2, hw.diskGb * 0.6, b.u(6)) },
      cpuTemp: { idle: between(40, 48, b.u(10)), perUtil: 0.4 },
      netBytes: { inIdle: 6_000, inBusy: 500_000, outIdle: 5_000, outBusy: 1_200_000 },
    },
    instances: [{
      port: 11434, backend: 'ollama', pid: ollama, endpoint: 'http://127.0.0.1:11434',
      modelNames: ['llama3.2:3b', 'nomic-embed-text:latest'], loadedModelNames: ['llama3.2:3b', 'nomic-embed-text:latest'],
      ramMb: 3900, startedAgoMs: Math.round(between(2, 30, b.u(11)) * DAY), detectionMethod: 'process', supervisor: 'systemd',
      cmdline: '/usr/local/bin/ollama serve',
      modelDetails: { 'llama3.2:3b': { size: '3.2B', quantization: 'Q4_K_M' }, 'nomic-embed-text:latest': { size: '137M', quantization: 'F16' } },
      tokPerSec: Math.round(between(16, 26, b.u(12))), ttftMs: Math.round(between(180, 260, b.u(13))),
    }],
    services: [
      { name: 'fleetlight-agent.service', description: 'Fleetlight agent', status: 'active', scope: 'system' },
      { name: 'ollama.service', description: 'Ollama Service', status: 'active', scope: 'system' },
      { name: 'ssh.service', description: 'OpenBSD Secure Shell server', status: 'active', scope: 'system' },
    ],
    ports: [
      { port: 22, protocol: 'tcp', processName: 'sshd', pid: sshd, address: '0.0.0.0' },
      { port: b.agentPort, protocol: 'tcp', processName: 'node', pid: agent, address: '*' },
      { port: 11434, protocol: 'tcp', processName: 'ollama', pid: ollama, address: '127.0.0.1' },
    ],
    networkServices: [
      { name: 'ssh.service', processName: 'sshd', unit: 'ssh.service', ports: [22], addresses: ['0.0.0.0'], exposure: 'network', pid: sshd, supervisor: 'systemd', cmdline: 'sshd: /usr/sbin/sshd -D [listener] 0 of 10-100 startups' },
      { name: 'fleetlight-agent.service', processName: 'node', unit: 'fleetlight-agent.service', ports: [b.agentPort], addresses: ['*'], exposure: 'network', pid: agent, supervisor: 'systemd', cmdline: '/usr/bin/node /opt/fleetlight/agent/current/agent.mjs' },
      { name: 'ollama.service', processName: 'ollama', unit: 'ollama.service', ports: [11434], addresses: ['127.0.0.1'], exposure: 'loopback', pid: ollama, supervisor: 'systemd', cmdline: '/usr/local/bin/ollama serve' },
    ],
    docker: null,
    processes: [
      { pid: ollama, name: 'ollama', command: '/usr/local/bin/ollama serve', user: 'ollama', cpuPercent: 11, ramMb: 3900 },
      { pid: agent, name: 'node', command: '/usr/bin/node /opt/fleetlight/agent/current/agent.mjs', user: b.user, cpuPercent: 0.7, ramMb: 84 },
      { pid: sshd, name: 'sshd', command: 'sshd: /usr/sbin/sshd -D [listener] 0 of 10-100 startups', user: 'root', cpuPercent: 0.0, ramMb: 7 },
    ],
    logs: {
      'ollama.service': [
        `Listening on 127.0.0.1:11434 (version 0.4.2)`,
        '[GIN] 2026/11/18 - 09:11:58 | 200 |  2.104511s |       127.0.0.1 | POST     "/v1/chat/completions"',
      ],
      'fleetlight-agent.service': [`[agent] listening on 0.0.0.0:${b.agentPort}`, `[agent] registered with the dashboard as ${id}`],
    },
    ...(b.trouble === 'down' ? { offlineAfterMs: 30_000 } : {}),
  };
}

/** The FleetMachine fields an extra takes straight from its base. */
function pick(b: ExtraBase): Pick<FleetMachine, 'site' | 'user' | 'agentPort' | 'lanIp' | 'bootAgoMs' | 'codeMtime' | 'diskModels'> {
  return { site: b.site, user: b.user, agentPort: b.agentPort, lanIp: b.lanIp, bootAgoMs: b.bootAgoMs, codeMtime: b.codeMtime, diskModels: b.diskModels };
}
