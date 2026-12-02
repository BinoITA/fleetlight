import { execFile } from 'child_process';
import { promisify } from 'util';
import type { DockerContainer, DockerContainerStatus, DockerImage, DockerListResult } from '@fleetlight/shared';

const execFileAsync = promisify(execFile);

// Resolve docker binary. On macOS, Docker Desktop puts it in /usr/local/bin or /opt/homebrew/bin
// which isn't on the default non-interactive SSH PATH.
const DOCKER_CANDIDATES = [
  'docker',
  '/usr/local/bin/docker',
  '/opt/homebrew/bin/docker',
];

// TTL the cache so an uninstall or path change is picked up within 5 minutes,
// instead of being pinned to the answer from the first call after agent boot.
const DOCKER_PATH_TTL_MS = 5 * 60_000;
let cachedDockerPath: { path: string | null; expiresAt: number } | null = null;

async function findDocker(): Promise<string | null> {
  const now = Date.now();
  if (cachedDockerPath && cachedDockerPath.expiresAt > now) return cachedDockerPath.path;

  for (const candidate of DOCKER_CANDIDATES) {
    try {
      await execFileAsync(candidate, ['version', '--format', '{{.Client.Version}}'], {
        timeout: 3000,
      });
      cachedDockerPath = { path: candidate, expiresAt: now + DOCKER_PATH_TTL_MS };
      return candidate;
    } catch { /* try next */ }
  }

  cachedDockerPath = { path: null, expiresAt: now + DOCKER_PATH_TTL_MS };
  return null;
}

async function checkDaemonRunning(dockerPath: string): Promise<boolean> {
  try {
    await execFileAsync(dockerPath, ['info', '--format', '{{.ServerVersion}}'], {
      timeout: 5000,
    });
    return true;
  } catch {
    return false;
  }
}

// Same two-layer guard as services/ports.ts::collectListeningPorts: TTL cache
// + in-flight promise sharing. The dashboard's state-stream fan-out hits
// /api/docker/containers + /api/docker/images every ~5s while the agent's own
// push loop introspects containers via detectModelInstances() — without
// coalescing each caller re-execs `docker info` + `docker ps`/`docker images`.
const LIST_CACHE_TTL_MS = 5_000;

function coalesced<T>(fetcher: () => Promise<T>): () => Promise<T> {
  let cache: { result: T; expiresAt: number } | null = null;
  let inFlight: Promise<T> | null = null;
  return async () => {
    const now = Date.now();
    if (cache && cache.expiresAt > now) return cache.result;
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        const result = await fetcher();
        cache = { result, expiresAt: Date.now() + LIST_CACHE_TTL_MS };
        return result;
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  };
}

export const collectContainers = coalesced(fetchContainers);
export const collectImages = coalesced(fetchImages);

async function fetchContainers(): Promise<DockerListResult<Omit<DockerContainer, 'machineId'>>> {
  const dockerPath = await findDocker();
  if (!dockerPath) {
    return { available: false, items: [] };
  }

  if (!(await checkDaemonRunning(dockerPath))) {
    return { available: false, items: [], error: 'Docker daemon not running' };
  }

  try {
    const { stdout } = await execFileAsync(
      dockerPath,
      ['ps', '-a', '--format', '{{json .}}'],
      { timeout: 10000, maxBuffer: 20 * 1024 * 1024 },
    );

    const containers: Omit<DockerContainer, 'machineId'>[] = [];
    for (const line of stdout.trim().split('\n')) {
      if (!line) continue;
      try {
        const raw = JSON.parse(line) as DockerPsJson;
        containers.push({
          id: raw.ID,
          name: raw.Names,
          image: raw.Image,
          status: parseContainerStatus(raw.State, raw.Status),
          statusText: raw.Status,
          ports: raw.Ports ? raw.Ports.split(', ').filter(Boolean) : [],
          createdAt: raw.CreatedAt,
        });
      } catch { /* skip malformed */ }
    }

    return { available: true, items: containers };
  } catch (err) {
    return { available: true, items: [], error: (err as Error).message };
  }
}

async function fetchImages(): Promise<DockerListResult<Omit<DockerImage, 'machineId'>>> {
  const dockerPath = await findDocker();
  if (!dockerPath) {
    return { available: false, items: [] };
  }

  if (!(await checkDaemonRunning(dockerPath))) {
    return { available: false, items: [], error: 'Docker daemon not running' };
  }

  try {
    const { stdout } = await execFileAsync(
      dockerPath,
      ['images', '--format', '{{json .}}'],
      { timeout: 10000, maxBuffer: 20 * 1024 * 1024 },
    );

    const images: Omit<DockerImage, 'machineId'>[] = [];
    for (const line of stdout.trim().split('\n')) {
      if (!line) continue;
      try {
        const raw = JSON.parse(line) as DockerImageJson;
        images.push({
          id: raw.ID,
          repository: raw.Repository,
          tag: raw.Tag,
          size: parseSize(raw.Size),
          createdAt: raw.CreatedAt,
        });
      } catch { /* skip */ }
    }

    return { available: true, items: images };
  } catch (err) {
    return { available: true, items: [], error: (err as Error).message };
  }
}

export async function getDockerPath(): Promise<string | null> {
  return findDocker();
}

function parseContainerStatus(state: string, statusText: string): DockerContainerStatus {
  const s = (state || '').toLowerCase();
  if (s === 'running') return 'running';
  if (s === 'exited') return 'exited';
  if (s === 'paused') return 'paused';
  if (s === 'restarting') return 'restarting';
  if (s === 'created') return 'created';
  // fallback: parse from statusText
  if (statusText?.startsWith('Up')) return 'running';
  if (statusText?.startsWith('Exited')) return 'exited';
  return 'unknown';
}

function parseSize(s: string): number {
  // e.g. "1.2GB", "256MB", "512kB", "10B"
  const match = s.match(/^([\d.]+)\s*([kKmMgGtT]?)([bB])?$/);
  if (!match) return 0;
  const num = parseFloat(match[1]);
  const unit = match[2].toLowerCase();
  const multipliers: Record<string, number> = {
    '': 1,
    k: 1024,
    m: 1024 ** 2,
    g: 1024 ** 3,
    t: 1024 ** 4,
  };
  return Math.round(num * (multipliers[unit] || 1));
}

interface DockerPsJson {
  ID: string;
  Names: string;
  Image: string;
  State: string;
  Status: string;
  Ports: string;
  CreatedAt: string;
}

interface DockerImageJson {
  ID: string;
  Repository: string;
  Tag: string;
  Size: string;
  CreatedAt: string;
}
