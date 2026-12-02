import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { ArgError, buildProblems, createShutdown, demoAppVersion, fleetSummary, parseArgs, portBusy, type BuildLayout, type ChildLike } from '../launch.js';
import { buildFleet } from '../fleet.js';

// The `pnpm demo` launcher's pieces (src/launch.ts), tested without starting
// a dashboard: argument parsing, the port probe, the stale-build check and
// the shutdown sequence.

const temps: string[] = [];
const tempDir = (prefix: string) => {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
};
afterEach(() => { for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('parseArgs', () => {
  it('defaults to port 3030, four machines, no rebuild', () => {
    expect(parseArgs([])).toEqual({ port: 3030, machines: 4, rebuild: false, help: false });
  });

  it('reads --port <n>, --port=<n> and --rebuild, and skips the "--" pnpm passes through', () => {
    expect(parseArgs(['--port', '3040'])).toEqual({ port: 3040, machines: 4, rebuild: false, help: false });
    expect(parseArgs(['--', '--port=4000', '--rebuild'])).toEqual({ port: 4000, machines: 4, rebuild: true, help: false });
  });

  it('reads --machines <n> and --machines=<n>, from 1 to 40', () => {
    expect(parseArgs(['--machines', '25']).machines).toBe(25);
    expect(parseArgs(['--machines=40', '--port', '3040'])).toEqual({ port: 3040, machines: 40, rebuild: false, help: false });
    expect(parseArgs(['--machines', '1']).machines).toBe(1);
  });

  it('rejects a --machines value outside 1-40 with a clear message', () => {
    const bad = [['--machines'], ['--machines', '0'], ['--machines', '41'], ['--machines', 'many'], ['--machines=2.5'], ['--machines='], ['--machines', '-3']];
    for (const argv of bad) expect(() => parseArgs(argv), argv.join(' ')).toThrow(ArgError);
    expect(() => parseArgs(['--machines', '41'])).toThrow('--machines needs a whole number from 1 to 40, not "41".');
    expect(() => parseArgs(['--machines'])).toThrow('--machines needs a whole number from 1 to 40, not "".');
  });

  it('asks for the usage with -h or --help', () => {
    expect(parseArgs(['--help']).help).toBe(true);
    expect(parseArgs(['-h']).help).toBe(true);
  });

  it('rejects unknown options and bad port values with a usage error', () => {
    const bad = [['--verbose'], ['--port'], ['--port', 'abc'], ['--port', '0'], ['--port', '65536'], ['--port=3.5'], ['--port=']];
    for (const argv of bad) expect(() => parseArgs(argv), argv.join(' ')).toThrow(ArgError);
    expect(() => parseArgs(['--port', 'abc'])).toThrow(/--port needs a port number from 1 to 65535/);
    expect(() => parseArgs(['--verbose'])).toThrow(/Unknown option: --verbose/);
  });

  it('rejects a --port the fake agents use (3101-3104), naming the collision', () => {
    expect(() => parseArgs(['--port', '3102'])).toThrow(/3102 is used by the demo's fake agent for mac-studio/);
    for (const p of ['3101', '3103', '3104']) expect(() => parseArgs(['--port', p]), p).toThrow(ArgError);
    expect(parseArgs(['--port', '3105']).port).toBe(3105);
  });

  it('checks --port against the whole agent range of --machines (3101 to 3100+N), in either order', () => {
    expect(() => parseArgs(['--machines', '40', '--port', '3140'])).toThrow(/--port 3140 is used by the demo's fake agent for \S+ \(with 40 machines the agents take 3101-3140\)/);
    expect(() => parseArgs(['--port', '3140', '--machines', '40'])).toThrow(ArgError);
    expect(() => parseArgs(['--machines', '5', '--port', '3105'])).toThrow(/fake agent for gpu-box-2/);
    for (const p of [3101, 3120, 3139]) expect(() => parseArgs(['--machines', '40', '--port', String(p)]), String(p)).toThrow(ArgError);
    expect(parseArgs(['--machines', '39', '--port', '3140']).port).toBe(3140);
    expect(parseArgs(['--machines', '40', '--port', '3141']).port).toBe(3141);
    expect(parseArgs(['--machines', '40', '--port', '3100']).port).toBe(3100);
    // Fewer machines free the top of the default range.
    expect(parseArgs(['--machines', '2', '--port', '3103']).port).toBe(3103);
  });
});

describe('portBusy', () => {
  it('reports a port with a listener as busy, and the same port free once it closes', async () => {
    const srv = net.createServer();
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
    const { port } = srv.address() as AddressInfo;
    try {
      expect(await portBusy(port, '127.0.0.1')).toBe(true);
    } finally {
      await new Promise<void>(r => srv.close(() => r()));
    }
    expect(await portBusy(port, '127.0.0.1')).toBe(false);
  });
});

describe('buildProblems', () => {
  const SHIM = "import('./server.mjs').catch(err => { console.error(err); process.exit(1); });\n";

  /** A fake repo: dashboard and shared sources, and (with build()) a standalone build of them. */
  function fakeRepo() {
    const root = tempDir('fl-build-');
    const layout: BuildLayout = {
      root,
      dashboard: path.join(root, 'packages/dashboard'),
      shared: path.join(root, 'packages/shared'),
      standalone: path.join(root, 'packages/dashboard/.next/standalone/packages/dashboard'),
    };
    const files: Record<string, string> = {
      'packages/dashboard/server.mjs': 'front server v1',
      'packages/dashboard/bodyCaps.mjs': 'caps v1',
      'packages/dashboard/package.json': '{}',
      'packages/dashboard/src/app/page.tsx': 'page',
      'packages/shared/src/index.ts': 'shared',
    };
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      writeFileSync(path.join(root, rel), text);
    }
    const now = Date.now() / 1000;
    const age = (rel: string, secondsAgo: number) => utimesSync(path.join(root, rel), now - secondsAgo, now - secondsAgo);
    for (const rel of Object.keys(files)) age(rel, 120);
    const build = () => {
      mkdirSync(layout.standalone, { recursive: true });
      writeFileSync(path.join(layout.standalone, 'server.mjs'), 'front server v1');
      writeFileSync(path.join(layout.standalone, 'bodyCaps.mjs'), 'caps v1');
      writeFileSync(path.join(layout.standalone, 'server.js'), SHIM);
      utimesSync(path.join(layout.standalone, 'server.js'), now - 60, now - 60);
    };
    return { root, layout, build, age };
  }

  it('says there is no build when the standalone server is missing', () => {
    const { layout } = fakeRepo();
    expect(buildProblems(layout)).toEqual(['there is no build yet']);
  });

  it('accepts a build newer than every source', () => {
    const { layout, build } = fakeRepo();
    build();
    expect(buildProblems(layout)).toEqual([]);
  });

  it('flags a source file newer than the build (dashboard or shared)', () => {
    const { layout, build, age } = fakeRepo();
    build();
    age('packages/dashboard/src/app/page.tsx', 0);
    expect(buildProblems(layout)).toEqual(['packages/dashboard/src/app/page.tsx is newer than the build']);
    age('packages/dashboard/src/app/page.tsx', 120);
    age('packages/shared/src/index.ts', 0);
    expect(buildProblems(layout)).toEqual(['packages/shared/src/index.ts is newer than the build']);
  });

  it('flags a built server.mjs or bodyCaps.mjs that differs from the source', () => {
    const { layout, build } = fakeRepo();
    build();
    writeFileSync(path.join(layout.standalone, 'bodyCaps.mjs'), 'caps v0');
    expect(buildProblems(layout)).toEqual(['bodyCaps.mjs changed since the build']);
    rmSync(path.join(layout.standalone, 'bodyCaps.mjs'));
    writeFileSync(path.join(layout.standalone, 'server.mjs'), 'front server v0');
    expect(buildProblems(layout)).toEqual(['server.mjs changed since the build', 'bodyCaps.mjs changed since the build']);
  });

  it('flags a missing shim, or Next\'s own server.js in its place', () => {
    const { layout, build } = fakeRepo();
    build();
    rmSync(path.join(layout.standalone, 'server.js'));
    expect(buildProblems(layout)).toEqual(['the built server.js is not the server.mjs shim']);
    writeFileSync(path.join(layout.standalone, 'server.js'), "const next = require('next');\n");
    expect(buildProblems(layout)).toEqual(['the built server.js is not the server.mjs shim']);
  });
});

describe('createShutdown', () => {
  /** A dashboard process stand-in. It exits on SIGTERM unless told to ignore it; SIGKILL always works. */
  class FakeChild extends EventEmitter implements ChildLike {
    exitCode: number | null = null;
    signalCode: NodeJS.Signals | null = null;
    readonly signals: string[] = [];
    constructor(private readonly obeysSigterm = true) { super(); }
    kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
      this.signals.push(signal);
      if (signal === 'SIGKILL' || this.obeysSigterm) {
        setImmediate(() => { this.signalCode = signal; this.emit('exit', null, signal); });
      }
      return true;
    }
  }

  function setup(child: FakeChild | null, opts: { simFails?: boolean } = {}) {
    const tmpDir = tempDir('fl-demo-run-');
    writeFileSync(path.join(tmpDir, 'demo.db'), 'db');
    const seed = { stop: vi.fn() };
    const sim = { stop: vi.fn(async () => { if (opts.simFails) throw new Error('agent close failed'); }) };
    const exit = vi.fn();
    const log = vi.fn();
    const s = createShutdown({ parts: { seed, sim, child }, tmpDir, exit, log, killGraceMs: 30 });
    return { s, tmpDir, seed, sim, exit, log };
  }

  it('runs every step once, even when called twice, and removes the temp dir', async () => {
    const child = new FakeChild();
    const { s, tmpDir, seed, sim, exit } = setup(child);
    expect(s.started).toBe(false);
    await Promise.all([s.shutdown(0), s.shutdown(1, 'a second signal')]);
    await s.shutdown(2);
    expect(s.started).toBe(true);
    expect(seed.stop).toHaveBeenCalledTimes(1);
    expect(sim.stop).toHaveBeenCalledTimes(1);
    expect(child.signals).toEqual(['SIGTERM']);
    expect(existsSync(tmpDir)).toBe(false);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('sends SIGKILL when the dashboard ignores SIGTERM', async () => {
    const child = new FakeChild(false);
    const { s, exit } = setup(child);
    await s.shutdown(0);
    expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('leaves an exited dashboard alone and copes with parts that never started', async () => {
    const child = new FakeChild();
    child.exitCode = 1;
    const tmpDir = tempDir('fl-demo-run-');
    const exit = vi.fn();
    const s = createShutdown({ parts: { seed: null, sim: null, child }, tmpDir, exit, log: () => {} });
    await s.shutdown(1, 'The dashboard exited (1).');
    expect(child.signals).toEqual([]);
    expect(existsSync(tmpDir)).toBe(false);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('still stops the dashboard and removes the temp dir when the simulator fails to stop', async () => {
    const child = new FakeChild();
    const { s, tmpDir, exit } = setup(child, { simFails: true });
    await s.shutdown(0);
    expect(child.signals).toEqual(['SIGTERM']);
    expect(existsSync(tmpDir)).toBe(false);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('reads the parts when it runs, not when it is created (they start later)', async () => {
    const tmpDir = tempDir('fl-demo-run-');
    const parts: { seed: { stop(): void } | null; sim: null; child: FakeChild | null } = { seed: null, sim: null, child: null };
    const s = createShutdown({ parts, tmpDir, exit: () => {}, log: () => {} });
    const seed = { stop: vi.fn() };
    parts.seed = seed;
    parts.child = new FakeChild();
    await s.shutdown(0);
    expect(seed.stop).toHaveBeenCalledTimes(1);
    expect(parts.child.signals).toEqual(['SIGTERM']);
  });
});

describe('fleetSummary', () => {
  it('keeps the four-machine text for the default fleet', () => {
    const text = fleetSummary(buildFleet(4)).join('\n');
    expect(text).toContain('Four simulated machines: gpu-box-1 (2x NVIDIA, vLLM)');
    expect(text).toContain('old-box, whose agent stops after 30 s');
  });

  it('names the machines of a smaller fleet', () => {
    expect(fleetSummary(buildFleet(1))).toEqual(['One simulated machine: gpu-box-1.']);
    expect(fleetSummary(buildFleet(3))).toEqual(['3 simulated machines: gpu-box-1, mac-studio and edge-node.']);
  });

  it('describes a large fleet from its data: the extras, who goes offline, who is in trouble', () => {
    const text = fleetSummary(buildFleet(25)).join('\n');
    expect(text).toContain('25 simulated machines: the default four plus 21 more (gpu-box-N, mac-studio-N, edge-N) at the sites cloud and lab.');
    expect(text).toContain('old-box and edge-1 stop reporting after 30 s');
    expect(text).toMatch(/mac-studio-2's disk is 9\d% full/);
    expect(text).toMatch(/gpu-box-3's VRAM is 9\d% used/);
  });
});

// The demo stamps its build like the installer ("<version>-<sha>"), so the
// sidebar shows the version instead of "dev", the label of an unstamped build.
describe('demoAppVersion', () => {
  it('uses the root package.json version', () => {
    const root = tempDir('fl-demo-version-');
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '0.1.0' }));
    expect(demoAppVersion(root)).toBe('0.1.0-demo');
  });
  it('falls back to 0.0.0 without a readable version', () => {
    expect(demoAppVersion(tempDir('fl-demo-version-'))).toBe('0.0.0-demo');
    const root = tempDir('fl-demo-version-');
    writeFileSync(path.join(root, 'package.json'), '{ not json');
    expect(demoAppVersion(root)).toBe('0.0.0-demo');
  });
  it('replaces characters the installer would not keep', () => {
    const root = tempDir('fl-demo-version-');
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '1.2.3+build 7' }));
    expect(demoAppVersion(root)).toBe('1.2.3_build_7-demo');
  });
});
