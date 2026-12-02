import { describe, it, expect } from 'vitest';
import { buildRecipe, displayCommand, fixesFor, type RecipeContext, type Recipe } from '../recipes.js';

const ctx: RecipeContext = {
  uid: 501,
  pm2Bin: '/Users/alice/node/bin/pm2',
  pm2Env: { PATH: '/Users/alice/node/bin:/usr/bin:/bin' },
  pm2LaunchAgentLabel: 'com.example.pm2-servers',
  consoleSession: true,
  systemdEnv: { XDG_RUNTIME_DIR: '/run/user/1000' },
};
const ok = (r: Recipe | { error: string }): Recipe => {
  if ('error' in r) throw new Error(r.error);
  return r;
};

describe('recipes', () => {
  it('pm2 fleet: kill, then kickstart the pm2 LaunchAgent in the GUI domain', () => {
    const r = ok(buildRecipe({ kind: 'pm2-fleet', apps: ['a', 'b'], ports: [8081, 8082] }, 'restart-pm2-fleet', ctx));
    expect(r.steps.map(s => s.argv)).toEqual([
      ['launchctl', 'print', 'gui/501/com.example.pm2-servers'],
      ['/Users/alice/node/bin/pm2', 'kill'],
      ['launchctl', 'kickstart', '-k', 'gui/501/com.example.pm2-servers'],
    ]);
    expect(r.steps[1].env).toEqual(ctx.pm2Env);
    expect(r.verify).toEqual({ kind: 'pm2-settle', apps: ['a', 'b'], ports: [8081, 8082], timeoutMs: 600_000 });
    expect(r.touchesModels).toBe(true);
  });

  it('pm2 fleet: refuses without a console session or a LaunchAgent', () => {
    expect(buildRecipe({ kind: 'pm2-fleet', apps: [], ports: [] }, 'restart-pm2-fleet', { ...ctx, consoleSession: false }))
      .toEqual({ error: expect.stringMatching(/nobody is logged in/) });
    expect(buildRecipe({ kind: 'pm2-fleet', apps: [], ports: [] }, 'restart-pm2-fleet', { ...ctx, pm2LaunchAgentLabel: null }))
      .toEqual({ error: expect.stringMatching(/LaunchAgent/) });
  });

  it('service stop/restart per supervisor', () => {
    const svc = (supervisor: 'pm2' | 'launchd' | 'systemd', id: string) => ({ kind: 'service' as const, supervisor, id, ports: [8090] });
    expect(ok(buildRecipe(svc('pm2', 'llama-3.1-8b'), 'stop', ctx)).steps[0].argv).toEqual(['/Users/alice/node/bin/pm2', 'stop', 'llama-3.1-8b']);
    expect(ok(buildRecipe(svc('launchd', 'com.example.mlx-llama'), 'stop', ctx)).steps[0].argv).toEqual(['launchctl', 'bootout', 'gui/501/com.example.mlx-llama']);
    expect(ok(buildRecipe(svc('systemd', 'llama-server.service'), 'restart', ctx)).steps[0].argv).toEqual(['systemctl', '--user', 'restart', 'llama-server.service']);
    expect(ok(buildRecipe(svc('launchd', 'com.x'), 'restart-server', ctx)).steps[0].argv).toEqual(['launchctl', 'kickstart', '-k', 'gui/501/com.x']);
    expect(ok(buildRecipe(svc('systemd', 'a.service'), 'stop-disable', ctx)).steps.map(s => s.argv[2])).toEqual(['stop', 'disable']);
  });

  it('restart verifies the ports; stop verifies the loop went quiet', () => {
    const t = { kind: 'service' as const, supervisor: 'pm2' as const, id: 'x', ports: [8090] };
    expect(ok(buildRecipe(t, 'restart', ctx)).verify).toEqual({ kind: 'ports', ports: [8090], timeoutMs: 600_000 });
    expect(ok(buildRecipe(t, 'stop', ctx)).verify).toEqual({ kind: 'service-quiet', supervisor: 'pm2', id: 'x', quietMs: 60_000 });
  });

  it('pm2 has no disable; disable is systemd-only', () => {
    expect('error' in buildRecipe({ kind: 'service', supervisor: 'pm2', id: 'x', ports: [] }, 'stop-disable', ctx)).toBe(true);
    expect('error' in buildRecipe({ kind: 'service', supervisor: 'launchd', id: 'x', ports: [] }, 'disable', ctx)).toBe(true);
    expect(ok(buildRecipe({ kind: 'service', supervisor: 'systemd', id: 'vllm-mistral.service', ports: [] }, 'disable', ctx)).verify).toEqual({ kind: 'none' });
  });

  it('rejects names that are not plain identifiers', () => {
    expect('error' in buildRecipe({ kind: 'service', supervisor: 'pm2', id: 'x; rm -rf ~', ports: [] }, 'stop', ctx)).toBe(true);
  });

  it('displayCommand hides the sudo stdin flags and quotes arguments with spaces', () => {
    const step = { label: 'x', argv: ['sudo', '-S', '-p', '', 'sh', '-c', 'systemctl stop demo; systemctl start demo'], timeoutMs: 1000, password: true };
    expect(displayCommand(step)).toBe("sudo sh -c 'systemctl stop demo; systemctl start demo'");
  });

  it('fixesFor: observe mode disables every fix with the reason', () => {
    const fixes = fixesFor('crash-loop', { kind: 'service', supervisor: 'launchd', id: 'com.x', ports: [] }, ctx, false);
    expect(fixes.map(f => f.id)).toEqual(['stop', 'stop-disable', 'restart']);
    expect(fixes.every(f => !f.enabled && /observe mode/.test(f.disabledReason ?? ''))).toBe(true);
    expect(fixes[0].commands).toEqual(['launchctl bootout gui/501/com.x']);
  });

  it('fixesFor: pm2 crash loops are not offered stop-and-disable', () => {
    const fixes = fixesFor('crash-loop', { kind: 'service', supervisor: 'pm2', id: 'x', ports: [8090] }, ctx, true);
    expect(fixes.map(f => f.id)).toEqual(['stop', 'restart']);
    expect(fixes.every(f => f.enabled)).toBe(true);
    expect(fixes[0].touchesModels).toBe(true);
  });

  it('fixesFor: a recipe that cannot be built shows why', () => {
    const [f] = fixesFor('pm2-stale-session', { kind: 'pm2-fleet', apps: [], ports: [] }, { ...ctx, consoleSession: false }, true);
    expect(f).toMatchObject({ id: 'restart-pm2-fleet', enabled: false });
    expect(f.disabledReason).toMatch(/nobody is logged in/);
  });
});
