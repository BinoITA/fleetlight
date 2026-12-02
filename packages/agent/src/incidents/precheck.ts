import type { IncidentPortBusy } from '@fleetlight/shared';

export function parseVllmRunning(text: string): number | null {
  let total = 0;
  let seen = false;
  for (const line of text.split('\n')) {
    const m = line.match(/^vllm:num_requests_running(?:\{[^}]*\})?\s+([0-9.eE+-]+)/);
    if (m) { total += Number(m[1]); seen = true; }
  }
  return seen ? Math.round(total) : null;
}

// llama.cpp /slots: newer builds say is_processing, older ones state 1.
export function parseLlamaSlots(json: unknown): number | null {
  if (!Array.isArray(json)) return null;
  return json.filter(s => !!s && typeof s === 'object' && ((s as { is_processing?: unknown }).is_processing === true || (s as { state?: unknown }).state === 1)).length;
}

const plural = (n: number) => `${n} request${n === 1 ? '' : 's'} in progress`;

export async function precheckPorts(ports: number[], instances: Array<{ port: number; backend: string }>, fetchFn: typeof fetch): Promise<IncidentPortBusy[]> {
  return Promise.all(ports.map(async (port): Promise<IncidentPortBusy> => {
    const backend = instances.find(i => i.port === port)?.backend;
    const base = `http://127.0.0.1:${port}`;
    try {
      if (backend === 'llamacpp') {
        const r = await fetchFn(`${base}/slots`, { signal: AbortSignal.timeout(3_000) });
        if (!r.ok) { try { await r.body?.cancel(); } catch { /* */ } return { port, backend, busy: null, detail: `llama.cpp /slots → HTTP ${r.status} (slots endpoint off)` }; }
        const n = parseLlamaSlots(await r.json());
        return { port, backend, busy: n, detail: n == null ? 'unreadable /slots answer' : plural(n) };
      }
      if (backend === 'vllm') {
        const r = await fetchFn(`${base}/metrics`, { signal: AbortSignal.timeout(3_000) });
        const n = r.ok ? parseVllmRunning(await r.text()) : null;
        return { port, backend, busy: n, detail: n == null ? `vLLM /metrics unreadable (HTTP ${r.status})` : plural(n) };
      }
    } catch (e) {
      return { port, ...(backend ? { backend } : {}), busy: null, detail: `busy check failed: ${(e as Error).message}` };
    }
    return { port, ...(backend ? { backend } : {}), busy: null, detail: 'unknown: this server does not report requests in progress; check with the team' };
  }));
}
