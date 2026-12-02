import { z } from 'zod';
import { IncidentSchema, IncidentRunSchema } from './incidents.js';

export const MachineSpecsSchema = z.object({
  cpu: z.string().optional(),
  gpu: z.string().optional(),
  ram: z.string().optional(),
  disk: z.string().optional(),
  os: z.string().optional(),
});

// A site tag: 1-32 letters, digits, spaces, dots, dashes or underscores.
export const SiteTagSchema = z.string().trim().regex(/^[\p{L}\p{N} ._-]{1,32}$/u);

export const AgentRegistrationSchema = z.object({
  machineId: z.string().min(1),
  name: z.string().min(1),
  ip: z.string().ip(),
  // Separate VPN address (Tailscale 100.x / WireGuard 10.x / etc) reported when
  // the agent detects a known overlay interface. The dashboard uses `ip` to
  // reach the agent (management IP); `vpnIp` is displayed alongside as the
  // canonical "how do I SSH to this from another network" address.
  vpnIp: z.string().ip().optional(),
  port: z.number().int().positive(),
  user: z.string().optional(),
  specs: MachineSpecsSchema.optional(),
  codeMtime: z.string().optional(),
  bootAt: z.string().optional(),
  // LAN address: the dashboard's second path to this agent when the VPN
  // address fails (host dropped off the VPN). .catch: a bad value must not
  // fail the whole registration.
  lanIp: z.string().ip().optional().catch(undefined),
  // Free-text site tag (MACHINE_SITE), e.g. "lab" or "cloud". Configuration,
  // never detected. .catch: a bad value is dropped, the registration stands.
  site: SiteTagSchema.optional().catch(undefined),
});

export const MetricsSchema = z.object({
  cpuPercent: z.number().min(0).max(100),
  gpuPercent: z.number().min(0).max(100).nullable(),
  ramUsedGb: z.number().min(0),
  ramTotalGb: z.number().min(0),
  diskUsedGb: z.number().min(0).nullable(),
  diskTotalGb: z.number().min(0).nullable(),
  gpuTempC: z.number().nullable(),
  cpuTempC: z.number().nullable(),
  // GPU memory (NVIDIA hosts only). Optional: older agents omit it.
  gpuMemUsedGb: z.number().min(0).nullable().optional(),
  gpuMemTotalGb: z.number().min(0).nullable().optional(),
  netInBytes: z.number().min(0),
  netOutBytes: z.number().min(0),
});

export const BackendSchema = z.object({
  type: z.enum(['ollama', 'vllm', 'llamacpp', 'lmstudio', 'openai', 'disk', 'mlx', 'tgi', 'llama-swap', 'openai-compat']),
  port: z.number().int().positive(),
  status: z.enum(['detected', 'running', 'stopped']),
  lastSeen: z.string().optional(),
});

export const ModelSchema = z.object({
  name: z.string().min(1),
  displayName: z.string().optional(),
  type: z.enum(['text', 'vision']),
  size: z.string().optional(),
  quantization: z.string().optional(),
  backend: z.enum(['ollama', 'vllm', 'llamacpp', 'lmstudio', 'openai', 'disk', 'mlx', 'tgi', 'llama-swap', 'openai-compat']).optional(),
  status: z.enum(['available', 'running', 'loading', 'discovered']),
  source: z.enum(['gguf', 'huggingface', 'ollama-cache']).optional(),
  fileSizeBytes: z.number().optional(),
  path: z.string().optional(),
  mmprojPath: z.string().optional(),
  lastSeen: z.string().optional(),
});

export const ModelInstanceSchema = z.object({
  port: z.number().int().positive(),
  backend: z.enum(['ollama', 'vllm', 'llamacpp', 'lmstudio', 'mlx', 'tgi', 'llama-swap', 'openai-compat']),
  pid: z.number().int().positive().optional(),
  endpoint: z.string().min(1),
  modelNames: z.array(z.string()),
  loadedModelNames: z.array(z.string()).optional(),
  contextLength: z.number().int().positive().optional(),
  ramMb: z.number().int().nonnegative().optional(),
  gpuMb: z.number().int().nonnegative().optional(),
  startedAt: z.string().optional(),
  detectionMethod: z.enum(['process', 'docker', 'port-fingerprint']),
  supervisor: z.enum(['launchd', 'systemd', 'pm2', 'screen', 'tmux', 'docker', 'manual']).optional(),
  cmdline: z.string().optional(),
  modelDetails: z.record(z.string(), z.object({
    size: z.string().optional(),
    quantization: z.string().optional(),
  })).optional(),
});

export const AgentMetricsPushSchema = z.object({
  machineId: z.string().min(1),
  metrics: MetricsSchema,
  backends: z.array(BackendSchema),
  models: z.array(ModelSchema),
  // Optional: older agents don't emit it. New ones do.
  runningInstances: z.array(ModelInstanceSchema).optional(),
  // Incident playbooks. Optional for older agents; .catch so a
  // malformed incident list degrades to "not reported" instead of dropping
  // the metrics push.
  incidents: z.array(IncidentSchema).optional().catch(undefined),
  incidentRuns: z.array(IncidentRunSchema).max(20).optional().catch(undefined),
  fixesEnabled: z.array(z.string().max(64)).max(20).optional().catch(undefined),
});

export const ActionRequestSchema = z.object({
  kind: z.enum(['service', 'docker']),
  target: z.string().min(1),
  // Deliberately limited to start/stop/restart.
  action: z.enum(['start', 'stop', 'restart']),
  scope: z.enum(['system', 'user']).optional(),
  // Newlines in the password would terminate the prompt early on stdin and feed the
  // remainder to sudo as the next command — reject them at the boundary.
  password: z.string().regex(/^[^\n\r]*$/, 'Password cannot contain newlines').optional(),
});
