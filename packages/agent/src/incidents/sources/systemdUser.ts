import type { Exec } from '../exec.js';

export interface SystemdUnit {
  id: string;
  activeState: string;
  subState: string;
  nRestarts: number;
  unitFileState: string;
  restart: string;
  mainPid: number | null;
  result: string;
  execMainStatus: number | null;
  stateChangeAt: number | null;
}

const PROPS = ['Id', 'ActiveState', 'SubState', 'NRestarts', 'UnitFileState', 'Restart', 'MainPID', 'Result', 'ExecMainStatus', 'StateChangeTimestamp'];

function parseTimestamp(v: string | undefined): number | null {
  if (!v) return null;
  const unix = v.match(/^@(\d+)$/);
  if (unix) return Number(unix[1]) * 1000;
  const m = v.match(/(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})/);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : null;
}

// One block of KEY=value lines per unit, blocks separated by a blank line.
export function parseSystemctlShow(text: string): SystemdUnit[] {
  const out: SystemdUnit[] = [];
  for (const block of text.split(/\n\s*\n/)) {
    const kv = new Map<string, string>();
    for (const line of block.split('\n')) {
      const i = line.indexOf('=');
      if (i > 0) kv.set(line.slice(0, i).trim(), line.slice(i + 1).trim());
    }
    const id = kv.get('Id');
    if (!id) continue;
    const num = (k: string): number | null => {
      const v = kv.get(k);
      return v !== undefined && /^-?\d+$/.test(v) ? Number(v) : null;
    };
    const mainPid = num('MainPID');
    out.push({
      id,
      activeState: kv.get('ActiveState') ?? 'unknown',
      subState: kv.get('SubState') ?? 'unknown',
      nRestarts: num('NRestarts') ?? 0,
      unitFileState: kv.get('UnitFileState') ?? '',
      restart: kv.get('Restart') ?? 'no',
      mainPid: mainPid && mainPid > 0 ? mainPid : null,
      result: kv.get('Result') ?? '',
      execMainStatus: num('ExecMainStatus'),
      stateChangeAt: parseTimestamp(kv.get('StateChangeTimestamp')),
    });
  }
  return out;
}

export function listUserUnitFiles(dir: string, readdir: (dir: string) => string[]): string[] {
  try {
    return readdir(dir).filter(f => /^[A-Za-z0-9@._:-]+\.service$/.test(f)).sort();
  } catch {
    return [];
  }
}

// An agent run as a system unit with User=<name> has no session bus in its
// environment, so `systemctl --user` needs these two pointed at /run/user/<uid>.
export function systemdUserEnv(uid: number, env: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  if (!env.XDG_RUNTIME_DIR) out.XDG_RUNTIME_DIR = `/run/user/${uid}`;
  if (!env.DBUS_SESSION_BUS_ADDRESS) out.DBUS_SESSION_BUS_ADDRESS = `unix:path=/run/user/${uid}/bus`;
  return out;
}

export async function readUserUnits(units: string[], uid: number, exec: Exec): Promise<SystemdUnit[]> {
  if (units.length === 0) return [];
  const props = PROPS.flatMap(p => ['-p', p]);
  const env = systemdUserEnv(uid);
  let r = await exec(['systemctl', '--user', 'show', ...units, '--timestamp=unix', ...props], { timeoutMs: 10_000, env });
  if (r.code !== 0) r = await exec(['systemctl', '--user', 'show', ...units, ...props], { timeoutMs: 10_000, env });
  return r.code === 0 ? parseSystemctlShow(r.stdout) : [];
}
