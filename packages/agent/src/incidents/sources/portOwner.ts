import type { Port } from '@fleetlight/shared';
import { redactSecrets, truncate } from '../../services/procTree.js';
import type { Exec } from '../exec.js';
import { parseLstart } from './session.js';

export interface PortOwner { pid: number | null; command: string; user?: string; startedAt?: string; cwd?: string }
export type ListPorts = () => Promise<Array<Omit<Port, 'machineId'>>>;

export function pickListener(ports: Array<Omit<Port, 'machineId'>>, port: number): { pid?: number; processName?: string } | null {
  const p = ports.find(x => x.protocol === 'tcp' && x.port === port);
  return p ? { pid: p.pid, processName: p.processName } : null;
}

export function parseLsofCwd(text: string): string | undefined {
  const m = text.match(/^n(.+)$/m);
  return m ? m[1] : undefined;
}

export async function describeProcess(pid: number, exec: Exec, platform: NodeJS.Platform): Promise<PortOwner> {
  const ps = (field: string) => exec(['ps', '-ww', '-o', `${field}=`, '-p', String(pid)], { timeoutMs: 3_000 });
  const [cmd, start, user] = await Promise.all([ps('command'), ps('lstart'), ps('user')]);
  let cwd: string | undefined;
  if (platform === 'linux') {
    const r = await exec(['readlink', `/proc/${pid}/cwd`], { timeoutMs: 3_000 });
    cwd = r.code === 0 ? r.stdout.trim() || undefined : undefined;
  } else {
    const r = await exec(['lsof', '-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { timeoutMs: 5_000 });
    cwd = r.code === 0 ? parseLsofCwd(r.stdout) : undefined;
  }
  const started = parseLstart(start.stdout.trim());
  return {
    pid,
    command: truncate(redactSecrets(cmd.stdout.trim()), 200) || 'unknown process',
    ...(user.stdout.trim() ? { user: user.stdout.trim() } : {}),
    ...(started != null ? { startedAt: new Date(started).toISOString() } : {}),
    ...(cwd ? { cwd } : {}),
  };
}

export async function findPortOwner(port: number, listPorts: ListPorts, exec: Exec, platform: NodeJS.Platform): Promise<PortOwner | null> {
  const listener = pickListener(await listPorts(), port);
  if (!listener) return null;
  if (!listener.pid) return { pid: null, command: listener.processName ?? 'unknown process' };
  return describeProcess(listener.pid, exec, platform);
}
