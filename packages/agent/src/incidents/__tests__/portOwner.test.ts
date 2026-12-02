import { describe, it, expect } from 'vitest';
import { pickListener, parseLsofCwd, findPortOwner } from '../sources/portOwner.js';
import type { Exec } from '../exec.js';

// A stray file server holding a pm2 app's port.
const exec: Exec = async argv => {
  const out = (stdout: string) => ({ code: 0, stdout, stderr: '', timedOut: false, durationMs: 1 });
  if (argv[0] === 'ps' && argv.includes('command=')) return out('/Applications/Xcode.app/Contents/Developer/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python -m http.server 8090 --bind 0.0.0.0\n');
  if (argv[0] === 'ps' && argv.includes('lstart=')) return out('Mon Jan 26 16:14:55 2026\n');
  if (argv[0] === 'ps' && argv.includes('user=')) return out('alice\n');
  if (argv[0] === 'lsof') return out('p32082\nfcwd\nn/Users/alice/scratch-server\n');
  return { code: 1, stdout: '', stderr: '', timedOut: false, durationMs: 1 };
};

describe('port owner', () => {
  it('picks the TCP listener on a port', () => {
    const ports = [
      { port: 8090, protocol: 'udp' as const, address: '*', pid: 1 },
      { port: 8090, protocol: 'tcp' as const, address: '*', pid: 32082, processName: 'Python' },
    ];
    expect(pickListener(ports, 8090)).toEqual({ pid: 32082, processName: 'Python' });
    expect(pickListener(ports, 9999)).toBeNull();
  });

  it('parses lsof -Fn cwd output', () => {
    expect(parseLsofCwd('p32082\nfcwd\nn/Users/alice/scratch-server\n')).toBe('/Users/alice/scratch-server');
  });

  it('describes the holder: command, user, start, folder', async () => {
    const owner = await findPortOwner(8090, async () => [{ port: 8090, protocol: 'tcp', address: '*', pid: 32082, processName: 'Python' }], exec, 'darwin');
    expect(owner).toMatchObject({ pid: 32082, user: 'alice', cwd: '/Users/alice/scratch-server' });
    expect(owner?.command).toContain('-m http.server 8090');
    expect(owner?.startedAt).toBe(new Date(2026, 0, 26, 16, 14, 55).toISOString());
  });

  it('reports a listener whose pid the agent may not see', async () => {
    expect(await findPortOwner(8090, async () => [{ port: 8090, protocol: 'tcp', address: '*' }], exec, 'linux'))
      .toEqual({ pid: null, command: 'unknown process' });
  });

  it('returns null when nothing listens', async () => {
    expect(await findPortOwner(8090, async () => [], exec, 'darwin')).toBeNull();
  });
});
