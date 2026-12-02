import { describe, it, expect } from 'vitest';
import type { LiteLLMDeployment } from '@fleetlight/shared';
import { ZombieTracker } from '../incidents/zombie';

const dep = (over: Partial<LiteLLMDeployment> = {}): LiteLLMDeployment => ({
  alias: 'mistral-7b', model: 'openai/mistral-7b', health: 'unhealthy', healthError: 'litellm.APIError: 500',
  targetHost: 'host.docker.internal', targetPort: 8091, machineId: 'mac-studio', machineName: 'Mac Studio',
  instanceLive: true, instanceBackend: 'mlx', ...over,
});
const MIN = 60_000;
const always = () => true;

describe('ZombieTracker', () => {
  it('fires after 3 unhealthy probes spanning 150 s while the server is up', () => {
    const t = new ZombieTracker();
    t.observe([dep()], 0);
    t.observe([dep()], MIN);
    expect(t.incidents(MIN, always)).toEqual([]);
    t.observe([dep()], 3 * MIN);
    const [z] = t.incidents(3 * MIN, always);
    expect(z.machineId).toBe('mac-studio');
    expect(z.incident).toMatchObject({ key: 'zombie:8091', playbook: 'zombie', severity: 'critical', ports: [8091] });
    expect(z.incident.title).toBe("mistral-7b on :8091 is running but can't answer");
    expect(z.incident.evidence).toContainEqual({ label: 'LiteLLM health error', value: 'litellm.APIError: 500' });
    expect(z.incident.fixes[0]).toMatchObject({ id: 'restart-server', enabled: true, touchesModels: true });
  });

  it('a healthy probe resets the track', () => {
    const t = new ZombieTracker();
    t.observe([dep()], 0); t.observe([dep()], MIN);
    t.observe([dep({ health: 'healthy' })], 2 * MIN);
    t.observe([dep()], 3 * MIN);
    expect(t.incidents(3 * MIN, always)).toEqual([]);
  });

  it('a dead server (no live instance) or a hop through another gateway is not a zombie', () => {
    const t = new ZombieTracker();
    for (const m of [0, 1, 2, 3]) t.observe([dep({ instanceLive: false }), dep({ targetPort: 9000, viaGatewayId: 2 })], m * MIN);
    expect(t.incidents(3 * MIN, always)).toEqual([]);
  });

  it('probes closer than 30 s count once (manual refresh, two aliases on one server)', () => {
    const t = new ZombieTracker();
    t.observe([dep(), dep({ alias: 'other' })], 0);
    t.observe([dep()], 10_000);
    t.observe([dep()], 200_000);
    expect(t.incidents(200_000, always)).toEqual([]);
  });

  it('observe mode on that agent disables the fix', () => {
    const t = new ZombieTracker();
    for (const m of [0, 1, 3]) t.observe([dep()], m * MIN);
    const [z] = t.incidents(3 * MIN, () => false);
    expect(z.incident.fixes[0].enabled).toBe(false);
    expect(z.incident.fixes[0].disabledReason).toMatch(/observe mode/);
  });

  it('forgets tracks that stopped being reported', () => {
    const t = new ZombieTracker();
    for (const m of [0, 1, 3]) t.observe([dep()], m * MIN);
    t.observe([], 20 * MIN);
    expect(t.incidents(20 * MIN, always)).toEqual([]);
  });

  it('timeouts may just mean busy: warn first, critical after 20 min', () => {
    const t = new ZombieTracker();
    const slow = dep({ healthError: 'litellm.Timeout: Request timed out after 30.0 seconds' });
    for (const m of [0, 1, 3]) t.observe([slow], m * MIN);
    const [early] = t.incidents(3 * MIN, always);
    expect(early.incident.severity).toBe('warn');
    expect(early.incident.summary).toMatch(/busy/);
    for (let m = 4; m <= 21; m++) t.observe([slow], m * MIN);
    expect(t.incidents(21 * MIN, always)[0].incident.severity).toBe('critical');
  });
});

