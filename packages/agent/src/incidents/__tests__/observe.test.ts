import { describe, it, expect } from 'vitest';
import {
  fromPm2, fromLaunchd, fromSystemd, isBindError, parsePortArg, parseBindPort, recentMetalFailures,
} from '../observe.js';

// Representative log lines: a Metal failure and a port already in use.
const METAL = '2026-01-15 09:56:04: Unable to reach MTLCompilerService. The process is unavailable because the compiler is no longer active. Latest invalidation reason: Connection init failed at lookup with error 141 - Reentrancy avoided';
const BIND = "2026-01-26 16:09:33: ERROR:    [Errno 48] error while attempting to bind on address ('0.0.0.0', 8090): [errno 48] address already in use";
const NODE_BIND = 'Error: listen EADDRINUSE: address already in use :::18555';

describe('normalising supervisors', () => {
  it('pm2: errored counts as failed, every app is watched', () => {
    const [a, b] = fromPm2([
      { name: 'x', pmId: 0, pid: 10, status: 'errored', restarts: 12, errLog: '/l/x-err.log', args: ['--port', '8082'] },
      { name: 'y', pmId: 1, pid: 11, status: 'online', restarts: 0, args: [] },
    ]);
    expect(a).toMatchObject({ supervisor: 'pm2', id: 'x', key: 'pm2:x', failed: true, watch: true, logPath: '/l/x-err.log', restarts: 12 });
    expect(b.failed).toBe(false);
  });

  it('launchd: only KeepAlive jobs are watched', () => {
    const [keep, interval] = fromLaunchd([
      { label: 'com.example.llama-server', state: 'running', pid: 1621, runs: 1, lastExitCode: '(never exited)', stderrPath: '/e.log', arguments: [], keepAlive: true },
      { label: 'com.google.keystone.agent', state: 'not running', pid: null, runs: 400, lastExitCode: '0', arguments: [], keepAlive: false },
    ]);
    expect(keep).toMatchObject({ key: 'launchd:com.example.llama-server', watch: true, logPath: '/e.log', lastExit: '(never exited)' });
    expect(interval.watch).toBe(false);
  });

  it('systemd: failed and dead-but-enabled', () => {
    const base = { subState: 'dead', nRestarts: 0, unitFileState: 'enabled', restart: 'always', mainPid: null, result: 'success', execMainStatus: 0, stateChangeAt: null };
    const [dead, failed, off, noRestart] = fromSystemd([
      { ...base, id: 'vllm-mistral.service', activeState: 'inactive' },
      { ...base, id: 'a.service', activeState: 'failed' },
      { ...base, id: 'b.service', activeState: 'inactive', unitFileState: 'disabled' },
      { ...base, id: 'c.service', activeState: 'inactive', restart: 'no' },
    ]);
    expect(dead).toMatchObject({ deadEnabled: true, failed: false, status: 'inactive/dead' });
    expect(failed.failed).toBe(true);
    expect(off.deadEnabled).toBe(false);
    expect(noRestart.deadEnabled).toBe(false);
  });
});

describe('log classification', () => {
  it('recognises bind errors', () => {
    expect(isBindError([BIND])).toBe(true);
    expect(isBindError([NODE_BIND])).toBe(true);
    expect(isBindError(['all good'])).toBe(false);
  });

  it('finds the port in the error, else in the args', () => {
    expect(parseBindPort([BIND], [])).toBe(8090);
    expect(parseBindPort([NODE_BIND], [])).toBe(18555);
    expect(parseBindPort(['OSError: [Errno 48] Address already in use'], ['-m', 'mlx_lm.server', '--port', '8090'])).toBe(8090);
  });

  it('reads --port in its usual spellings', () => {
    expect(parsePortArg(['--port', '8082'])).toBe(8082);
    expect(parsePortArg(['--port=8093'])).toBe(8093);
    expect(parsePortArg(['-c', 'exec llama-server -m x.gguf --port 8081 -np 8'])).toBe(8081);
    expect(parsePortArg(['--model', 'x'])).toBeNull();
  });

  it('keeps only Metal failures from the last 15 minutes', () => {
    const at = (m: number) => new Date(2026, 0, 15, 9, 56, 4).getTime() + m * 60_000;
    expect(recentMetalFailures([METAL, 'unrelated'], at(5))).toEqual([METAL]);
    expect(recentMetalFailures([METAL], at(16))).toEqual([]);
    expect(recentMetalFailures(['MTLCompilerService without a timestamp'], at(1))).toEqual([]);
  });
});
