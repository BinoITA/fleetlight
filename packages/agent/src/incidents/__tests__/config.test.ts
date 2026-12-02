import { describe, it, expect } from 'vitest';
import { parseIncidentConfig, agentConfigPath, DEFAULT_SCAN_INTERVAL_MS } from '../config.js';

describe('parseIncidentConfig', () => {
  it('defaults to observe mode with a 30 s scan', () => {
    const c = parseIncidentConfig(undefined, {});
    expect(c.fixesEnabled).toEqual([]);
    expect(c.scanIntervalMs).toBe(DEFAULT_SCAN_INTERVAL_MS);
    expect(c.ignore).toEqual([]);
    expect(c.dashboardFallbackUrl).toBeUndefined();
  });

  it('reads the file and expands "all"', () => {
    const c = parseIncidentConfig(JSON.stringify({
      incidentFixes: 'all',
      dashboardFallbackUrl: 'http://mac-studio.local:3030/',
      pm2LaunchAgentLabel: 'com.example.pm2-servers',
      incidentIgnore: ['com.google.keystone.agent'],
    }), {});
    expect(c.fixesEnabled).toEqual(['pm2-stale-session', 'zombie', 'crash-loop', 'dead-enabled', 'port-taken']);
    expect(c.dashboardFallbackUrl).toBe('http://mac-studio.local:3030');
    expect(c.pm2LaunchAgentLabel).toBe('com.example.pm2-servers');
    expect(c.ignore).toEqual(['com.google.keystone.agent']);
  });

  it('drops unknown playbooks', () => {
    expect(parseIncidentConfig(JSON.stringify({ incidentFixes: ['crash-loop', 'reboot-everything'] }), {}).fixesEnabled)
      .toEqual(['crash-loop']);
  });

  it('lets env vars win over the file', () => {
    const c = parseIncidentConfig(JSON.stringify({ incidentFixes: 'all', pm2LaunchAgentLabel: 'from.file' }), {
      INCIDENT_FIXES: 'crash-loop,port-taken',
      PM2_LAUNCH_AGENT_LABEL: 'from.env',
    });
    expect(c.fixesEnabled).toEqual(['crash-loop', 'port-taken']);
    expect(c.pm2LaunchAgentLabel).toBe('from.env');
  });

  it('an empty INCIDENT_FIXES env var forces observe mode', () => {
    expect(parseIncidentConfig(JSON.stringify({ incidentFixes: 'all' }), { INCIDENT_FIXES: '' }).fixesEnabled).toEqual([]);
  });

  it('ignores an unparsable or non-object file', () => {
    expect(parseIncidentConfig('{oops', {}).fixesEnabled).toEqual([]);
    expect(parseIncidentConfig('["all"]', {}).fixesEnabled).toEqual([]);
  });

  it('floors the scan interval at 10 s', () => {
    expect(parseIncidentConfig(JSON.stringify({ scanIntervalMs: 500 }), {}).scanIntervalMs).toBe(10_000);
    expect(parseIncidentConfig(undefined, { INCIDENT_SCAN_INTERVAL: 'abc' }).scanIntervalMs).toBe(DEFAULT_SCAN_INTERVAL_MS);
  });
});

describe('agentConfigPath', () => {
  it('defaults to ~/.config/fleetlight/agent.json', () => {
    expect(agentConfigPath({}, '/home/alice')).toBe('/home/alice/.config/fleetlight/agent.json');
  });

  it('honours FLEETLIGHT_AGENT_CONFIG', () => {
    expect(agentConfigPath({ FLEETLIGHT_AGENT_CONFIG: '/etc/fleetlight/agent.json' }, '/home/alice')).toBe('/etc/fleetlight/agent.json');
    expect(agentConfigPath({ FLEETLIGHT_AGENT_CONFIG: '  ' }, '/home/alice')).toBe('/home/alice/.config/fleetlight/agent.json');
  });
});
