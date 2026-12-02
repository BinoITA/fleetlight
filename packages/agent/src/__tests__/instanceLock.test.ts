import { describe, expect, it } from 'vitest';
import { looksLikeAgentCommand } from '../instanceLock.js';

const MAC_NODE = '/Users/ada/.nvm/versions/node/v24.14.0/bin/node';
const MAC_BASE = '/Users/ada/Library/Application Support/Fleetlight';

describe('looksLikeAgentCommand', () => {
  it('recognises the agent as install.sh runs it on Linux', () => {
    expect(looksLikeAgentCommand('/usr/bin/node /opt/fleetlight/agent/current/agent.mjs')).toBe(true);
    expect(looksLikeAgentCommand('/usr/bin/node /home/ada/.local/share/fleetlight/agent/current/agent.mjs')).toBe(true);
  });

  it('recognises the agent as install.sh runs it on macOS (capital F, a space in the path)', () => {
    expect(looksLikeAgentCommand(`${MAC_NODE} ${MAC_BASE}/agent/current/agent.mjs`)).toBe(true);
  });

  it('recognises the wrapper before it execs node, and the bundle run from a checkout', () => {
    expect(looksLikeAgentCommand(`/bin/sh ${MAC_BASE}/bin/fleetlight-agent`)).toBe(true);
    expect(looksLikeAgentCommand('/bin/sh /opt/fleetlight/bin/fleetlight-agent')).toBe(true);
    expect(looksLikeAgentCommand('node /repo/packages/agent/dist/agent.mjs')).toBe(true);
  });

  it('recognises the development agent', () => {
    expect(looksLikeAgentCommand('node /repo/node_modules/.bin/tsx watch src/index.ts')).toBe(true);
    expect(looksLikeAgentCommand('node /repo/packages/agent/src/index.ts')).toBe(true);
    expect(looksLikeAgentCommand(
      'node --require /repo/node_modules/.pnpm/tsx@4.21.0/node_modules/tsx/dist/preflight.cjs --import file:///repo/node_modules/.pnpm/tsx@4.21.0/node_modules/tsx/dist/loader.mjs src/index.ts',
    )).toBe(true);
  });

  it('does not claim the dashboard, whose path also says Fleetlight', () => {
    expect(looksLikeAgentCommand(`${MAC_NODE} ${MAC_BASE}/dashboard/current/packages/dashboard/server.mjs`)).toBe(false);
    expect(looksLikeAgentCommand('/usr/bin/node /opt/fleetlight/dashboard/current/packages/dashboard/server.mjs')).toBe(false);
    expect(looksLikeAgentCommand(`/bin/sh ${MAC_BASE}/bin/fleetlight-dashboard`)).toBe(false);
  });

  it('does not claim tools that merely name agent files', () => {
    expect(looksLikeAgentCommand('tail -f /Users/ada/Library/Logs/Fleetlight/agent.log')).toBe(false);
    expect(looksLikeAgentCommand('less /opt/fleetlight/agent/current/agent.mjs')).toBe(false);
    expect(looksLikeAgentCommand(`vim ${MAC_BASE}/agent.env`)).toBe(false);
  });

  it('does not claim unrelated processes', () => {
    expect(looksLikeAgentCommand('/usr/sbin/sshd -D')).toBe(false);
    expect(looksLikeAgentCommand('/Applications/Safari.app/Contents/MacOS/Safari')).toBe(false);
    expect(looksLikeAgentCommand('node /srv/other-app/server.js')).toBe(false);
  });
});
