import type { Incident, IncidentRun } from './incidents.js';

// Machine & infrastructure types

export interface Machine {
  id: string;
  name: string;
  ip: string;
  // Overlay VPN address (Tailscale / WireGuard) — shown alongside `ip` so the
  // user can copy whichever they need. Optional: only present when the agent
  // detected a known VPN interface at registration.
  vpnIp?: string;
  // LAN address the agent reports. Display only: shown in place of a loopback
  // `ip` (an agent on the dashboard's own host registers 127.0.0.1). The
  // dashboard never dials it for routine calls (lib/agents.ts).
  lanIp?: string;
  // Free-text site tag (MACHINE_SITE on the agent), e.g. "lab" or "cloud".
  // Shown as given and used only to group machines in the UI.
  site?: string;
  port: number;
  user?: string;
  specs?: MachineSpecs;
  // mtime of the agent's src/index.ts, reported at registration. The truthful
  // "which code is this agent running" signal — AGENT_VERSION lies on launchd
  // hosts where the plist pins it. Drives the Machines page drift chip.
  codeMtime?: string;
  // Host boot time (ISO), reported at registration. Drives the Machines page
  // uptime cell and the "rebooted recently" chip — an unplanned reboot is
  // worth surfacing.
  bootAt?: string;
  createdAt: string;
}

export interface MachineSpecs {
  cpu?: string;
  gpu?: string;
  ram?: string;
  disk?: string;
  os?: string;
}

export interface MachineStatus extends Machine {
  status: 'online' | 'offline';
  // Refines `status` with the *reason* a machine is offline / not fully healthy.
  // 'live' = recent metrics, healthy
  // 'lagging' = within grace window — likely a hiccup
  // 'silent' = metrics push stopped but heartbeat fresh (push loop crashed)
  // 'down' = no heartbeat either — host or agent process is gone
  subStatus?: 'live' | 'lagging' | 'silent' | 'down';
  lastSeen?: string;
  lastHeartbeatAt?: string;
  latestMetrics?: Metrics;
  backends: Backend[];
  modelCount: number;
}

// System metrics

export interface Metrics {
  id?: number;
  machineId: string;
  cpuPercent: number;
  gpuPercent: number | null;
  ramUsedGb: number;
  ramTotalGb: number;
  diskUsedGb: number | null;
  diskTotalGb: number | null;
  gpuTempC: number | null;
  cpuTempC: number | null;
  // GPU memory — NVIDIA hosts only (Apple Silicon and other unified-memory
  // hosts report null). A resident vLLM model reads 0 % GPU when idle;
  // VRAM is how you see it's loaded. Optional: older agents omit it.
  gpuMemUsedGb?: number | null;
  gpuMemTotalGb?: number | null;
  netInBytes: number;
  netOutBytes: number;
  timestamp: string;
}

// AI backends

// 'mlx' | 'tgi' | 'llama-swap' | 'openai-compat' were added later — the agent
// used to bucket them all as 'vllm', which mislabelled every MLX server in the
// UI. The legacy `backends` table projection (detector.ts) still maps down to
// the original four; this type covers the `models` table + UI chips.
export type BackendType =
  | 'ollama' | 'vllm' | 'llamacpp' | 'lmstudio' | 'openai' | 'disk'
  | 'mlx' | 'tgi' | 'llama-swap' | 'openai-compat';

export interface Backend {
  id?: number;
  machineId: string;
  type: BackendType;
  port: number;
  status: 'detected' | 'running' | 'stopped';
  lastSeen?: string;
}

// AI models

export type ModelType = 'text' | 'vision';

export interface Model {
  id?: number;
  machineId: string;
  backendId?: number;
  backend?: BackendType;
  name: string;
  displayName?: string;
  type: ModelType;
  size?: string;
  quantization?: string;
  status: 'available' | 'running' | 'loading' | 'discovered';
  source?: 'gguf' | 'huggingface' | 'ollama-cache';
  fileSizeBytes?: number;
  path?: string;
  mmprojPath?: string;
  lastSeen?: string;
}

export interface ModelWithMachine extends Model {
  machineName: string;
  machineIp: string;
  // The machine's VPN address, for the curl block's host
  // (lib/endpointHost.ts).
  machineVpnIp?: string;
  // The machine's site tag, for grouping (lib/site.ts).
  machineSite?: string;
  backendType: BackendType;
  backendPort: number;
  // Dashboard-computed (lib/modelKind.ts): true when the model is an embedding
  // model — observed serving /v1/embeddings, or unambiguous from its name.
  embedding?: boolean;
}

// === Running inference endpoints ===
// One ModelInstance = one inference server listening on one port on one host.
// Source of truth for "what's running and on what ports". Independent of disk
// inventory — a model can be on disk without an instance, and an instance can
// exist for a model that wasn't catalogued from disk (e.g. random HF id passed
// to `vllm serve`).

export type InstanceBackend =
  | 'ollama'
  | 'vllm'
  | 'llamacpp'
  | 'lmstudio'
  | 'mlx'
  | 'tgi'
  | 'llama-swap'
  | 'openai-compat';

export type InstanceDetectionMethod = 'process' | 'docker' | 'port-fingerprint';

// What supervises the server process — classified by walking the parent chain.
// 'launchd'/'systemd' = parented to init (daemon, login item, or an orphan —
// ps can't distinguish); 'screen'/'tmux' = interactive multiplexer (dies with
// the session / doesn't survive reboot); 'manual' = a shell/sshd ancestor.
export type InstanceSupervisor =
  | 'launchd'
  | 'systemd'
  | 'pm2'
  | 'screen'
  | 'tmux'
  | 'docker'
  | 'manual';

export interface ModelInstance {
  port: number;
  backend: InstanceBackend;
  pid?: number;
  endpoint: string;
  modelNames: string[];
  // Subset of modelNames currently in RAM. Only ollama distinguishes loaded vs
  // installed; for single-model backends this mirrors modelNames.
  loadedModelNames?: string[];
  contextLength?: number;
  ramMb?: number;
  // GPU memory in MB used by this process. Null on Apple Silicon (no per-process
  // GPU API); populated on Linux via nvidia-smi --query-compute-apps.
  gpuMb?: number;
  startedAt?: string;
  detectionMethod: InstanceDetectionMethod;
  // Who keeps this process alive (pm2 / systemd / launchd / screen / …).
  // Tells the operator whether Stop will stick (screen/manual) or respawn
  // (pm2/systemd), and whether the server survives a reboot.
  supervisor?: InstanceSupervisor;
  // Single-line cmdline snippet, with --api-key/--token style secrets redacted.
  // Useful for the UI tooltip so users can see how an external process was started.
  cmdline?: string;
  // Per-model metadata keyed by name in modelNames. Today only ollama (size +
  // quantization from /api/tags) and llamacpp (quantization parsed from GGUF
  // basename) populate this — Models page columns rely on it.
  modelDetails?: Record<string, { size?: string; quantization?: string }>;
}

export interface ModelInstanceRow extends ModelInstance {
  machineId: string;
  machineName: string;
  machineIp: string;
  // Overlay VPN address — present when the machine registered with one.
  // Operators outside the LAN reach endpoints via this (e.g. WireGuard);
  // the Models-page curl examples prefer it over machineIp when available.
  machineVpnIp?: string;
  lastSeen: string;
  firstSeen: string;
}

// Agent registration & heartbeat

export interface AgentRegistration {
  machineId: string;
  name: string;
  ip: string;
  vpnIp?: string;
  port: number;
  user?: string;
  specs?: MachineSpecs;
  codeMtime?: string;
  bootAt?: string;
  lanIp?: string;
  site?: string;
}

export interface AgentMetricsPush {
  machineId: string;
  metrics: Omit<Metrics, 'id' | 'machineId' | 'timestamp'>;
  backends: Omit<Backend, 'id' | 'machineId'>[];
  models: Omit<Model, 'id' | 'machineId' | 'backendId'>[];
  // Optional for back-compat: agents from before the model-detection rewrite
  // don't emit this field, and the dashboard tolerates its absence.
  runningInstances?: ModelInstance[];
  incidents?: Incident[];
  incidentRuns?: IncidentRun[];
  fixesEnabled?: string[];
}

// Service monitor types

export type ServiceStatus = 'active' | 'inactive' | 'failed' | 'loaded' | 'unknown';

export interface Service {
  machineId: string;
  name: string;
  description?: string;
  status: ServiceStatus;
  enabled?: boolean;
  pid?: number | null;
  scope: 'system' | 'user';
}

export interface Port {
  machineId: string;
  port: number;
  protocol: 'tcp' | 'udp';
  processName?: string;
  pid?: number;
  address: string;
}

export type DockerContainerStatus =
  | 'running'
  | 'exited'
  | 'paused'
  | 'restarting'
  | 'created'
  | 'unknown';

export interface DockerContainer {
  machineId: string;
  id: string;
  name: string;
  image: string;
  status: DockerContainerStatus;
  statusText: string;
  ports: string[];
  createdAt: string;
}

export interface DockerImage {
  machineId: string;
  id: string;
  repository: string;
  tag: string;
  size: number;
  createdAt: string;
}

export interface DockerListResult<T> {
  available: boolean;
  items: T[];
  error?: string;
}

// === Network service discovery (fleet-wide Active Services page) ===

// Same classification as InstanceSupervisor — the walk is shared (procTree.ts).
export type NetworkSupervisor = InstanceSupervisor;

export type NetworkExposure = 'loopback' | 'network';

export interface NetworkService {
  machineId: string;
  /** Best available label: supervising unit name > container name > process name. */
  name: string;
  /** Process command name (short), when known. */
  processName?: string;
  /** launchd label / systemd unit / docker container name, when attributable. */
  unit?: string;
  /** Sorted, deduped TCP listening ports. */
  ports: number[];
  /** Deduped bind addresses ('*', '0.0.0.0', '127.0.0.1', '::1', …). */
  addresses: string[];
  exposure: NetworkExposure;
  /** Absent for docker-mapped and pid-less rows. */
  pid?: number;
  supervisor?: NetworkSupervisor;
  /** Secret-redacted, truncated to 200 chars on the agent. */
  cmdline?: string;
}

// Allowed actions are deliberately limited to start/stop/restart.
export type ServiceAction = 'start' | 'stop' | 'restart';
export type DockerAction = 'start' | 'stop' | 'restart';

export interface ActionRequest {
  kind: 'service' | 'docker';
  target: string;
  action: ServiceAction | DockerAction;
  scope?: 'system' | 'user';
  password?: string;
}

export interface ActionResult {
  ok: boolean;
  output?: string;
  error?: string;
  durationMs: number;
  needsPassword?: boolean;
}

// LiteLLM gateways — the fleet's single-URL routers (one per site, say, each
// on :4000). Registered in the dashboard with a key so it can read
// /model/info + /health and map every alias to the fleet host that serves it.

// A free-text site tag ("lab", "cloud", …), shown as given. Empty means none.
export type Site = string;

export interface LiteLLMGateway {
  id: number;
  name: string;
  baseUrl: string;        // e.g. http://10.0.0.2:4000 (no trailing slash, no /v1)
  site: Site;
  // Fleet machine the gateway runs on, when known. Resolves `host.docker.internal`
  // in deployment api_bases and lets the UI link to the machine.
  machineId?: string;
  hasKey: boolean;
  createdAt: string;
}

export type LiteLLMDeploymentHealth = 'healthy' | 'unhealthy' | 'unknown';

export interface LiteLLMDeployment {
  // model_info.id from LiteLLM (e.g. mac-llama-3.1-8b) when the config names it.
  deploymentId?: string;
  alias: string;          // model_name — what clients ask for
  model: string;          // litellm_params.model, e.g. openai/Llama-3.1-8B-Instruct-Q4_K_M.gguf
  apiBase?: string;       // litellm_params.api_base as configured
  order?: number;         // litellm_params.order (lower = preferred)
  health: LiteLLMDeploymentHealth;
  healthError?: string;
  // Resolved target of api_base: which fleet machine + port serves this deployment.
  targetHost?: string;
  targetPort?: number;
  machineId?: string;
  machineName?: string;
  // Another registered gateway, when one gateway forwards to another.
  viaGatewayId?: number;
  viaGatewayName?: string;
  // Detected inference instance on that machine/port (from model_instances).
  instanceLive?: boolean;
  instanceBackend?: string;
  instanceModels?: string[];
}

export interface LiteLLMGatewayStatus {
  gatewayId: number;
  checkedAt: string;
  reachable: boolean;      // /health/liveliness answered
  ready: boolean;          // /health/readiness status=healthy
  db?: string;             // readiness.db ("connected")
  version?: string;
  keyOk: boolean;          // /model/info accepted the stored key
  error?: string;
  aliasCount: number;
  deployments: LiteLLMDeployment[];
  healthyCount: number;
  unhealthyCount: number;
  // Subset of unhealthyCount whose target machine's agent is offline: expected,
  // not an incident. The UI and the litellm_gateway alert treat these as calm.
  unhealthyExpectedCount: number;
  // /health was answered; when false every deployment is 'unknown'.
  healthChecked: boolean;
}
