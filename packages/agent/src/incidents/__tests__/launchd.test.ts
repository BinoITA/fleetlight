import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { parseLaunchctlPrint, listLaunchAgentLabels, readLaunchdJobs, findPm2LaunchAgentLabel } from '../sources/launchd.js';
import type { Exec } from '../exec.js';

const fx = (n: string) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8');

describe('launchctl print', () => {
  it('parses a running KeepAlive agent (llama-server on edge-node)', () => {
    const j = parseLaunchctlPrint('com.example.llama-server', fx('launchctl-print-llama-server.txt'));
    expect(j).toMatchObject({
      label: 'com.example.llama-server', state: 'running', pid: 1733, runs: 1,
      lastExitCode: '(never exited)', keepAlive: true,
      stderrPath: '/Users/bob/llama.cpp/logs/server-err.log',
      program: '/Users/bob/llama.cpp/run-server.sh',
    });
    expect(j.arguments).toEqual(['/Users/bob/llama.cpp/run-server.sh']);
  });

  it('ignores nested blocks (resource coalition "state = active") and reads the pm2 LaunchAgent', () => {
    const j = parseLaunchctlPrint('com.example.pm2-servers', fx('launchctl-print-pm2-agent.txt'));
    expect(j.state).toBe('not running');
    expect(j.runs).toBe(2);
    expect(j.lastExitCode).toBe('0');
    expect(j.keepAlive).toBe(false);
    expect(j.arguments.join(' ')).toContain('pm2 startOrReload');
  });

  it('marks a job without keepalive as not watched', () => {
    expect(parseLaunchctlPrint('com.ollama.server', fx('launchctl-print-ollama.txt')).keepAlive).toBe(false);
  });

  it('lists labels from plist file names', () => {
    expect(listLaunchAgentLabels('/x', () => ['b.plist', 'a.plist', 'notes.txt'])).toEqual(['a', 'b']);
    expect(listLaunchAgentLabels('/x', () => { throw new Error('ENOENT'); })).toEqual([]);
  });

  it('skips labels that are not loaded', async () => {
    const exec: Exec = async argv => argv[2].endsWith('/loaded')
      ? { code: 0, stdout: fx('launchctl-print-llama-server.txt'), stderr: '', timedOut: false, durationMs: 1 }
      : { code: 113, stdout: '', stderr: 'Could not find service', timedOut: false, durationMs: 1 };
    const jobs = await readLaunchdJobs(502, ['loaded', 'missing'], exec);
    expect(jobs.map(j => j.label)).toEqual(['loaded']);
  });

  it('finds the LaunchAgent that runs pm2', () => {
    const pm2 = parseLaunchctlPrint('com.example.pm2-servers', fx('launchctl-print-pm2-agent.txt'));
    const other = parseLaunchctlPrint('com.example.llama-server', fx('launchctl-print-llama-server.txt'));
    expect(findPm2LaunchAgentLabel([other, pm2])).toBe('com.example.pm2-servers');
    expect(findPm2LaunchAgentLabel([other])).toBeNull();
  });
});
