import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The agent is an ES module (tsx in development, an esbuild ESM bundle in
// production): there is no `require` at run time. logs.ts used to call
// require('child_process') to find docker for follow-mode container logs; the
// ReferenceError was swallowed by its try/catch, so the docker lookup always
// failed and `docker logs --follow` never started.

const cp = vi.hoisted(() => ({
  execFileSync: vi.fn(),
  spawn: vi.fn(),
}));

vi.mock('child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, execFileSync: cp.execFileSync, spawn: cp.spawn };
});

const { getContainerLogsStream } = await import('../logs.js');

describe('getContainerLogsStream (follow mode)', () => {
  beforeEach(() => {
    cp.execFileSync.mockReset();
    cp.spawn.mockReset();
    cp.spawn.mockReturnValue({ fake: 'child' });
  });

  it('finds docker through the imported execFileSync and spawns docker logs --follow', () => {
    // `docker` is not on PATH; the Docker Desktop path is.
    cp.execFileSync.mockImplementation((file: string) => {
      if (file !== '/usr/local/bin/docker') throw new Error('ENOENT');
      return Buffer.from('Docker version 27');
    });

    const child = getContainerLogsStream('web-1', 20);

    expect(cp.execFileSync).toHaveBeenCalledWith('docker', ['--version'], expect.objectContaining({ stdio: 'ignore' }));
    expect(cp.spawn).toHaveBeenCalledWith(
      '/usr/local/bin/docker',
      ['logs', '--follow', '--tail', '20', '--timestamps', 'web-1'],
      expect.objectContaining({ stdio: ['ignore', 'pipe', 'pipe'] }),
    );
    expect(child).toEqual({ fake: 'child' });
  });

  it('returns null without spawning when no docker binary answers', () => {
    cp.execFileSync.mockImplementation(() => { throw new Error('ENOENT'); });
    expect(getContainerLogsStream('web-1')).toBeNull();
    expect(cp.execFileSync).toHaveBeenCalledTimes(3);
    expect(cp.spawn).not.toHaveBeenCalled();
  });

  it('rejects an invalid container id before looking for docker', () => {
    expect(getContainerLogsStream('-rf /')).toBeNull();
    expect(cp.execFileSync).not.toHaveBeenCalled();
  });
});

describe('agent sources are plain ESM', () => {
  // The test runner provides a CommonJS `require` shim, so a stray require()
  // passes unit tests and only breaks in the real agent. Scan for it instead.
  const srcDir = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap(name => {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) return name === '__tests__' ? [] : sourceFiles(p);
      return p.endsWith('.ts') ? [p] : [];
    });
  }

  it('no source file calls require()', () => {
    const offenders = sourceFiles(srcDir).filter(file => {
      const code = readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      return /(^|[^.\w$])require\s*\(/.test(code);
    });
    expect(offenders.map(f => f.slice(srcDir.length + 1))).toEqual([]);
  });
});
