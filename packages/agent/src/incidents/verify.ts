import type { VerifySpec } from './recipes.js';
import type { SupervisorKind } from './observe.js';
import type { Pm2App } from './sources/pm2.js';

export interface VerifyResult { ok: boolean; details: string[] }

export interface VerifierDeps {
  fetch: typeof fetch;
  // null = no pm2 daemon for our PM2_HOME yet (and nothing was run).
  listPm2: () => Promise<Pm2App[] | null>;
  serviceRestarts: (supervisor: SupervisorKind, id: string) => Promise<number | null>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

const drain = async (r: Response) => { try { await r.body?.cancel(); } catch { /* */ } };
const message = (e: unknown) => (e as Error).name === 'TimeoutError' ? 'timeout' : (e as Error).message;

// "Answers" means generates, not just lists models: a zombie server can
// answer /v1/models and still fail every chat.
export async function checkPort(port: number, fetchFn: typeof fetch): Promise<{ ok: boolean; detail: string }> {
  const base = `http://127.0.0.1:${port}`;
  let model: string | undefined;
  try {
    const r = await fetchFn(`${base}/v1/models`, { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) { await drain(r); return { ok: false, detail: `:${port} /v1/models → HTTP ${r.status}` }; }
    const j = await r.json() as { data?: Array<{ id?: unknown }> };
    model = typeof j.data?.[0]?.id === 'string' ? j.data[0].id as string : undefined;
  } catch (e) {
    return { ok: false, detail: `:${port} /v1/models → ${message(e)}` };
  }
  if (!model) return { ok: false, detail: `:${port} lists no model` };
  const post = (path: string, body: unknown, timeoutMs: number) => fetchFn(`${base}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
  try {
    const chat = await post('/v1/chat/completions', { model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false }, 120_000);
    await drain(chat);
    if (chat.ok) return { ok: true, detail: `:${port} ${model} answered a 1-token chat` };
    if (chat.status >= 400 && chat.status < 500) {
      const emb = await post('/v1/embeddings', { model, input: 'ping' }, 60_000);
      await drain(emb);
      if (emb.ok) return { ok: true, detail: `:${port} ${model} answered an embeddings request` };
      return { ok: false, detail: `:${port} chat HTTP ${chat.status}, embeddings HTTP ${emb.status}` };
    }
    return { ok: false, detail: `:${port} chat → HTTP ${chat.status}` };
  } catch (e) {
    return { ok: false, detail: `:${port} chat → ${message(e)}` };
  }
}

export function createVerifier(deps: VerifierDeps) {
  async function ports(list: number[], deadline: number): Promise<VerifyResult> {
    let last: Array<{ ok: boolean; detail: string }> = [];
    for (;;) {
      last = await Promise.all(list.map(p => checkPort(p, deps.fetch)));
      if (last.every(r => r.ok)) return { ok: true, details: last.map(r => r.detail) };
      if (deps.now() >= deadline) return { ok: false, details: last.filter(r => !r.ok).map(r => r.detail) };
      await deps.sleep(10_000);
    }
  }

  async function pm2Settle(spec: Extract<VerifySpec, { kind: 'pm2-settle' }>): Promise<VerifyResult> {
    const deadline = deps.now() + spec.timeoutMs;
    const STABLE_MS = 60_000;
    let stableSince: number | null = null;
    let snapshot = '';
    let lastSeen = 'pm2 daemon not up yet';
    // Give the LaunchAgent's pm2 time to start its daemon before we look.
    await deps.sleep(5_000);
    while (deps.now() < deadline) {
      const apps = await deps.listPm2();
      if (apps) {
        const wanted = spec.apps.map(name => apps.find(a => a.name === name));
        lastSeen = spec.apps.map((name, i) => `${name}: ${wanted[i] ? `${wanted[i]!.status} (${wanted[i]!.restarts} restarts)` : 'missing'}`).join(', ');
        const allOnline = wanted.every(a => a?.status === 'online');
        const snap = wanted.map(a => a?.restarts ?? -1).join(',');
        if (allOnline && snap === snapshot && stableSince != null) {
          if (deps.now() - stableSince >= STABLE_MS) {
            const settled = `pm2 apps online and stable: ${spec.apps.join(', ')}`;
            if (spec.ports.length === 0) return { ok: true, details: [settled] };
            const r = await ports(spec.ports, Math.max(deadline, deps.now() + 120_000));
            return { ok: r.ok, details: [settled, ...r.details] };
          }
        } else {
          snapshot = snap;
          stableSince = allOnline ? deps.now() : null;
        }
      }
      await deps.sleep(5_000);
    }
    return { ok: false, details: [`pm2 apps did not settle: ${lastSeen}`] };
  }

  async function verify(spec: VerifySpec): Promise<VerifyResult> {
    switch (spec.kind) {
      case 'none':
        return { ok: true, details: ['nothing to verify'] };
      case 'ports':
        return ports(spec.ports, deps.now() + spec.timeoutMs);
      case 'pm2-settle':
        return pm2Settle(spec);
      case 'service-quiet': {
        const before = await deps.serviceRestarts(spec.supervisor, spec.id);
        await deps.sleep(spec.quietMs);
        const after = await deps.serviceRestarts(spec.supervisor, spec.id);
        const ok = before === after;
        return { ok, details: [ok ? `${spec.id}: no restarts in ${Math.round(spec.quietMs / 1000)} s` : `${spec.id} restarted ${(after ?? 0) - (before ?? 0)} more times`] };
      }
    }
  }

  return { verify };
}
