import type { Incident, LiteLLMDeployment } from '@fleetlight/shared';

// A zombie answers /v1/models but can't generate.
// LiteLLM's health check already sends every deployment a real chat about
// every 6 minutes, so the signal is: LiteLLM says unhealthy while the agent
// still sees the server process on that port.
export const ZOMBIE_MIN_MS = 150_000;
export const ZOMBIE_MIN_PROBES = 3;
const DISTINCT_PROBE_MS = 30_000;
const STALE_MS = 10 * 60_000;
// LiteLLM's health chat queues behind real work on a busy serial server and
// times out: a timeout alone is a warning until it has lasted this long.
export const ZOMBIE_TIMEOUT_CRITICAL_MS = 20 * 60_000;
const TIMEOUT_RE = /time[ds]?[ -]?out/i;

interface Track {
  machineId: string; port: number; alias: string; healthError?: string; backend?: string;
  firstMs: number; lastCountedMs: number; lastSeenMs: number; probes: number;
}

export class ZombieTracker {
  private readonly tracks = new Map<string, Track>();

  observe(deployments: LiteLLMDeployment[], nowMs: number): void {
    for (const d of deployments) {
      if (!d.machineId || !d.targetPort || d.viaGatewayId != null) continue;
      const key = `${d.machineId}:${d.targetPort}`;
      if (d.health === 'healthy' || !d.instanceLive) { this.tracks.delete(key); continue; }
      if (d.health !== 'unhealthy') continue;
      const t = this.tracks.get(key);
      if (!t) {
        this.tracks.set(key, {
          machineId: d.machineId, port: d.targetPort, alias: d.alias, healthError: d.healthError, backend: d.instanceBackend,
          firstMs: nowMs, lastCountedMs: nowMs, lastSeenMs: nowMs, probes: 1,
        });
        continue;
      }
      t.lastSeenMs = nowMs;
      if (d.healthError) t.healthError = d.healthError;
      if (nowMs - t.lastCountedMs >= DISTINCT_PROBE_MS) { t.probes++; t.lastCountedMs = nowMs; }
    }
    for (const [k, t] of this.tracks) if (nowMs - t.lastSeenMs > STALE_MS) this.tracks.delete(k);
  }

  incidents(nowMs: number, fixEnabled: (machineId: string) => boolean): Array<{ machineId: string; incident: Incident }> {
    const out: Array<{ machineId: string; incident: Incident }> = [];
    for (const t of this.tracks.values()) {
      if (t.probes < ZOMBIE_MIN_PROBES || nowMs - t.firstMs < ZOMBIE_MIN_MS) continue;
      const enabled = fixEnabled(t.machineId);
      const minutes = Math.max(1, Math.round((nowMs - t.firstMs) / 60_000));
      const maybeBusy = TIMEOUT_RE.test(t.healthError ?? '') && nowMs - t.firstMs < ZOMBIE_TIMEOUT_CRITICAL_MS;
      out.push({
        machineId: t.machineId,
        incident: {
          key: `zombie:${t.port}`,
          playbook: 'zombie',
          severity: maybeBusy ? 'warn' : 'critical',
          title: `${t.alias} on :${t.port} is running but can't answer`,
          summary: maybeBusy
            ? `LiteLLM's health check has been timing out for ${minutes} min while the server process is up. It may simply be busy with a long request; check the requests in progress before restarting. It becomes critical after ${ZOMBIE_TIMEOUT_CRITICAL_MS / 60_000} min.`
            : `LiteLLM's health check has failed for ${minutes} min while the agent still sees the server process on :${t.port}. A server that lists its models but can't generate needs a restart.`,
          since: new Date(t.firstMs).toISOString(),
          evidence: [
            { label: 'LiteLLM alias', value: t.alias },
            { label: 'LiteLLM health error', value: (t.healthError ?? 'unhealthy').slice(0, 500) },
            { label: 'backend', value: t.backend ?? 'unknown' },
            { label: 'failing since', value: new Date(t.firstMs).toISOString() },
          ],
          ports: [t.port],
          fixes: [{
            id: 'restart-server',
            label: 'Restart this server',
            description: 'The agent finds the pm2 app, LaunchAgent or systemd user unit that runs this port, restarts it and checks that it answers. It refuses servers nothing supervises.',
            commands: ['pm2 restart <app> | launchctl kickstart -k gui/<uid>/<label> | systemctl --user restart <unit> (the agent resolves which)'],
            touchesModels: true,
            needsPassword: false,
            enabled,
            ...(enabled ? {} : { disabledReason: 'observe mode: zombie fixes are not enabled on this agent (incidentFixes in the agent config file)' }),
          }],
        },
      });
    }
    return out;
  }
}
