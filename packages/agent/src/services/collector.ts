import { execFile } from 'child_process';
import { promisify } from 'util';
import type { Service, ServiceStatus } from '@fleetlight/shared';

const execFileAsync = promisify(execFile);

export async function collectServices(): Promise<Omit<Service, 'machineId'>[]> {
  if (process.platform === 'linux') {
    return collectSystemdServices();
  }
  if (process.platform === 'darwin') {
    return collectLaunchdServices();
  }
  return [];
}

async function collectSystemdServices(): Promise<Omit<Service, 'machineId'>[]> {
  try {
    const { stdout } = await execFileAsync(
      'systemctl',
      ['list-units', '--type=service', '--all', '--output=json', '--no-pager'],
      { timeout: 10000, maxBuffer: 20 * 1024 * 1024 },
    );

    const units = JSON.parse(stdout) as SystemdUnit[];

    return units.map(u => ({
      name: u.unit,
      description: u.description || undefined,
      status: mapSystemdStatus(u.active, u.sub),
      scope: 'system' as const,
    }));
  } catch {
    return [];
  }
}

function mapSystemdStatus(active: string, sub: string): ServiceStatus {
  if (active === 'active') return 'active';
  if (active === 'failed') return 'failed';
  if (active === 'inactive') return 'inactive';
  if (sub === 'loaded') return 'loaded';
  return 'unknown';
}

async function collectLaunchdServices(): Promise<Omit<Service, 'machineId'>[]> {
  try {
    const { stdout } = await execFileAsync('launchctl', ['list'], {
      timeout: 10000,
      maxBuffer: 10 * 1024 * 1024,
    });

    const lines = stdout.trim().split('\n');
    if (lines.length < 2) return [];

    // Header: PID	Status	Label
    const services: Omit<Service, 'machineId'>[] = [];
    for (const line of lines.slice(1)) {
      const parts = line.split('\t');
      const pidStr = parts[0]?.trim();
      const statusCode = parts[1]?.trim();
      const label = parts[2]?.trim();

      if (!label) continue;

      const pid = pidStr && pidStr !== '-' ? parseInt(pidStr, 10) : null;
      let status: ServiceStatus;
      if (pid && !isNaN(pid)) {
        status = 'active';
      } else if (statusCode && statusCode !== '0') {
        status = 'failed';
      } else {
        status = 'loaded';
      }

      services.push({
        name: label,
        status,
        pid: pid && !isNaN(pid) ? pid : null,
        scope: 'user',
      });
    }

    return services;
  } catch {
    return [];
  }
}

interface SystemdUnit {
  unit: string;
  load: string;
  active: string;
  sub: string;
  description: string;
}
