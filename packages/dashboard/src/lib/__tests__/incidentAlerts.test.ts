import { describe, it, expect } from 'vitest';
import { canonicalContext, renderActiveMessage, offlineContextUpdate } from '../alerts/evaluator';
import { buildPayload, buildTextPayload } from '../alerts/webhook';
import { describePaths } from '../alerts/pathProbe';
import { incidentUrl, fixStartedText, fixFinishedText } from '../incidents/notify';
import type { AlertState } from '../alerts/types';

describe('incident alerts', () => {
  it('title, url and paths never change the dedupe key', () => {
    const a = canonicalContext({ incidentKey: 'crash-loop:pm2:x', title: 'x keeps restarting (7 restarts in 10 min)', url: 'http://a/incidents' });
    const b = canonicalContext({ incidentKey: 'crash-loop:pm2:x', title: 'x keeps restarting (12 restarts in 10 min)', url: 'http://b/incidents' });
    expect(a).toBe(b);
    expect(canonicalContext({ subStatus: 'down', paths: 'VPN ✗, LAN ✓' })).toBe(canonicalContext({ subStatus: 'down', paths: 'VPN ✗, LAN ✗' }));
  });

  it('renders the incident title and the reachability paths', () => {
    expect(renderActiveMessage('incident', { incidentKey: 'k', title: 'pm2 app support-bot is crash-looping' })).toBe('pm2 app support-bot is crash-looping');
    expect(renderActiveMessage('machine_offline', { subStatus: 'down', paths: 'VPN ✗, LAN ✓' })).toBe('host unreachable (VPN ✗, LAN ✓)');
    expect(renderActiveMessage('machine_offline', { subStatus: 'down' })).toBe('host unreachable');
  });

  it('describes probe results', () => {
    expect(describePaths({ vpn: false, lan: true, at: 0 })).toBe('VPN ✗, LAN ✓');
    expect(describePaths({ vpn: false, lan: null, at: 0 })).toBe('VPN ✗, LAN ?');
    expect(describePaths(undefined)).toBeNull();
  });

  it('adds a Slack link when the alert carries one', () => {
    const alert: AlertState = {
      id: 1, ruleId: 9, ruleKind: 'incident', machineId: 'mac-studio', machineName: 'Mac Studio',
      context: { incidentKey: 'port-taken:pm2:llama-3.1-8b', title: 't', url: 'http://10.0.0.2:3030/incidents#mac-studio%3Aport-taken' },
      firedAt: '2026-01-27T10:00:00.000Z', severity: 'critical', message: 'llama-3.1-8b can\'t start',
    };
    const p = buildPayload('fire', alert);
    expect(p.text).toContain('<http://10.0.0.2:3030/incidents#mac-studio%3Aport-taken|open>');
    expect(p.attachments[0].fields).toContainEqual({ title: 'open', value: '<http://10.0.0.2:3030/incidents#mac-studio%3Aport-taken|Open in dashboard>', short: false });
    expect(p.attachments[0].fields).toContainEqual({ title: 'rule', value: 'incident · port-taken:pm2:llama-3.1-8b', short: true });
  });

  it('plain text payloads for fix notices', () => {
    expect(buildTextPayload('hi')).toEqual({ text: 'hi', content: 'hi', username: 'Fleetlight', attachments: [] });
  });

  it('incident links and fix notice texts', () => {
    expect(incidentUrl('http://10.0.0.2:3030/', 'mac-studio', 'crash-loop:pm2:x')).toBe('http://10.0.0.2:3030/incidents#mac-studio%3Acrash-loop%3Apm2%3Ax');
    expect(fixStartedText('Mac Studio', { runId: 'r', incidentKey: 'crash-loop:pm2:x', fixId: 'stop', requestedBy: '10.0.0.110', status: 'running', startedAt: '', steps: [] }))
      .toBe('🔧 [fleetlight] Mac Studio · fix "stop" started for crash-loop:pm2:x (from 10.0.0.110)');
    expect(fixFinishedText('Mac Studio', { runId: 'r', incidentKey: 'crash-loop:pm2:x', fixId: 'stop', status: 'verify-failed', startedAt: '', steps: [], verify: { ok: false, details: [':8090 chat → HTTP 500'] } }, 'http://x/incidents'))
      .toBe('❌ [fleetlight] Mac Studio · fix "stop" for crash-loop:pm2:x: ran, but the check failed (:8090 chat → HTTP 500) · <http://x/incidents|open>');
  });

  it('a fired machine_offline alert picks up "down" and the reachability paths', () => {
    expect(offlineContextUpdate({ subStatus: 'silent', lagMs: 32_000 }, { subStatus: 'silent', lagMs: 40_000 }))
      .toEqual({ changed: false, newPaths: null });
    expect(offlineContextUpdate({ subStatus: 'silent', lagMs: 32_000 }, { subStatus: 'down', lagMs: 130_000 }))
      .toEqual({ changed: true, newPaths: null });
    expect(offlineContextUpdate({ subStatus: 'down' }, { subStatus: 'down', paths: 'VPN ✗, LAN ✓' }))
      .toEqual({ changed: true, newPaths: 'VPN ✗, LAN ✓' });
    expect(offlineContextUpdate({ subStatus: 'down', paths: 'VPN ✗, LAN ✓' }, { subStatus: 'down', paths: 'VPN ✗, LAN ✓' }))
      .toEqual({ changed: false, newPaths: null });
  });
});

