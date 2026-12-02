// Classification + presentation helpers for the Active Services page.
// Pure functions over NetworkService rows — see the UI v2 spec.

import type { NetworkService } from '@fleetlight/shared';

// 'fleet' is this product's own parts: the agent and the dashboard.
export type ServiceCategory = 'ai' | 'app' | 'fleet' | 'other' | 'system';

export const CATEGORY_ORDER: ServiceCategory[] = ['ai', 'app', 'fleet', 'other', 'system'];

const AI_PATTERNS = [
  /vllm/i, /VLLM::/, /llama[-_ ]?(server|swap|cpp)/i, /\bollama\b/i,
  /lm ?studio|lmstudio/i, /mlx[_.]?(lm|vlm)/i, /\bmlx\b/i,
  /text-generation-/i, /\bexo\b/i,
  // LiteLLM gateway stack (docker: litellm / litellm-db / litellm-redis) —
  // the fleet's router belongs with the AI services, not generic apps.
  /litellm/i,
];

const SYSTEM_PREFIXES = ['com.apple.', 'application.', 'com.openssh.', 'com.google.', 'com.microsoft.'];
const SYSTEM_NAMES = new Set([
  'ARDAgent', 'ControlCenter', 'sharingd', 'mediasharingd', 'rapportd',
  'AirPlayXPCHelper', 'mDNSResponder', 'sshd', 'cupsd',
  'gnome-remote-desktop', 'gnome-remote-de', 'systemd-resolve',
]);

const APP_PATTERNS = [
  /open-?webui/i, /langfuse/i, /ragflow/i, /jupyter/i,
  /grafana/i, /prometheus/i, /minio/i, /qdrant/i, /weaviate/i, /chroma/i,
  /postgres/i, /mysql/i, /redis/i, /mongo/i, /nginx/i, /caddy/i, /traefik/i,
  /\bn8n\b/i, /flowise/i,
];

// agentPort: the port this machine's agent registered with (default 3001), so
// an agent moved off the default port still reads as part of the fleet.
export function classifyService(s: NetworkService, agentPort = 3001): ServiceCategory {
  const hay = [s.name, s.unit, s.processName, s.cmdline].filter(Boolean).join(' ');
  if (AI_PATTERNS.some(p => p.test(hay))) return 'ai';
  if (
    s.unit?.startsWith('dev.fleetlight.') ||
    (s.cmdline?.includes('fleetlight/packages/agent') ?? false) ||
    (s.processName === 'node' && s.ports.includes(agentPort))
  ) return 'fleet';
  if (
    /^unknown \(:\d+\)$/.test(s.name) ||
    SYSTEM_PREFIXES.some(pre => s.name.startsWith(pre)) ||
    SYSTEM_NAMES.has(s.name)
  ) return 'system';
  if (s.supervisor === 'docker' || APP_PATTERNS.some(p => p.test(hay))) return 'app';
  return 'other';
}

export function humanizeName(s: NetworkService): string {
  const n = s.name;
  if (n.startsWith('application.')) {
    const segs = n.split('.').filter(seg => seg && !/^\d+$/.test(seg));
    return segs[segs.length - 1] || n;
  }
  const hb = n.match(/^homebrew\.mxcl\.(.+)$/);
  if (hb) return hb[1];
  const ol = n.match(/^dev\.fleetlight\.(.+)$/);
  if (ol) return `fleetlight ${ol[1]}`;
  if (/^(com|io|org)\.[^.]+\.[^.]+/.test(n)) {
    const segs = n.split('.');
    return segs[segs.length - 1];
  }
  return n;
}

const basename = (p: string) => p.split('/').pop() ?? p;

export function extractModelHint(cmdline?: string): string | undefined {
  if (!cmdline) return undefined;
  const served = cmdline.match(/--served-model-name[=\s]+(\S+)/);
  if (served) return served[1];
  const model = cmdline.match(/--model[=\s]+(\S+)/);
  if (model) return basename(model[1]).replace(/\.gguf$/i, '');
  // Bare -m is ambiguous (python -m module) — only trust it when the value
  // looks like a file path.
  const mFlag = cmdline.match(/(?:^|\s)-m\s+(\S+)/);
  if (mFlag && (mFlag[1].includes('/') || /\.gguf$/i.test(mFlag[1]))) {
    return basename(mFlag[1]).replace(/\.gguf$/i, '');
  }
  const gguf = cmdline.match(/(\S+\.gguf)(?:\s|$)/i);
  if (gguf) return basename(gguf[1]).replace(/\.gguf$/i, '');
  return undefined;
}
