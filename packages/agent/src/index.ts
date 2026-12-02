import { v4 as uuidv4 } from 'uuid';
import type { AgentRegistration, MachineSpecs, Model } from '@fleetlight/shared';
import { collectMetrics } from './metrics/collector.js';
import { detectBackends } from './backends/detector.js';
import { getModels } from './backends/models.js';
import { detectModelInstances } from './backends/instances.js';
import { collectListeningPorts } from './services/ports.js';
import { scanLocalModels } from './backends/scanner.js';
import { createBusyLogger, normalizeDashboardUrl, pushWithRetry, shouldUseFallback } from './dashboards.js';
import { formatGpuSpec, NVIDIA_SPEC_QUERY } from './metrics/nvidia.js';
import { createIncidentService } from './incidents/service.js';
import { runCommand } from './incidents/exec.js';
import { loadIncidentConfig, agentConfigPath } from './incidents/config.js';
import { readFileTail } from './incidents/sources/logTail.js';
import { listProcesses } from './services/procTree.js';
import { pickLanIp, siteFromEnv } from './netinfo.js';
import { AGENT_TOKEN_HEADER, createRejectionLogger } from './auth.js';
import { createApp } from './app.js';
import { agentTokenProblem, loadAgentSettings } from './settings.js';
import { looksLikeAgentCommand } from './instanceLock.js';
import os from 'os';

const AGENT_PORT = parseInt(process.env.AGENT_PORT || '3001', 10);
// Listen address. Default all interfaces (the dashboard reaches agents over
// LAN/VPN). Set 127.0.0.1 when the dashboard reaches this agent through an SSH
// tunnel or runs on the same host.
const AGENT_BIND_HOST = process.env.AGENT_BIND_HOST || '0.0.0.0';
// Optional free-text site tag the dashboard groups machines by ("lab", "cloud").
const MACHINE_SITE = siteFromEnv(process.env);
if (process.env.MACHINE_SITE?.trim() && !MACHINE_SITE) {
  console.warn(`[agent] MACHINE_SITE=${JSON.stringify(process.env.MACHINE_SITE)} is not a valid site tag (1-32 letters, digits, spaces, . _ -) — not reported.`);
}
// DASHBOARD_URL, MACHINE_ID and AGENT_TOKEN: env first, then the agent config
// file (settings.ts), so service units need not carry the token.
const SETTINGS = loadAgentSettings();
const DASHBOARD_URL = SETTINGS.dashboardUrl;
const MACHINE_NAME = process.env.MACHINE_NAME || os.hostname();
// Standalone mode: when MACHINE_ID is not set explicitly, the agent still serves /api/*
// for local development but does NOT register with the dashboard or push metrics.
// This stops every `pnpm dev:agent` run from accumulating a fresh ghost machine row
// (since the old default of uuidv4() created a new id every restart).
const STANDALONE = !SETTINGS.machineId;
const MACHINE_ID = SETTINGS.machineId || uuidv4();
// Without a token the agent could not tell the dashboard from anyone else on
// the network, so it does not start.
const AGENT_TOKEN = SETTINGS.agentToken;
const TOKEN_PROBLEM = agentTokenProblem(AGENT_TOKEN);
if (TOKEN_PROBLEM || !AGENT_TOKEN) {
  console.error(
    `[agent] ${TOKEN_PROBLEM} Not starting.\n` +
    `Get the token on the dashboard host with \`node scripts/print-agent-token.mjs <machine-id>\`, then set ` +
    `AGENT_TOKEN in the environment or "agentToken" in ${agentConfigPath()}.`,
  );
  process.exit(1);
}
// Headers for every agent → dashboard request (registration and pushes).
const DASHBOARD_HEADERS = { 'Content-Type': 'application/json', [AGENT_TOKEN_HEADER]: AGENT_TOKEN };
const logTokenRejected = createRejectionLogger();
const notePushStatus = createBusyLogger();
const PUSH_INTERVAL = parseInt(process.env.PUSH_INTERVAL || '5000', 10);
const AGENT_VERSION = process.env.AGENT_VERSION || 'dev';
// mtime of the entry source — moves when code is rsynced + restarted, useful for "did my deploy land?"
import { statSync, readFileSync, writeFileSync, existsSync, unlinkSync, readdirSync, mkdirSync } from 'fs';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { join as joinPath, dirname } from 'path';
import { homedir } from 'os';
let CODE_MTIME: string;
try {
  const here = fileURLToPath(import.meta.url);
  CODE_MTIME = new Date(statSync(here).mtime).toISOString();
} catch {
  CODE_MTIME = 'unknown';
}

// Single-instance lock so we stop accumulating tsx-watch zombie chains across deploys.
// If an existing PID file points to a live process, we exit cleanly instead of fighting for port 3001.
// The pid file sits next to the agent config file (FLEETLIGHT_AGENT_CONFIG,
// default ~/.config/fleetlight/agent.json) unless AGENT_PID_FILE overrides it.
const PID_FILE = process.env.AGENT_PID_FILE || joinPath(dirname(agentConfigPath()), 'agent.pid');
// A live pid alone isn't proof another agent is running: after a reboot or on
// long-uptime hosts, the OS can hand the recorded pid to an unrelated process,
// which would make the agent refuse to start until someone deletes the pidfile.
// Confirm the process actually looks like this agent before yielding to it.
function pidLooksLikeAgent(pid: number): boolean {
  try {
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { timeout: 3000 }).toString();
    return looksLikeAgentCommand(out);
  } catch { return false; }
}
function acquireLock() {
  if (existsSync(PID_FILE)) {
    try {
      const oldPid = parseInt(readFileSync(PID_FILE, 'utf8').trim(), 10);
      if (oldPid && oldPid !== process.pid) {
        try {
          process.kill(oldPid, 0); // probe; throws if dead
          if (pidLooksLikeAgent(oldPid)) {
            console.error(`[agent] another instance is already running (pid ${oldPid}, pidfile ${PID_FILE}). Exiting.`);
            process.exit(2);
          }
          console.warn(`[agent] pidfile pid ${oldPid} is alive but not an agent process (pid reuse) — taking over.`);
        } catch {
          // stale pidfile — old process gone, we can take over
        }
      }
    } catch { /* unreadable pidfile — overwrite */ }
  }
  mkdirSync(dirname(PID_FILE), { recursive: true });
  writeFileSync(PID_FILE, String(process.pid));
  const cleanup = () => { try { if (parseInt(readFileSync(PID_FILE, 'utf8'), 10) === process.pid) unlinkSync(PID_FILE); } catch { /* */ } };
  process.on('exit', cleanup);
  process.on('SIGTERM', () => { cleanup(); process.exit(0); });
  process.on('SIGINT', () => { cleanup(); process.exit(0); });
}
acquireLock();

// Incident playbooks: read-only scans every 30 s; fixes only on request and
// only for playbooks enabled in the agent config file (FLEETLIGHT_AGENT_CONFIG,
// default ~/.config/fleetlight/agent.json). Default: observe mode.
const incidents = createIncidentService({
  exec: runCommand,
  fetch: (input, init) => fetch(input, init),
  now: () => Date.now(),
  platform: process.platform,
  uid: process.getuid?.() ?? 501,
  home: homedir(),
  loadConfig: () => loadIncidentConfig(),
  listInstances: () => detectModelInstances(),
  listProcs: () => listProcesses(),
  listPorts: () => collectListeningPorts(),
  sleep: ms => new Promise(r => setTimeout(r, ms)),
  exists: p => existsSync(p),
  readdir: dir => readdirSync(dir),
  readTail: (p, n) => readFileTail(p, n),
});
incidents.start();

const app = createApp({ agentToken: AGENT_TOKEN, version: AGENT_VERSION, incidents });

// Get machine specs
async function getMachineSpecs(): Promise<MachineSpecs> {
  const si = await import('systeminformation');
  const [cpuInfo, memInfo, diskInfo, osInfo] = await Promise.all([
    si.cpu(),
    si.mem(),
    si.fsSize(),
    si.osInfo(),
  ]);

  const totalDisk = diskInfo.reduce((acc, d) => acc + d.size, 0);

  // Linux: name the actual NVIDIA GPU(s) ("NVIDIA A40 (45 GB)"). GPU-less
  // Linux hosts used to be labelled "NVIDIA (via nvidia-smi)" — say "none"
  // instead.
  let gpu = `Apple ${cpuInfo.brand}`;
  if (process.platform === 'linux') {
    let spec: string | null = null;
    try {
      spec = formatGpuSpec(execFileSync('sh', ['-c', NVIDIA_SPEC_QUERY], { timeout: 5000 }).toString());
    } catch { /* nvidia-smi absent or failing */ }
    gpu = spec ?? 'none';
  }

  return {
    cpu: `${cpuInfo.manufacturer} ${cpuInfo.brand} (${cpuInfo.cores} cores)`,
    gpu,
    ram: `${Math.round(memInfo.total / (1024 ** 3))} GB`,
    disk: `${Math.round(totalDisk / (1024 ** 3))} GB`,
    os: `${osInfo.distro} ${osInfo.release}`,
  };
}

// Register with dashboard. Retried by the boot-time loop until it settles
// (success, or an explicit 403 block where retrying would just hammer the
// endpoint) — a single fire-and-forget attempt used to orphan the agent
// whenever the dashboard happened to be mid-restart at agent boot.
let registrationSettled = false;
async function buildRegistration(): Promise<{ registration: AgentRegistration; vpnIp: string | undefined }> {
  const specs = await getMachineSpecs();
  const vpnIp = getVpnIp();
  const lanIp = pickLanIp(os.networkInterfaces());
  const registration: AgentRegistration = {
    machineId: MACHINE_ID,
    name: MACHINE_NAME,
    ip: getLocalIp(),
    ...(vpnIp ? { vpnIp } : {}),
    ...(lanIp ? { lanIp } : {}),
    ...(MACHINE_SITE ? { site: MACHINE_SITE } : {}),
    port: AGENT_PORT,
    specs,
    ...(CODE_MTIME !== 'unknown' ? { codeMtime: CODE_MTIME } : {}),
    // Host boot time. Registration re-runs on agent restart, so the value
    // self-corrects even if a prior registration raced an ntp step.
    bootAt: new Date(Date.now() - os.uptime() * 1000).toISOString(),
  };
  return { registration, vpnIp };
}

async function registerWithDashboard(): Promise<void> {
  try {
    const { registration, vpnIp } = await buildRegistration();

    const res = await fetch(`${DASHBOARD_URL}/api/agents/register`, {
      method: 'POST',
      headers: DASHBOARD_HEADERS,
      body: JSON.stringify(registration),
      // Same hung-socket hazard as the probes in backends/instances.ts: a
      // TCP-accepted-but-unresponsive dashboard would pin this fetch forever.
      signal: AbortSignal.timeout(10_000),
    });

    if (res.ok) {
      registrationSettled = true;
      console.log(`Registered with dashboard at ${DASHBOARD_URL}${vpnIp ? ` (vpn ${vpnIp})` : ''}${MACHINE_SITE ? ` (site ${MACHINE_SITE})` : ''}`);
    } else if (res.status === 401) {
      // Wrong or missing AGENT_TOKEN: keep retrying (someone may fix the
      // token), but log it at most once a minute.
      logTokenRejected(`${DASHBOARD_URL}/api/agents/register`, 401);
    } else if (res.status === 403) {
      // Dashboard has us on the block list — log loudly and stop. A retry loop
      // would just hammer the endpoint until someone fixes the block.
      let reason = '';
      try { reason = (await res.json() as { error?: string }).error || ''; } catch { /* */ }
      registrationSettled = true;
      console.error(`[agent] Dashboard rejected registration (403). ${reason} — not retrying.`);
    } else {
      // Retried every 30 s by the boot loop, so this logs at most twice a minute.
      console.warn(res.status === 503
        ? 'Dashboard is busy (503); registration will retry in 30 s.'
        : `Dashboard registration failed: ${res.status}`);
    }
  } catch (err) {
    // Primary unreachable (e.g. the host dropped off the VPN): one try on the LAN
    // fallback.
    const fallback = incidents.config().dashboardFallbackUrl;
    if (fallback && normalizeDashboardUrl(fallback) !== normalizeDashboardUrl(DASHBOARD_URL)) {
      try {
        const { registration } = await buildRegistration();
        const res = await fetch(`${fallback}/api/agents/register`, {
          method: 'POST',
          headers: DASHBOARD_HEADERS,
          body: JSON.stringify(registration),
          signal: AbortSignal.timeout(10_000),
        });
        try { await res.body?.cancel(); } catch { /* */ }
        if (res.ok) {
          registrationSettled = true;
          console.log(`Registered with dashboard via fallback ${fallback}`);
          return;
        }
      } catch { /* fallback unreachable too */ }
    }
    console.warn(`Could not reach dashboard at ${DASHBOARD_URL} — will retry`);
  }
}

// Push metrics loop (5s for metrics, scan piggybacked every 12th cycle = ~60s)
let pushCycle = 0;
let cachedScanResults: Omit<Model, 'id' | 'machineId' | 'backendId'>[] = [];

async function pushMetrics(): Promise<void> {
  // Opt-in via AGENT_DEBUG_PUSH=1 — useful when pushes silently fail because
  // the upstream catch (below) swallows all errors. Without this, finding out
  // *why* the loop is stuck required adding/removing logs and redeploying.
  const dbg = process.env.AGENT_DEBUG_PUSH === '1';
  try {
    if (dbg) console.log('[push] collecting...');
    const [metrics, backends, models, runningInstances] = await Promise.all([
      collectMetrics(),
      detectBackends(),
      getModels(),
      detectModelInstances(),
    ]);
    if (dbg) console.log(`[push] collected — backends=${backends.length} models=${models.length} instances=${runningInstances.length}`);

    // Scan filesystem every ~60s (every 12th push at 5s interval)
    if (pushCycle % 12 === 0) {
      try {
        cachedScanResults = scanLocalModels();
      } catch { /* scan failed — use cached */ }
    }
    pushCycle++;

    // Merge backend models + discovered disk models, but drop ollama-cache entries whose
    // base name is already being served by a live ollama backend — those would just be dupes
    // of the top-section cards. Cache entries stay visible only when ollama isn't running.
    const servedOllamaNames = new Set(
      models
        .filter(m => (m as { backend?: string }).backend === 'ollama')
        .map(m => m.name.replace(/:.*$/, '')), // strip tag suffix, e.g. "llama3:latest" -> "llama3"
    );
    const dedupedScan = cachedScanResults.filter(m => {
      if (m.source !== 'ollama-cache') return true;
      const base = m.displayName || m.name.replace(/^ollama-cache:/, '');
      return !servedOllamaNames.has(base);
    });
    const allModels = [...models, ...dedupedScan];

    // Retry with backoff inside one tick: 250ms → 500ms → 1s. Covers transient
    // blips (dashboard restart, WG re-handshake, brief network hiccup) so a single
    // failed push doesn't widen the gap on the dashboard to 10s. Bounded so we
    // never block the next push tick.
    const incidentState = incidents.state();
    const payload = JSON.stringify({
      machineId: MACHINE_ID,
      metrics,
      backends,
      models: allModels,
      runningInstances,
      // Only after the first scan: absent means "not reported" to the
      // dashboard, an empty list means "all clear".
      ...(incidentState.lastScanAt ? {
        incidents: incidentState.incidents,
        incidentRuns: incidentState.runs.slice(0, 5),
        fixesEnabled: incidentState.fixesEnabled,
      } : {}),
    });
    const outcomes = await pushWithRetry({
      url: `${DASHBOARD_URL}/api/agents/metrics`,
      headers: DASHBOARD_HEADERS,
      body: payload,
      onStatus: notePushStatus,
      onUnauthorized: () => logTokenRejected(`${DASHBOARD_URL}/api/agents/metrics`, 401),
      debug: dbg ? line => console.log(line) : undefined,
    });
    // Every attempt failed without an answer: the primary address is
    // unreachable from here (host off the VPN). Send this sample once via
    // the LAN fallback so the dashboard still sees the host and its incidents.
    const fallback = incidents.config().dashboardFallbackUrl;
    if (fallback && shouldUseFallback(outcomes) && normalizeDashboardUrl(fallback) !== normalizeDashboardUrl(DASHBOARD_URL)) {
      try {
        const res = await fetch(`${fallback}/api/agents/metrics`, {
          method: 'POST',
          headers: DASHBOARD_HEADERS,
          body: payload,
          signal: AbortSignal.timeout(3_000),
        });
        try { await res.body?.cancel(); } catch { /* */ }
        if (dbg) console.log(`[push] fallback ${fallback} status=${res.status}`);
      } catch (err) {
        if (dbg) console.log(`[push] fallback threw: ${(err as Error).message}`);
      }
    }
  } catch (err) {
    if (dbg) console.log(`[push] outer catch: ${(err as Error).message}`);
    // Dashboard unreachable — silent retry next interval
  }
}

function getLocalIp(): string {
  // Explicit override is required on some multi-NIC hosts: a box with both a
  // LAN interface and a WireGuard overlay (wg0) where the dashboard expects
  // the WG address. Without an env var the auto-pick may pick the wrong one.
  if (process.env.AGENT_ADVERTISE_IP) {
    return process.env.AGENT_ADVERTISE_IP;
  }
  const interfaces = os.networkInterfaces();
  // Stable fallback for multi-homed hosts: prefer a VPN interface, then
  // common LAN names, then anything else. Set AGENT_ADVERTISE_IP when this
  // order picks the wrong address.
  const interfacePriority = ['wg0', 'tailscale0', 'en0', 'eth0'];
  const sortedNames = Object.keys(interfaces).sort((a, b) => {
    const ai = interfacePriority.indexOf(a);
    const bi = interfacePriority.indexOf(b);
    if (ai === -1 && bi === -1) return a.localeCompare(b);
    if (ai === -1) return 1;
    if (bi === -1) return -1;
    return ai - bi;
  });
  for (const name of sortedNames) {
    const iface = interfaces[name];
    if (!iface) continue;
    for (const addr of iface) {
      if (addr.family === 'IPv4' && !addr.internal) {
        return addr.address;
      }
    }
  }
  return '127.0.0.1';
}

// Separate VPN address (Tailscale / WireGuard) reported alongside the management
// IP so the dashboard can show "how to reach this from another network" without
// affecting which IP is used for dashboard ↔ agent control-plane traffic.
//
// Resolution order:
//   1. AGENT_VPN_IP env var (explicit override)
//   2. wg0           — WireGuard on Linux
//   3. tailscale0    — Tailscale on Linux
//   4. utun*         — WireGuard / Tailscale on macOS. macOS uses utun for many
//                      unrelated things (FaceTime, Apple silicon misc), so we
//                      only accept utun addresses that fall in a private/VPN
//                      address range (see isVpnRange below).
function getVpnIp(): string | undefined {
  if (process.env.AGENT_VPN_IP) return process.env.AGENT_VPN_IP;
  const interfaces = os.networkInterfaces();

  const firstIpv4 = (name: string): string | undefined => {
    for (const addr of interfaces[name] || []) {
      if (addr.family === 'IPv4' && !addr.internal) return addr.address;
    }
    return undefined;
  };

  const wg = firstIpv4('wg0');
  if (wg) return wg;
  const ts = firstIpv4('tailscale0');
  if (ts) return ts;

  // macOS: macOS's WireGuard kernel client and Tailscale both use utun*. The
  // index is unstable (utun3 today, utun7 tomorrow). We pick the first utun
  // with an IPv4 in:
  //   - 100.64.0.0/10  (Tailscale CGNAT)
  //   - 10.0.0.0/8     (common WireGuard private space)
  //   - 172.16.0.0/12  (common WireGuard private space)
  // We deliberately exclude 192.168.0.0/16 because that's the regular LAN range
  // and a utun in that block is almost always FaceTime / Continuity / similar.
  const isVpnRange = (octets: number[]): boolean => {
    const [a, b] = octets;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    return false;
  };
  for (const name of Object.keys(interfaces)) {
    if (!name.startsWith('utun')) continue;
    for (const addr of interfaces[name] || []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      const octets = addr.address.split('.').map(Number);
      if (isVpnRange(octets)) return addr.address;
    }
  }
  return undefined;
}

// Start server
app.listen(AGENT_PORT, AGENT_BIND_HOST, () => {
  console.log(`Fleetlight agent listening on ${AGENT_BIND_HOST}:${AGENT_PORT}`);
  console.log(`Machine: ${MACHINE_NAME} (${MACHINE_ID})`);

  if (STANDALONE) {
    console.log('Standalone mode: MACHINE_ID not set — skipping dashboard registration and metrics push.');
    console.log('Set MACHINE_ID=<id> to enable dashboard reporting.');
    return;
  }

  console.log(`Dashboard: ${DASHBOARD_URL}`);
  // Retry registration every 30s until it settles — see registerWithDashboard.
  let registerBusy = false;
  const tryRegister = () => {
    if (registrationSettled || registerBusy) return;
    registerBusy = true;
    registerWithDashboard().finally(() => { registerBusy = false; });
  };
  tryRegister();
  const registerTimer = setInterval(() => {
    if (registrationSettled) { clearInterval(registerTimer); return; }
    tryRegister();
  }, 30_000);
  registerTimer.unref();
  // Hard timeout around each push so the loop can't permanently wedge if a
  // probe inside pushMetrics hangs (defense in depth on top of the per-fetch
  // abort timeout — a prior socket leak silenced an agent for >2 days because
  // ten parallel hung probes accumulated faster than they timed out).
  const PUSH_MAX_MS = 15_000;
  // Skip ticks while a push is still in flight — a slow push (5–15s under the
  // hard timeout) would otherwise stack up to 3 concurrent pushes, multiplying
  // probe load exactly when the machine is already struggling. The guard
  // releases on completion OR hard timeout, so a wedged push can't stop the
  // loop forever.
  let pushBusy = false;
  setInterval(() => {
    if (pushBusy) return;
    pushBusy = true;
    Promise.race([
      pushMetrics(),
      new Promise<void>((_, reject) =>
        setTimeout(() => reject(new Error(`pushMetrics exceeded ${PUSH_MAX_MS}ms`)), PUSH_MAX_MS),
      ),
    ]).catch(err => {
      // One-line logged warning so a runaway gets noticed in the agent log.
      // pushMetrics itself swallows errors silently, so this only fires for
      // the hard-timeout path.
      console.warn(`[push] ${(err as Error).message}`);
    }).finally(() => {
      pushBusy = false;
    });
  }, PUSH_INTERVAL);
});
