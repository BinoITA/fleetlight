// Production-grade detection of running inference endpoints.
//
// Converging signals per cycle, merged by (host, port):
//   1. ps -axww cmdline scan        (truth source — pid + args)
//   2. listening TCP ports          (resolves pid → real bound port; also a
//      candidate source of its own for every listener whose process we
//      don't recognize — GUI LM Studio, hand-rolled OpenAI-compatible
//      servers on arbitrary ports; see selectBlindCandidates)
//   3. docker container introspection (vllm-in-docker is common)
//
// For each candidate (port, suspected backend), an HTTP fingerprint confirms
// the backend type and pulls the live model list. Combining all three matches
// the reliability of an SSH-based inventory script without the SSH detour.

import { execFile } from 'child_process';
import { promisify } from 'util';
import type { ModelInstance, InstanceBackend, InstanceDetectionMethod } from '@fleetlight/shared';
import { collectListeningPorts } from '../services/ports.js';
import { collectContainers } from '../services/docker.js';
import { listProcesses, classifySupervisor, redactSecrets, truncate, PS_TIMEOUT_MS, type ProcEntry } from '../services/procTree.js';
import { FingerprintBackoff } from './probeBackoff.js';

const execFileAsync = promisify(execFile);

// 4s, was 1.5s: a vllm serving a 38B under active inference on a saturated
// host can take >1.5s to answer /v1/models, and a timed-out fingerprint drops
// the instance from the dashboard entirely (observed on a busy GPU box).
// Probes to dead ports fail on connection-refused instantly, so the longer
// timeout only costs latency when a server is slow-but-alive — exactly the
// case where dropping it is wrong. Worst-case chain (llamacpp /props +
// /v1/models fallback) is 8s against the 4s result cache — acceptable; the
// in-flight guard prevents pile-up.
const PROBE_TIMEOUT_MS = 4000;
const CACHE_TTL_MS = 4_000;
const CMDLINE_MAX_LEN = 500;
// How long a port-fingerprint candidate that failed its probe is left alone
// before we try it again. See probeBackoff.ts for why only that detection path
// backs off. 30min is a compromise: quiet enough that an unrelated web app on
// :8000 logs 2 probes/hour instead of ~700, short enough that a genuine model
// server started on a suspect port shows up on the dashboard without a manual
// refresh (and pid-keying means a *new* process on the port is picked up on
// the next cycle regardless).
const PORT_FINGERPRINT_BACKOFF_MS = 30 * 60_000;

let cache: { result: ModelInstance[]; expiresAt: number } | null = null;
let inFlight: Promise<ModelInstance[]> | null = null;
// Bumped by invalidateInstanceCache. A detection run remembers the generation
// it started under; if an invalidation lands mid-run, the run's result is
// stale by definition so it must neither satisfy post-invalidation callers
// nor repopulate the cache: invalidate → detect returns a genuinely fresh scan.
let generation = 0;
let inFlightGeneration = 0;
// Last successful process-scan candidates — reused when ps itself fails so a
// transient exec timeout doesn't flap every instance to absent (fingerprinting
// still re-validates each one before it's emitted).
let lastGoodProcCandidates: ProcessCandidate[] = [];
let lastGoodProcTable: ProcEntry[] = [];
const portBackoff = new FingerprintBackoff(PORT_FINGERPRINT_BACKOFF_MS);

export function invalidateInstanceCache(): void {
  cache = null;
  generation++;
  // Callers want a genuinely fresh scan, which
  // includes re-probing ports we'd otherwise be backing off.
  portBackoff.clear();
}

// Two-layer guard, same pattern as services/ports.ts::collectListeningPorts:
// result cache + in-flight promise sharing. pushMetrics fires detectBackends()
// + getModels() + detectModelInstances() concurrently every 5s and all three
// reach the cache check before the first can populate it — without the
// in-flight guard every tick ran THREE full detection passes (3× ps scan,
// 3× docker introspection, 3× the HTTP fingerprint fan-out per model port).
export async function detectModelInstances(): Promise<ModelInstance[]> {
  const now = Date.now();
  if (cache && cache.expiresAt > now) return cache.result;
  if (inFlight && inFlightGeneration === generation) return inFlight;

  const myGen = generation;
  const run: Promise<ModelInstance[]> = runDetection()
    .then(result => {
      if (generation === myGen) {
        cache = { result, expiresAt: Date.now() + CACHE_TTL_MS };
      }
      return result;
    })
    .finally(() => {
      // Only clear if a newer run hasn't replaced us.
      if (inFlight === run) inFlight = null;
    });
  inFlight = run;
  inFlightGeneration = myGen;
  return run;
}

async function runDetection(): Promise<ModelInstance[]> {
  const scanAt = Date.now();
  portBackoff.prune(scanAt);
  const [listening, dockerCandidates] = await Promise.all([
    collectListeningPorts().catch(() => []),
    enumerateDockerInferenceContainers().catch(() => [] as DockerCandidate[]),
  ]);

  // pid → ports map from the kernel's listening-socket table. Used by the
  // process-tree walk in enumerateInferenceProcesses to attribute the listener
  // to the actual child process (not the SCREEN/bash parent).
  const portsByPid = new Map<number, number[]>();
  for (const p of listening) {
    if (p.protocol !== 'tcp' || !p.pid) continue;
    const list = portsByPid.get(p.pid) ?? [];
    list.push(p.port);
    portsByPid.set(p.pid, list);
  }

  // On ps exec failure (timeout under load), fall back to the last successful
  // scan's candidates instead of reporting zero — fingerprinting below
  // re-validates every candidate each cycle, so a dead server drops out
  // naturally while live ones don't flap to absent for a tick.
  // The raw proc table is hoisted here (single ps per pass) because the
  // supervisor classification below needs the full pid→ppid chain, not just
  // the inference-process candidates.
  let procs: ProcessCandidate[];
  let procTable: ProcEntry[];
  try {
    procTable = await listProcesses();
    lastGoodProcTable = procTable;
    procs = enumerateInferenceProcesses(portsByPid, procTable);
    lastGoodProcCandidates = procs;
  } catch {
    procs = lastGoodProcCandidates;
    procTable = lastGoodProcTable;
  }
  const procByPid = new Map<number, ProcEntry>(procTable.map(p => [p.pid, p]));

  // Build candidates: process-derived first (highest signal), then docker (only adds rows
  // we haven't already covered by process — process is the truth source on the host).
  type Candidate = {
    backend: InstanceBackend;
    port: number;
    pid?: number;
    cmdline?: string;
    modelHint?: string;
    detection: InstanceDetectionMethod;
    startedAt?: string;
  };
  const candidates: Candidate[] = [];
  const seenPorts = new Set<number>();

  for (const proc of procs) {
    // enumerateInferenceProcesses only returns candidates it resolved to a port.
    if (!proc.port || seenPorts.has(proc.port)) continue;
    seenPorts.add(proc.port);
    candidates.push({
      backend: proc.backend,
      port: proc.port,
      pid: proc.pid,
      cmdline: proc.cmdline,
      modelHint: proc.modelHint,
      detection: 'process',
    });
  }

  for (const c of dockerCandidates) {
    if (seenPorts.has(c.port)) continue;
    seenPorts.add(c.port);
    candidates.push({
      backend: c.backend,
      port: c.port,
      cmdline: c.cmdline,
      detection: 'docker',
      startedAt: c.startedAt,
    });
  }

  // Third source: every remaining TCP listener whose process/image we didn't
  // recognize — GUI-launched LM Studio (no `lms server` cmdline), renamed
  // llama.cpp builds, and above all hand-rolled OpenAI-compatible servers
  // (FastAPI/uvicorn scripts wrapping mlx_lm or mlx_vlm, like a custom
  // model_server.py — all invisible while
  // this path only covered a hard-coded handful of ports). The fingerprint
  // step gates hard (must answer /v1/models with a non-empty, non-gateway
  // model list), so a random web app just fails the probe and is dropped —
  // and is then backed off (probeBackoff.ts) so we stop knocking on its door
  // every cycle. This is also the only path that produces 'openai-compat'
  // suspects, which fingerprintVllm can upgrade to 'vllm' via the /metrics
  // namespace probe.
  for (const c of selectBlindCandidates(listening, seenPorts, {
    agentPort: AGENT_PORT,
    excludePorts: OPERATOR_EXCLUDED_PORTS,
    // This exact (port, pid) failed its fingerprint recently — it's a listener
    // that merely shares the machine with a model server. Leave it alone
    // instead of 404-ing its access log every 5s. SSH port forwards are
    // skipped too: the model behind one runs on another machine (see
    // isPortForwarder).
    shouldSkip: (port, pid) =>
      portBackoff.shouldSkip(port, pid, scanAt) ||
      (pid !== undefined && isPortForwarder(procByPid.get(pid)?.cmdline)),
  })) {
    seenPorts.add(c.port);
    candidates.push({
      ...c,
      // The listener's pid is known from the socket table even though its
      // cmdline matched no backend regex — attach it so the dashboard can say
      // *what* is serving (model_server.py) instead of just "openai-compat".
      cmdline: c.pid !== undefined ? procByPid.get(c.pid)?.cmdline : undefined,
      detection: 'port-fingerprint',
    });
  }

  // Fingerprint each candidate in parallel. Failed fingerprints get dropped — we don't
  // emit instances we can't confirm are an HTTP inference server. The cost of a false
  // negative (one missing row) is lower than a false positive (a random listener
  // mislabelled as a model).
  const results = await Promise.allSettled(
    candidates.map(c => fingerprintEndpoint(c.backend, c.port)),
  );

  const instances: ModelInstance[] = [];
  const fingerprintedAt = Date.now();
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    // allSettled preserves input order, so results[i] pairs with candidates[i].
    // Indexing rather than reading r.value.candidate is what lets the rejected
    // branch record a failure too — a rejection carries no candidate with it.
    const candidate = candidates[i];
    const fp = r.status === 'fulfilled' ? r.value : null;
    if (candidate.detection === 'port-fingerprint') {
      if (fp) portBackoff.recordSuccess(candidate.port, candidate.pid);
      else portBackoff.recordFailure(candidate.port, candidate.pid, fingerprintedAt);
    }
    if (!fp) continue;
    const backend = fp.backend ?? candidate.backend;
    // For backends pinned to one model by a launch-time --model arg, the
    // cmdline hint is authoritative regardless of what /v1/models returns.
    // mlx is the motivating case: mlx_lm.server / mlx_vlm.server list every
    // model in ~/.cache/huggingface/hub at /v1/models even though --model
    // pins the running process to one. Without this narrowing, every mlx
    // port on a host claims to serve the full catalog and the gateway
    // routes by SQLite tie-break — landing on a port whose actual loaded
    // model is different from what was requested.
    const pinnedByCmdline = new Set<InstanceBackend>(['mlx', 'tgi']);
    const useCmdlineHint = pinnedByCmdline.has(backend) && !!candidate.modelHint;
    const rawNames = fp.modelNames.length > 0
      ? fp.modelNames
      : (candidate.modelHint ? [candidate.modelHint] : []);
    const modelNames = useCmdlineHint ? [candidate.modelHint!] : rawNames;
    // Single-model backends (llamacpp, vllm, mlx, tgi) serve every modelNames
    // entry. If the fingerprint didn't yield an explicit loaded list, fall back
    // to "everything we know about is loaded" — empty arrays here would render
    // as "0 loaded" in the UI even when the process is happily serving requests.
    // Backends whose process serves a single fixed model. llama-swap explicitly
    // does NOT belong here — it routes between many models and only one is hot
    // at a time, so we never want to claim its full catalog is loaded.
    const singleModelBackends = new Set(['llamacpp', 'vllm', 'mlx', 'tgi', 'openai-compat']);
    // For pinnedByCmdline backends, narrow loadedModelNames to the cmdline
    // hint too — the fingerprint's loaded list is the catalog (wrong) so
    // trusting it would re-introduce the gateway routing ambiguity.
    const loadedModelNames = useCmdlineHint
      ? [candidate.modelHint!]
      : fp.loadedModelNames !== undefined && fp.loadedModelNames.length > 0
        ? fp.loadedModelNames
        : singleModelBackends.has(backend) ? modelNames : fp.loadedModelNames;
    // Backfill quantization for any final name the fingerprint couldn't tag
    // (cmdline-hint fallback path, /v1/models for llama.cpp builds that don't
    // expose model path in /props, etc). Size requires a per-model API call
    // we don't make outside ollama, so it stays missing — that's expected.
    const modelDetails: Record<string, { size?: string; quantization?: string }> = { ...(fp.modelDetails ?? {}) };
    for (const n of modelNames) {
      if (modelDetails[n]?.quantization) continue;
      const q = extractGgufQuantization(n);
      if (q) modelDetails[n] = { ...(modelDetails[n] ?? {}), quantization: q };
    }
    instances.push({
      port: candidate.port,
      backend,
      pid: candidate.pid,
      endpoint: `http://127.0.0.1:${candidate.port}`,
      modelNames,
      loadedModelNames,
      contextLength: fp.contextLength,
      startedAt: candidate.startedAt,
      detectionMethod: candidate.detection,
      supervisor: candidate.detection === 'docker'
        ? 'docker'
        : candidate.pid !== undefined ? classifySupervisor(candidate.pid, procByPid) : undefined,
      cmdline: candidate.cmdline ? truncate(redactSecrets(candidate.cmdline), CMDLINE_MAX_LEN) : undefined,
      modelDetails: Object.keys(modelDetails).length > 0 ? modelDetails : undefined,
    });
  }

  await enrichWithRamAndGpu(instances);

  // Sort by port (deterministic for diffs and content-gated upserts).
  instances.sort((a, b) => a.port - b.port);

  return instances;
}

const AGENT_PORT = parseInt(process.env.AGENT_PORT || '3001', 10);

// Ports we never blind-probe. Not a "known non-model" list (that's a losing
// game — the fingerprint gate + backoff already make a wrong guess cost two
// requests an hour); these are the services where an HTTP GET is *noisy*:
// binary-protocol databases/brokers log a protocol error on every probe.
// Privileged ports (<1024) are skipped wholesale — model servers don't run
// there, and system daemons (sshd, cups, mDNS…) are the noisiest of all.
export const NEVER_PROBE_PORTS: ReadonlySet<number> = new Set([
  3306,          // mysql / mariadb
  5432,          // postgres
  6379,          // redis
  27017, 27018, 27019, // mongodb
  9092, 29092,   // kafka (docker-compose default host mapping)
  5672,          // rabbitmq amqp
  11211,         // memcached
  2049,          // nfs
  5900, 3389,    // vnc / rdp
]);

// Operator escape hatch: MODEL_PROBE_EXCLUDE_PORTS=8888,8502 keeps specific
// listeners (a jupyter, a streamlit) out of the blind probe entirely.
const OPERATOR_EXCLUDED_PORTS: ReadonlySet<number> = new Set(
  (process.env.MODEL_PROBE_EXCLUDE_PORTS ?? '')
    .split(',')
    .map(s => parseInt(s.trim(), 10))
    .filter(n => Number.isInteger(n) && n > 0),
);

export interface BlindCandidate {
  backend: InstanceBackend;
  port: number;
  pid?: number;
}

type ListenerLike = { port: number; protocol: 'tcp' | 'udp'; pid?: number };

// Pick the TCP listeners worth an HTTP fingerprint even though nothing about
// their process or container identified them. Every port not already claimed
// by the process/docker scan is a candidate — the fingerprint decides, not
// the port number. Well-known defaults keep their backend hint so the right
// fingerprinter (with its richer catalog endpoints) runs first; everything
// else is probed as generic openai-compat.
export function selectBlindCandidates(
  listening: ListenerLike[],
  claimedPorts: ReadonlySet<number>,
  opts: {
    agentPort: number;
    excludePorts?: ReadonlySet<number>;
    shouldSkip?: (port: number, pid: number | undefined) => boolean;
  },
): BlindCandidate[] {
  const out: BlindCandidate[] = [];
  const seen = new Set<number>();
  for (const p of listening) {
    if (p.protocol !== 'tcp') continue;
    if (seen.has(p.port) || claimedPorts.has(p.port)) continue;
    if (p.port === opts.agentPort || p.port < 1024) continue;
    if (NEVER_PROBE_PORTS.has(p.port) || opts.excludePorts?.has(p.port)) continue;
    if (opts.shouldSkip?.(p.port, p.pid)) continue;
    // Dual-stack servers show up twice (v4 + v6 rows); one probe is enough.
    seen.add(p.port);
    out.push({ backend: suspectBackendForPort(p.port), port: p.port, pid: p.pid });
  }
  return out;
}

// An ssh client's listener is a port forward (`ssh -L`): the server behind it
// runs on another machine, which reports it itself if it has an agent. An SSH
// tunnel to a remote GPU box's model ports otherwise passes the fingerprint and
// lists the remote models as served by the tunnel's host.
export function isPortForwarder(cmdline: string | undefined): boolean {
  const argv0 = (cmdline ?? '').trim().split(/\s+/)[0] ?? '';
  return argv0.split('/').pop() === 'ssh';
}

function suspectBackendForPort(port: number): InstanceBackend {
  if (port === 1234) return 'lmstudio';
  if (port === 11434) return 'ollama';
  return 'openai-compat';
}

// The fleetlight dashboard's own /v1/models is an OpenAI-shaped catalog of
// the WHOLE fleet, decorated with non-standard `backends` / `alias_for`
// fields. It listens right next to the agent on the dashboard host (:3030)
// and would pass a naive fingerprint — reporting every fleet model as served
// by that host's :3030 and routing gateway traffic back into the gateway.
// Reject anything that carries those extensions.
export function isAggregatorCatalog(entries: Record<string, unknown>[]): boolean {
  return entries.some(e => Array.isArray(e.backends) || 'alias_for' in e);
}

// exo stamps every catalog entry with owned_by "exo".
export function isExoCatalog(entries: Record<string, unknown>[]): boolean {
  return entries.length > 0 && entries.every(e => e.owned_by === 'exo');
}

// Model ids of exo's running instances, from GET /state. The instance shape
// is exo-internal (`{ <id>: { MlxRing: { shardAssignments: { modelId } } } }`
// at the time of writing) and not a stable contract, so rather than pinning
// a path we collect every `modelId` string anywhere under `instances` —
// deliberately NOT under `downloads`, whose entries carry modelId too.
export function exoLoadedModelIds(state: unknown): string[] {
  if (!state || typeof state !== 'object') return [];
  const instances = (state as { instances?: unknown }).instances;
  if (!instances || typeof instances !== 'object') return [];
  const found = new Set<string>();
  const walk = (node: unknown, depth: number): void => {
    if (depth > 12 || !node || typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if ((k === 'modelId' || k === 'model_id') && typeof v === 'string' && v) found.add(v);
      else walk(v, depth + 1);
    }
  };
  walk(instances, 0);
  return [...found];
}

// === Process enumeration ===

interface ProcessCandidate {
  pid: number;
  cmdline: string;
  backend: InstanceBackend;
  port?: number;
  modelHint?: string;
}

// Enumerate inference processes AND resolve each candidate's pid to the
// descendant process that actually owns the listening socket. Without this,
// SCREEN-wrapped servers (e.g. `screen -dmS … python -m mlx_vlm.server`)
// attribute the listening port to the SCREEN parent — wrong RAM, wrong pid
// for any future Stop action.
//
// portsByPid is taken as input so we can build the tree-walk once with the
// kernel's listening-socket table.
function enumerateInferenceProcesses(
  portsByPid: Map<number, number[]>,
  procs: ProcEntry[],
): ProcessCandidate[] {
  if (procs.length === 0) return [];

  // Build pid maps + parent→children tree.
  const byPid = new Map<number, ProcEntry>();
  const childrenOf = new Map<number, number[]>();
  for (const p of procs) {
    byPid.set(p.pid, p);
    const list = childrenOf.get(p.ppid) ?? [];
    list.push(p.pid);
    childrenOf.set(p.ppid, list);
  }

  // BFS descendants of `rootPid` looking for one that owns a port in `targets`
  // (or any port at all when targets is null). Returns the first hit, or
  // undefined if no descendant is a listener. Bounded so a runaway tree
  // (init → 5000 children) can't blow the stack.
  const findListenerInTree = (
    rootPid: number,
    targets: Set<number> | null,
  ): { pid: number; port: number } | undefined => {
    const queue: number[] = [rootPid];
    const seen = new Set<number>();
    let steps = 0;
    while (queue.length && steps < 500) {
      const pid = queue.shift()!;
      if (seen.has(pid)) continue;
      seen.add(pid);
      steps++;
      const owned = portsByPid.get(pid);
      if (owned) {
        for (const port of owned) {
          if (targets === null || targets.has(port)) return { pid, port };
        }
      }
      for (const child of childrenOf.get(pid) ?? []) queue.push(child);
    }
    return undefined;
  };

  // Two-phase: first match cmdlines, then deduplicate by listener pid+port.
  // Both the SCREEN parent and its python child will match identifyBackend
  // because the SCREEN cmdline embeds the wrapped invocation as one argv.
  // `port` here is the EXPLICIT cmdline-declared port only; `defaultPort` is
  // the backend's conventional default, used as a search target but — unlike
  // an explicit flag — never trusted over what the kernel says the pid bound.
  type Raw = ProcessCandidate & { rawPid: number; defaultPort?: number };
  const matched: Raw[] = [];
  for (const p of procs) {
    if (/fleetlight\/packages\/agent/.test(p.cmdline) && /src\/index/.test(p.cmdline)) continue;
    if (/^\s*(?:ps|grep)\s/.test(p.cmdline)) continue;
    const backend = identifyBackend(p.cmdline);
    if (!backend) continue;
    if (isOllamaRunner(p, byPid)) continue;
    const explicitPort = parsePortFromCmdline(p.cmdline, backend);
    matched.push({
      pid: p.pid,
      rawPid: p.pid,
      cmdline: p.cmdline,
      backend,
      port: explicitPort,
      defaultPort: explicitPort === undefined ? defaultPortForBackend(backend) : undefined,
      modelHint: parseModelHintFromCmdline(p.cmdline, backend),
    });
  }
  if (matched.length === 0) return [];

  // For each candidate, resolve the actual listener pid. If the candidate's
  // own pid already owns the parsed port, keep it. Otherwise walk descendants
  // and find one that does. If the descendant has a cleaner cmdline (e.g.
  // python -m mlx_vlm.server vs SCREEN -dmS ... bash -lc ...), use the
  // descendant's cmdline for the displayed entry.
  // `port` is required at this layer (we only resolve a candidate when we have
  // either a parsed port or a listener port). The outer ProcessCandidate keeps
  // it optional for the input shape only.
  type Resolved = Omit<ProcessCandidate, 'port'> & { port: number; score: number };
  const resolved: Resolved[] = [];
  for (const raw of matched) {
    const targetPort = raw.port ?? raw.defaultPort;
    const targets = targetPort !== undefined ? new Set([targetPort]) : null;
    // Step 1: does this pid itself own the target port?
    const ownPorts = portsByPid.get(raw.rawPid);
    let chosen: { pid: number; port: number; cmdline: string } | undefined;
    if (ownPorts && (targets === null ? ownPorts.length > 0 : ownPorts.some(p => targets.has(p)))) {
      // Direct match — use the candidate as-is.
      const port = targets === null ? ownPorts[0] : ownPorts.find(p => targets.has(p))!;
      chosen = { pid: raw.rawPid, port, cmdline: raw.cmdline };
    } else {
      // Step 2: BFS descendants.
      const found = findListenerInTree(raw.rawPid, targets);
      if (found) {
        const desc = byPid.get(found.pid);
        chosen = {
          pid: found.pid,
          port: found.port,
          // Prefer the descendant's cmdline only if it ALSO matches an inference
          // backend regex — otherwise we'd swap a useful "python -m vllm …"
          // for a useless "bash -c …" wrapper line.
          cmdline: desc && identifyBackend(desc.cmdline) ? desc.cmdline : raw.cmdline,
        };
      } else if (raw.port !== undefined) {
        // No listener found in tree, but the cmdline EXPLICITLY declared a
        // port — keep it, low confidence (the bind may be pending or failed).
        chosen = { pid: raw.rawPid, port: raw.port, cmdline: raw.cmdline };
      } else {
        // No explicit port. Before pinning the backend default, trust the
        // kernel: if this pid (or a descendant) owns SOME port, that beats a
        // convention — a llama-server whose port comes from a config file
        // isn't on 8080, and fingerprinting 8080 would either miss it or hit
        // an unrelated listener.
        const ownedPort = ownPorts?.find(p => p !== AGENT_PORT);
        if (ownedPort !== undefined) {
          chosen = { pid: raw.rawPid, port: ownedPort, cmdline: raw.cmdline };
        } else {
          const inTree = findListenerInTree(raw.rawPid, null);
          if (inTree) {
            const desc = byPid.get(inTree.pid);
            chosen = {
              pid: inTree.pid,
              port: inTree.port,
              cmdline: desc && identifyBackend(desc.cmdline) ? desc.cmdline : raw.cmdline,
            };
          } else if (raw.defaultPort !== undefined) {
            chosen = { pid: raw.rawPid, port: raw.defaultPort, cmdline: raw.cmdline };
          }
        }
      }
    }
    if (!chosen) continue;

    // Score: lower is better. Prefer candidates whose pid is itself the listener
    // (score 0), then descendant-resolved (score 1), then cmdline-declared with
    // no listener match (score 2). Used to dedupe when both parent and child
    // pid produced overlapping candidates for the same port.
    let score: number;
    if (chosen.pid === raw.rawPid && ownPorts?.includes(chosen.port)) score = 0;
    else if (chosen.pid !== raw.rawPid) score = 1;
    else score = 2;

    resolved.push({
      pid: chosen.pid,
      cmdline: chosen.cmdline,
      backend: raw.backend,
      port: chosen.port,
      modelHint: raw.modelHint ?? parseModelHintFromCmdline(chosen.cmdline, raw.backend),
      score,
    });
  }

  // Dedupe by (port, pid) keeping the lowest-score entry. Two raws on the same
  // port can resolve to the same listener pid via different paths (parent +
  // child both matched) — first-come-first-served would pick arbitrarily.
  const bestByKey = new Map<string, Resolved>();
  for (const r of resolved) {
    const key = `${r.port}:${r.pid}`;
    const existing = bestByKey.get(key);
    if (!existing || r.score < existing.score) bestByKey.set(key, r);
  }
  // Also dedupe per port across pids — same port should never have two pids
  // (only one listener). Prefer lower score, then lower pid for determinism.
  const bestByPort = new Map<number, Resolved>();
  for (const r of bestByKey.values()) {
    const existing = bestByPort.get(r.port);
    if (!existing || r.score < existing.score || (r.score === existing.score && r.pid < existing.pid)) {
      bestByPort.set(r.port, r);
    }
  }

  return Array.from(bestByPort.values()).map(({ score: _s, ...rest }) => rest);
}

// Ollama loads a model by spawning its own bundled `llama-server` (child of
// `ollama serve`, bound to 127.0.0.1 on an ephemeral port, model given as a
// blob-store sha256 path). That's an implementation detail of the ollama
// endpoint we already list on :11434 — surfacing it as a second llama.cpp
// instance named "sha256-2049f5…" only confuses the Models page and lets the
// gateway route around ollama's own API.
export function isOllamaRunner(proc: ProcEntry, byPid: Map<number, ProcEntry>): boolean {
  if (/\/blobs\/sha256-[0-9a-f]{64}(?:\s|$)/.test(proc.cmdline)) return true;
  const parent = byPid.get(proc.ppid);
  return !!parent && /\bollama\s+serve\b/.test(parent.cmdline);
}

function identifyBackend(cmd: string): InstanceBackend | null {
  // Order: most specific → least. A cmdline can match multiple patterns
  // (e.g. python wrapper calling llama-server) — first match wins.
  // llama-swap is checked BEFORE llama-server because its cmdline often
  // contains "llama-server" as a subcommand reference in the config file path.
  if (/(?:^|[\/\s])llama-swap(?:[-_a-z0-9]*)(?:\s|$)/.test(cmd)) return 'llama-swap';
  if (/(?:^|[\/\s])llama-server(?:\s|$)/.test(cmd)) return 'llamacpp';
  if (/\bollama\s+serve\b/.test(cmd)) return 'ollama';
  if (/(?:^|[\/\s])vllm\s+serve\b/.test(cmd)) return 'vllm';
  if (/python[0-9.]*\s+(?:.*\s+)?-m\s+vllm(?:\.|\s)/.test(cmd)) return 'vllm';
  if (/python[0-9.]*\s+(?:.*\s+)?-m\s+mlx_lm(?:\.|\s)/.test(cmd)) return 'mlx';
  if (/python[0-9.]*\s+(?:.*\s+)?-m\s+mlx_vlm(?:\.|\s)/.test(cmd)) return 'mlx';
  if (/\bmlx_lm\.server\b/.test(cmd)) return 'mlx';
  if (/\bmlx_vlm\.server\b/.test(cmd)) return 'mlx';
  if (/(?:^|[\/\s])text-generation-launcher(?:\s|$)/.test(cmd)) return 'tgi';
  if (/(?:^|[\/\s])text-generation-server(?:\s|$)/.test(cmd)) return 'tgi';
  if (/(?:^|[\/\s])lms\s+server\b/.test(cmd)) return 'lmstudio';
  return null;
}

// Explicitly-declared port only (--port flag or OLLAMA_HOST). Backend default
// ports live in defaultPortForBackend — the resolution layer treats the two
// differently (an explicit flag is trusted even unbound; a default is only a
// search hint and loses to whatever port the pid actually owns).
function parsePortFromCmdline(cmd: string, backend: InstanceBackend): number | undefined {
  // Universal: --port N or --port=N
  const portFlag = cmd.match(/--port[=\s]+(\d+)/);
  if (portFlag) return parseInt(portFlag[1], 10);

  // ollama: OLLAMA_HOST=host:port env-style is the canonical way to override
  if (backend === 'ollama') {
    const envHost = cmd.match(/OLLAMA_HOST=\S*?:(\d+)/);
    if (envHost) return parseInt(envHost[1], 10);
  }
  return undefined;
}

function defaultPortForBackend(backend: InstanceBackend): number | undefined {
  if (backend === 'ollama') return 11434;
  if (backend === 'llamacpp') return 8080;
  if (backend === 'lmstudio') return 1234;
  return undefined;
}

function parseModelHintFromCmdline(cmd: string, backend: InstanceBackend): string | undefined {
  // llama-server: -m <path>
  if (backend === 'llamacpp') {
    const dashM = cmd.match(/(?:^|\s)-m\s+(\S+)/);
    const longModel = cmd.match(/--model[=\s]+(\S+)/);
    const raw = dashM?.[1] ?? longModel?.[1];
    if (raw) {
      const base = raw.split('/').pop() || raw;
      return base.replace(/\.gguf$/i, '');
    }
    return undefined;
  }
  // vllm serve <MODEL_ID> [...] OR --model <MODEL_ID>
  if (backend === 'vllm') {
    const positional = cmd.match(/vllm\s+serve\s+(\S+)/);
    if (positional) return positional[1];
    const longModel = cmd.match(/--model[=\s]+(\S+)/);
    if (longModel) return longModel[1];
  }
  // mlx/tgi: --model only
  if (backend === 'mlx' || backend === 'tgi') {
    const longModel = cmd.match(/--model[=\s]+(\S+)/);
    if (longModel) return longModel[1];
  }
  return undefined;
}

// === Docker introspection ===

interface DockerCandidate {
  backend: InstanceBackend;
  port: number;
  cmdline?: string;
  startedAt?: string;
}

async function enumerateDockerInferenceContainers(): Promise<DockerCandidate[]> {
  const result = await collectContainers().catch(() => ({ available: false, items: [] as Awaited<ReturnType<typeof collectContainers>>['items'] }));
  if (!result.available || !result.items) return [];

  const out: DockerCandidate[] = [];
  for (const c of result.items) {
    if (c.status !== 'running') continue;
    const backend = identifyContainerBackend(c.image);
    if (!backend) continue;
    const ports = parseDockerPorts(c.ports);
    for (const port of ports) {
      out.push({
        backend,
        port,
        cmdline: `docker:${c.name} image=${c.image}`,
        startedAt: c.createdAt,
      });
    }
  }
  return out;
}

function identifyContainerBackend(image: string): InstanceBackend | null {
  const i = image.toLowerCase();
  if (i.includes('vllm')) return 'vllm';
  if (i.includes('ollama')) return 'ollama';
  if (i.includes('llamacpp') || i.includes('llama-cpp') || i.includes('llama.cpp')) return 'llamacpp';
  if (i.includes('text-generation-inference') || i.includes('/tgi') || i.includes(':tgi')) return 'tgi';
  if (i.includes('lmstudio')) return 'lmstudio';
  return null;
}

function parseDockerPorts(ports: string[]): number[] {
  // docker ps -a --format '{{json .}}' Ports field examples:
  //   "0.0.0.0:8080->8080/tcp"
  //   ":::8080->8080/tcp"
  //   "0.0.0.0:8080->8080/tcp, :::8080->8080/tcp"
  //   "8080/tcp"  (no host mapping — not reachable from host, skip)
  const out = new Set<number>();
  for (const raw of ports) {
    for (const piece of raw.split(',')) {
      const match = piece.match(/(?:[\d.]+|:):(\d+)->\d+\/tcp/) || piece.match(/^\s*(\d+)->\d+\/tcp/);
      if (match) out.add(parseInt(match[1], 10));
    }
  }
  return [...out];
}

// === HTTP fingerprinting ===

interface FingerprintResult {
  backend?: InstanceBackend;
  modelNames: string[];
  loadedModelNames?: string[];
  contextLength?: number;
  modelDetails?: Record<string, { size?: string; quantization?: string }>;
}

async function fingerprintEndpoint(suspect: InstanceBackend, port: number): Promise<FingerprintResult | null> {
  switch (suspect) {
    case 'ollama':     return fingerprintOllama(port);
    case 'llamacpp':   return fingerprintLlamacpp(port);
    case 'vllm':       return fingerprintVllm(port, suspect);
    case 'lmstudio':   return fingerprintLmStudio(port);
    case 'llama-swap': return fingerprintLlamaSwap(port);
    case 'openai-compat':
      // Generic suspects go through the vllm fingerprinter so the /metrics
      // namespace probe can upgrade them to 'vllm'.
      return fingerprintVllm(port, suspect);
    case 'mlx':
    case 'tgi':
    default:
      return fingerprintGeneric(suspect, port);
  }
}

async function fingerprintLlamaSwap(port: number): Promise<FingerprintResult | null> {
  // Configured catalog from /v1/models.
  const catalog = await httpGetJson<{ data?: { id: string }[] }>(port, '/v1/models');
  if (!catalog?.data) return null;
  const modelNames = catalog.data.map(d => d.id);
  // /running lists the currently-served upstream(s) as
  //   {"running": [{"model": "<id>", "state": "ready", "name": "<display>", …}]}
  // (see llama-swap internal/server/api.go::handleRunning — key is `running`,
  // and `model` is the ID that matches /v1/models; `name` is a config display
  // name that may be empty). Older forks used a `models` key — accept both.
  // If the endpoint doesn't respond, loadedModelNames stays undefined — the UI
  // shows a "proxy" chip and the catalog without false claims about what's hot,
  // and the getModels() projection reports the catalog as 'available'.
  const running = await httpGetJson<{ running?: unknown[]; models?: unknown[] }>(port, '/running');
  let loaded: string[] | undefined;
  const entries = running && (Array.isArray(running.running) ? running.running
    : Array.isArray(running.models) ? running.models : undefined);
  if (entries) {
    loaded = entries
      .map(m => {
        if (typeof m === 'string') return m;
        if (m && typeof m === 'object') {
          const o = m as Record<string, unknown>;
          return typeof o.model === 'string' && o.model ? o.model
            : (typeof o.name === 'string' ? o.name : '');
        }
        return '';
      })
      .filter((s): s is string => !!s);
  }
  return { backend: 'llama-swap', modelNames, loadedModelNames: loaded };
}

interface OllamaTagsResp {
  models?: { name: string; size?: number; details?: { quantization_level?: string } }[];
}
interface OllamaPsResp { models?: { name: string }[] }

async function fingerprintOllama(port: number): Promise<FingerprintResult | null> {
  // httpGetJson never rejects (errors → null), so plain Promise.all is safe.
  const [tags, ps] = await Promise.all([
    httpGetJson<OllamaTagsResp>(port, '/api/tags'),
    httpGetJson<OllamaPsResp>(port, '/api/ps'),
  ]);
  if (!tags?.models) return null;
  const modelNames = tags.models.map(m => m.name);
  const loaded = ps?.models ? ps.models.map(m => m.name) : [];
  const modelDetails: Record<string, { size?: string; quantization?: string }> = {};
  for (const m of tags.models) {
    const sizeGb = m.size ? Math.round((m.size / (1024 ** 3)) * 10) / 10 : undefined;
    modelDetails[m.name] = {
      size: sizeGb ? `${sizeGb}GB` : undefined,
      quantization: m.details?.quantization_level,
    };
  }
  return { backend: 'ollama', modelNames, loadedModelNames: loaded, modelDetails };
}

interface LlamacppPropsResp {
  default_generation_settings?: {
    model?: string;
    n_ctx?: number;
    params?: { model?: string; n_ctx?: number };
  };
}

async function fingerprintLlamacpp(port: number): Promise<FingerprintResult | null> {
  const props = await httpGetJson<LlamacppPropsResp>(port, '/props');
  if (props) {
    const dg = props.default_generation_settings;
    const modelPath = dg?.model ?? dg?.params?.model;
    const ctx = dg?.n_ctx ?? dg?.params?.n_ctx;
    let names: string[] = [];
    const modelDetails: Record<string, { size?: string; quantization?: string }> = {};
    if (modelPath) {
      const base = modelPath.split('/').pop() || modelPath;
      const name = base.replace(/\.gguf$/i, '');
      names = [name];
      const quant = extractGgufQuantization(name);
      if (quant) modelDetails[name] = { quantization: quant };
    }
    return {
      backend: 'llamacpp',
      modelNames: names,
      loadedModelNames: names,
      contextLength: ctx,
      modelDetails,
    };
  }
  // Fallback: /v1/models — confirms it's at least HTTP-serving.
  const generic = await fingerprintGeneric('llamacpp', port);
  if (generic) return { ...generic, backend: 'llamacpp' };
  return null;
}

// Pull quantization tag (Q4_K_M, Q5_0, IQ3_XS, etc.) out of a GGUF basename.
// llama.cpp's /props doesn't surface it separately; the filename is the only
// reliable source we have without re-parsing the GGUF header.
function extractGgufQuantization(name: string): string | undefined {
  const m = name.match(/[._-](I?Q\d[A-Z0-9_]*)/i);
  return m ? m[1].toUpperCase() : undefined;
}

interface VllmModelsResp {
  data?: { id: string; max_model_len?: number }[];
}

async function fingerprintVllm(port: number, suspect: InstanceBackend): Promise<FingerprintResult | null> {
  const models = await httpGetJson<VllmModelsResp>(port, '/v1/models');
  if (!isModelCatalog(models)) return null;
  // /metrics exposing `vllm:` namespace is the vllm fingerprint that distinguishes
  // it from "any other OpenAI-compatible server." It's also a weaker, flakier
  // signal (times out under GPU load, absent with --disable-log-stats) than the
  // cmdline/docker-image match that made this candidate a vllm suspect in the
  // first place — so it can only upgrade a generic suspect, never downgrade an
  // already-identified vllm. When the suspect is vllm we skip the probe entirely.
  const isVllm = suspect === 'vllm'
    || ((await httpGetText(port, '/metrics'))?.includes('vllm:') ?? false);
  // A blind candidate that answers /v1/models could also be a LiteLLM proxy
  // (the fleet's client-facing gateways on :4000). Ours require a key (401 →
  // null above), but an unauthenticated LiteLLM would list its whole alias
  // catalog as if this host served it. LiteLLM is the only thing that answers
  // "I'm alive" on /health/liveliness — skip it. Only paid for on success.
  if (!isVllm && suspect === 'openai-compat') {
    const live = await httpGetText(port, '/health/liveliness');
    if (live && /alive/i.test(live)) return null;
    // exo's /v1/models is its *downloadable* catalog (54 entries on the Mac
    // Studios), not what's loaded — that lives in /state.instances. Report
    // only loaded models; an idle exo serves nothing and is dropped, same as
    // any other listener that isn't serving a model right now.
    if (isExoCatalog(models.data)) {
      const loaded = exoLoadedModelIds(await httpGetJson<unknown>(port, '/state'));
      if (loaded.length === 0) return null;
      return { backend: 'openai-compat', modelNames: loaded, loadedModelNames: loaded };
    }
  }
  const ids = models.data.map(m => m.id);
  return {
    backend: isVllm ? 'vllm' : 'openai-compat',
    modelNames: ids,
    loadedModelNames: ids,
    contextLength: models.data[0]?.max_model_len,
  };
}

interface LmStudioExtendedResp {
  data?: { id: string; state?: string; max_context_length?: number }[];
}

async function fingerprintLmStudio(port: number): Promise<FingerprintResult | null> {
  const ext = await httpGetJson<LmStudioExtendedResp>(port, '/api/v0/models');
  if (ext?.data) {
    const loaded = ext.data.filter(m => m.state === 'loaded').map(m => m.id);
    return {
      backend: 'lmstudio',
      modelNames: ext.data.map(m => m.id),
      loadedModelNames: loaded,
      contextLength: ext.data[0]?.max_context_length,
    };
  }
  const v1 = await httpGetJson<{ data?: { id: string }[] }>(port, '/v1/models');
  if (v1?.data) {
    const ids = v1.data.map(d => d.id);
    return { backend: 'lmstudio', modelNames: ids, loadedModelNames: ids };
  }
  return null;
}

async function fingerprintGeneric(suspect: InstanceBackend, port: number): Promise<FingerprintResult | null> {
  const data = await httpGetJson<{ data?: { id: string }[] }>(port, '/v1/models');
  if (isModelCatalog(data)) {
    const ids = data.data.map(d => d.id);
    return { backend: suspect, modelNames: ids, loadedModelNames: ids };
  }
  return null;
}

// Strict shape check for a /v1/models answer. Blind probing means this runs
// against arbitrary web apps: a 200 with an HTML body already fails JSON
// parsing, but a JSON API that happens to have a `data` array (or an
// aggregating gateway — see isAggregatorCatalog) must not pass either.
function isModelCatalog<T extends { data?: { id: string }[] }>(
  resp: T | null | undefined,
): resp is T & { data: NonNullable<T['data']> } {
  if (!resp || typeof resp !== 'object') return false;
  const data = (resp as { data?: unknown }).data;
  if (!Array.isArray(data) || data.length === 0) return false;
  const entries = data as unknown[];
  if (!entries.every(e => !!e && typeof e === 'object' && typeof (e as { id?: unknown }).id === 'string')) return false;
  return !isAggregatorCatalog(entries as Record<string, unknown>[]);
}

// Node's undici-backed fetch pools TCP sockets by default. If we return early
// on !res.ok OR throw mid-body, the socket stays in the pool waiting for
// reuse — but since we hit a different port/host on each fingerprint and
// never await another response on the same socket, it sits ESTABLISHED until
// the remote end closes (which ollama doesn't always do quickly). After
// ~50 probe cycles the agent has ~50 leaked sockets to ollama, eventually
// wedging the push loop entirely. Real-world impact: an agent silently
// stopped pushing after ~24h, repeatedly.
//
// The fix that actually matters is `res.body.cancel()` in finally: it drains
// any unconsumed body so undici releases the socket immediately on the client
// side. (The `Connection: close` header below is best-effort at most —
// Connection is a fetch-spec forbidden header and undici strips it from the
// request, so don't count on the server closing its end.)
async function httpGetJson<T>(port: number, path: string): Promise<T | null> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
  let res: Response | undefined;
  try {
    res = await fetch(`http://127.0.0.1:${port}${path}`, {
      signal: ctrl.signal,
      headers: { 'Connection': 'close' },
    });
    if (!res.ok) return null;
    return await res.json() as T;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
    if (res?.body && !res.bodyUsed) {
      try { await res.body.cancel(); } catch { /* ignore */ }
    }
  }
}

async function httpGetText(port: number, path: string): Promise<string | null> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
  let res: Response | undefined;
  try {
    res = await fetch(`http://127.0.0.1:${port}${path}`, {
      signal: ctrl.signal,
      headers: { 'Connection': 'close' },
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  } finally {
    clearTimeout(t);
    if (res?.body && !res.bodyUsed) {
      try { await res.body.cancel(); } catch { /* ignore */ }
    }
  }
}

// === RAM / GPU enrichment ===

// ps etime → seconds. Forms: "ss", "mm:ss", "hh:mm:ss", "dd-hh:mm:ss".
export function parseEtime(s: string): number | undefined {
  const m = s.trim().match(/^(?:(\d+)-)?(?:(\d+):)?(?:(\d+):)?(\d+)$/);
  if (!m) return undefined;
  const days = m[1] ? parseInt(m[1], 10) : 0;
  const parts = [m[2], m[3], m[4]].filter((p): p is string => p !== undefined).map(p => parseInt(p, 10));
  // parts is [ss] | [mm, ss] | [hh, mm, ss]
  let secs = 0;
  for (const p of parts) secs = secs * 60 + p;
  return days * 86400 + secs;
}

async function enrichWithRamAndGpu(instances: ModelInstance[]): Promise<void> {
  const pidsToFind = new Set<number>();
  for (const inst of instances) {
    if (inst.pid) pidsToFind.add(inst.pid);
  }
  if (pidsToFind.size === 0) return;

  // RAM via a targeted `ps -o pid=,rss= -p <pids>` (rss is KB on both Linux
  // and macOS). This replaces systeminformation's si.processes(), which walked
  // the ENTIRE process table every detection cycle just to read a handful of
  // RSS values — the detector's single biggest recurring cost on busy hosts.
  const pidList = Array.from(pidsToFind).join(',');
  let psOut = '';
  try {
    // etime ([[dd-]hh:]mm:ss, portable across macOS + Linux; `etimes` is
    // Linux-only) gives startedAt for process-detected instances — the
    // dashboard's Uptime column was a dash for everything but docker.
    const { stdout } = await execFileAsync('ps', ['-o', 'pid=,rss=,etime=', '-p', pidList], {
      timeout: PS_TIMEOUT_MS,
    });
    psOut = stdout;
  } catch (err) {
    // ps exits non-zero when ANY listed pid is gone, but still prints the
    // survivors — use that partial output rather than dropping RAM for all.
    psOut = (err as { stdout?: string }).stdout ?? '';
  }
  const ramByPid = new Map<number, number>();
  const startedByPid = new Map<number, string>();
  const now = Date.now();
  for (const line of psOut.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)(?:\s+(\S+))?$/);
    if (!m) continue;
    const pid = parseInt(m[1], 10);
    ramByPid.set(pid, Math.round(parseInt(m[2], 10) / 1024));
    const elapsed = m[3] ? parseEtime(m[3]) : undefined;
    if (elapsed !== undefined) startedByPid.set(pid, new Date(now - elapsed * 1000).toISOString());
  }
  for (const inst of instances) {
    if (inst.pid !== undefined) {
      const ram = ramByPid.get(inst.pid);
      if (ram !== undefined) inst.ramMb = ram;
      const started = startedByPid.get(inst.pid);
      if (started && !inst.startedAt) inst.startedAt = started;
    }
  }

  // GPU memory per process — Linux-only. nvidia-smi --query-compute-apps gives pid + used_memory.
  // On Apple Silicon there's no per-process GPU memory API; leave gpuMb undefined.
  if (process.platform === 'linux') {
    try {
      const { stdout } = await execFileAsync(
        'nvidia-smi',
        ['--query-compute-apps=pid,used_memory', '--format=csv,noheader,nounits'],
        { timeout: 3000 },
      );
      const gpuByPid = new Map<number, number>();
      for (const line of stdout.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const m = trimmed.match(/^(\d+)\s*,\s*(\d+)$/);
        if (m) gpuByPid.set(parseInt(m[1], 10), parseInt(m[2], 10));
      }
      for (const inst of instances) {
        if (inst.pid !== undefined) {
          const gpu = gpuByPid.get(inst.pid);
          if (gpu !== undefined) inst.gpuMb = gpu;
        }
      }
    } catch { /* nvidia-smi missing or no compute apps */ }
  }
}

