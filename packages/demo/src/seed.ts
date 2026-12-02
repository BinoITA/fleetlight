// Gateway traffic for the demo: about 200 requests in the first minute, then
// a light trickle, sent to the dashboard's real OpenAI-compatible gateway
// (/v1/chat/completions, /v1/embeddings) with the API key. The gateway routes
// them through the fake agents' /v1/proxy and logs each one, which is what
// the Analytics page reads. Three synthetic workloads send them:
//   invoice-extractor  JSON extraction on gpu-box-1's vLLM models
//   support-bot        chat, mostly streamed, on mac-studio and edge-node
//   embeddings-svc     batches of document chunks to edge-node's Ollama
// A few support-bot requests name a model nobody serves (a misconfigured
// fallback), so the error panels have something to show.

export const SEED_REQUESTS = 200;
export const SEED_WINDOW_MS = 60_000;

export type Workload = 'invoice-extractor' | 'support-bot' | 'embeddings-svc';

export interface SeedRequest {
  /** Offset from the start of the seed. */
  atMs: number;
  workload: Workload;
  kind: 'chat' | 'embeddings';
  body: { model: string; [key: string]: unknown };
}

const INVOICE_MODELS = ['meta-llama/Llama-3.1-8B-Instruct', 'mistralai/Mistral-7B-Instruct-v0.3'];
const SUPPORT_MODELS = ['mlx-community/Qwen2.5-7B-Instruct-4bit', 'llama3.2:3b', 'Phi-3.5-mini-instruct-Q4_K_M'];
const EMBEDDING_MODEL = 'nomic-embed-text:latest';
const MISCONFIGURED_MODEL = 'gpt-4o-mini';

const INVOICES = [
  'INVOICE INV-2026-0412. Date: 2026-11-03. Bill to: Example Corp, 1 Sample Street. 3 x Widget A @ 120.00 = 360.00. Shipping 15.00. Total due: 375.00 EUR.',
  'Rechnung Nr. 88-1179 vom 28.10.2026. Beratung 6 Std. a 95,00 = 570,00. MwSt 19 % 108,30. Gesamtbetrag 678,30 EUR.',
  'Invoice #A-77310, issued 2026-11-10, due 2026-12-10. Hosting (November) 249.00 USD. Support plan 99.00 USD. Amount due 348.00 USD.',
  'FACTURE F2026-3381 du 05/11/2026. Maintenance annuelle 1 200,00 EUR HT. TVA 20 % 240,00. Total TTC 1 440,00 EUR.',
  'Invoice 5531-B. Date 2026-11-12. 12 x Cable kit @ 8.50 = 102.00; 2 x Rack shelf @ 64.00 = 128.00. Total 230.00 GBP.',
];

const QUESTIONS = [
  'How do I reset my password?',
  'My order arrived damaged. What are my options?',
  'Can I change the billing email on my account?',
  'Why was I charged twice this month?',
  'Is there an API rate limit on the free plan?',
  'How do I export my data as CSV?',
  'The mobile app logs me out every day. Is that expected?',
  'Do you offer a discount for non-profits?',
];

const CHUNKS = [
  'Refunds are issued to the original payment method within 5 business days.',
  'To rotate an API key, open Settings, then Keys, and choose Rotate.',
  'Exports include every field except attachments, which download separately.',
  'Accounts on the free plan can make 60 requests per minute.',
  'Two-factor authentication can use an authenticator app or a hardware key.',
  'Invoices are emailed on the first day of each month.',
  'Deleted projects stay recoverable for 30 days.',
  'The status page lists planned maintenance a week ahead.',
];

const pick = <T>(rng: () => number, list: readonly T[]): T => list[Math.floor(rng() * list.length) % list.length];

/** One request from one of the three workloads (or the misconfigured fallback). */
export function makeRequest(rng: () => number, atMs: number, misconfigured = false): SeedRequest {
  if (misconfigured) {
    return {
      atMs, workload: 'support-bot', kind: 'chat',
      body: { model: MISCONFIGURED_MODEL, messages: [{ role: 'user', content: pick(rng, QUESTIONS) }], user: 'support-bot' },
    };
  }
  const r = rng();
  if (r < 0.4) {
    return {
      atMs, workload: 'invoice-extractor', kind: 'chat',
      body: {
        model: rng() < 0.75 ? INVOICE_MODELS[0] : INVOICE_MODELS[1],
        messages: [
          { role: 'system', content: 'Extract invoice_number, date, currency and total as JSON.' },
          { role: 'user', content: pick(rng, INVOICES) },
        ],
        temperature: 0,
        max_tokens: 200,
        user: 'invoice-extractor',
      },
    };
  }
  if (r < 0.77) {
    const stream = rng() < 0.6;
    return {
      atMs, workload: 'support-bot', kind: 'chat',
      body: {
        model: rng() < 0.65 ? SUPPORT_MODELS[0] : pick(rng, SUPPORT_MODELS.slice(1)),
        messages: [
          { role: 'system', content: 'You are a concise support assistant.' },
          { role: 'user', content: pick(rng, QUESTIONS) },
        ],
        max_tokens: 160,
        ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
        user: 'support-bot',
      },
    };
  }
  const n = 1 + Math.floor(rng() * 8);
  return {
    atMs, workload: 'embeddings-svc', kind: 'embeddings',
    body: { model: EMBEDDING_MODEL, input: Array.from({ length: n }, () => pick(rng, CHUNKS)), user: 'embeddings-svc' },
  };
}

/**
 * Whether a request suits a fleet serving `served`: its model is served, or
 * it is one of the deliberate misconfigured requests. `pnpm demo --machines 1`
 * has no Ollama or Mac, so most support-bot and embeddings traffic is dropped
 * rather than shown as errors.
 */
export function keepForFleet(r: SeedRequest, served: ReadonlySet<string>): boolean {
  return r.body.model === MISCONFIGURED_MODEL || served.has(r.body.model);
}

/** SEED_REQUESTS requests spread over SEED_WINDOW_MS (stratified, so no gaps or pile-ups). */
export function planSeedTraffic(rng: () => number, count = SEED_REQUESTS, windowMs = SEED_WINDOW_MS): SeedRequest[] {
  const slot = windowMs / count;
  // Every 40th request is the misconfigured one: 5 of 200, at fixed places.
  return Array.from({ length: count }, (_, i) => makeRequest(rng, Math.floor((i + rng() * 0.999) * slot), i % 40 === 17));
}

export interface SeedStats { sent: number; ok: number; errors: number }

export interface SeedOptions {
  /** The dashboard origin, e.g. http://127.0.0.1:3030. */
  baseUrl: string;
  apiKey: string;
  rng?: () => number;
  log?: (line: string) => void;
  /** Model names the fleet serves; requests for others are left out (see keepForFleet). All kept when absent. */
  servedModels?: readonly string[];
  /** Gap between requests after the first minute: lightMinMs + rng() * lightSpreadMs. */
  lightMinMs?: number;
  lightSpreadMs?: number;
}

export interface SeedRunner {
  /** Resolves when the first-minute requests have all been answered. */
  burst: Promise<SeedStats>;
  stats: SeedStats;
  stop(): void;
}

export function startSeed(opts: SeedOptions): SeedRunner {
  const rng = opts.rng ?? Math.random;
  const log = opts.log ?? (line => console.log(line));
  const base = opts.baseUrl.replace(/\/+$/, '');
  const stats: SeedStats = { sent: 0, ok: 0, errors: 0 };
  const controller = new AbortController();
  const timers = new Set<NodeJS.Timeout>();
  let stopped = false;

  const later = (ms: number, fn: () => void) => {
    const t = setTimeout(() => { timers.delete(t); fn(); }, ms);
    timers.add(t);
  };

  async function send(r: SeedRequest, counters: SeedStats[]): Promise<void> {
    if (stopped) return;
    for (const c of counters) c.sent++;
    try {
      const res = await fetch(`${base}${r.kind === 'embeddings' ? '/v1/embeddings' : '/v1/chat/completions'}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${opts.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(r.body),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]),
      });
      await res.arrayBuffer(); // read it all: the gateway logs the request when the body ends
      for (const c of counters) { if (res.ok) c.ok++; else c.errors++; }
    } catch {
      if (!stopped) for (const c of counters) c.errors++;
    }
  }

  const served = opts.servedModels ? new Set(opts.servedModels) : null;
  const suits = (r: SeedRequest) => !served || keepForFleet(r, served);
  const plan = planSeedTraffic(rng).filter(suits);
  // The first minute on its own counters: light traffic may start before its last answers.
  const burstStats: SeedStats = { sent: 0, ok: 0, errors: 0 };
  const burst = new Promise<SeedStats>(resolve => {
    let pending = plan.length;
    if (pending === 0) resolve({ ...burstStats });
    for (const r of plan) {
      later(r.atMs, () => {
        void send(r, [stats, burstStats]).finally(() => { if (--pending === 0) resolve({ ...burstStats }); });
      });
    }
  });

  const lightMin = opts.lightMinMs ?? 2_500;
  const lightSpread = opts.lightSpreadMs ?? 5_000;
  const trickle = () => {
    if (stopped) return;
    const r = makeRequest(rng, 0);
    if (suits(r)) void send(r, [stats]);
    later(lightMin + rng() * lightSpread, trickle);
  };
  later(SEED_WINDOW_MS, trickle);

  void burst.then(s => {
    if (!stopped) log(`[demo] Seeded ${s.sent} gateway requests (${s.ok} answered, ${s.errors} errors: some ask for a model no machine serves). Light traffic continues.`);
  });

  return {
    burst,
    stats,
    stop() {
      stopped = true;
      for (const t of timers) clearTimeout(t);
      timers.clear();
      controller.abort();
    },
  };
}
