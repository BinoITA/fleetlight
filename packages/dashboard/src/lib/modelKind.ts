import { getDb } from '@/lib/db';
import { resolveModelAlias } from '@/lib/modelRouter';

// Embedding-model detection. Two signals, observed evidence beating heuristics:
//
//  1. Observed: the model has served a successful /v1/embeddings request per
//     gateway_requests.kind (written by the gateway routes since the column
//     landed). A model that has ALSO served successful chat completions is
//     treated as a generalist, not an embedding model — llama-server with
//     --embeddings does both, and hiding it from chat surfaces would be wrong.
//  2. Name: families that are unambiguously embedding models. 'embed' alone
//     covers the common ones (nomic-embed, text-embedding-*, *-Embedding-*);
//     the rest cover other common HF families.
//
// Used by /api/models (chip on the Models page), the benchmark runner (refuses
// chat-benching an embedder), and the MCP recommend_model tool.

const EMBED_NAME_RE = /embed|(^|[^a-z0-9])(bge|gte|e5|minilm|mxbai|arctic|jina)([^a-z0-9]|$)/i;

export function nameLooksLikeEmbedding(name: string): boolean {
  return EMBED_NAME_RE.test(name);
}

interface ObservedKinds {
  embeddings: Set<string>;
  chat: Set<string>;
  at: number;
}

// Module-level cache: the query scans up to 7 days of gateway_requests, and
// /api/models is polled by the Models page. 30s staleness is invisible here.
let observedCache: ObservedKinds | null = null;
const OBSERVED_TTL_MS = 30_000;

function getObservedKinds(): ObservedKinds {
  if (observedCache && Date.now() - observedCache.at < OBSERVED_TTL_MS) return observedCache;
  const embeddings = new Set<string>();
  const chat = new Set<string>();
  try {
    const rows = getDb().prepare(
      "SELECT DISTINCT model, kind FROM gateway_requests WHERE kind IS NOT NULL AND status < 400",
    ).all() as Array<{ model: string; kind: string }>;
    for (const r of rows) {
      // Callers may log alias names; classify the concrete model they resolve to.
      const concrete = resolveModelAlias(r.model);
      if (r.kind === 'embeddings') embeddings.add(concrete);
      else if (r.kind === 'chat') chat.add(concrete);
    }
  } catch {
    // Pre-migration DB or read failure — fall through to name-only detection.
  }
  observedCache = { embeddings, chat, at: Date.now() };
  return observedCache;
}

export type EmbeddingEvidence = 'observed' | 'name' | null;

// null = not an embedding model (or a generalist that also serves chat).
export function embeddingEvidence(modelName: string): EmbeddingEvidence {
  const observed = getObservedKinds();
  if (observed.embeddings.has(modelName) && !observed.chat.has(modelName)) return 'observed';
  if (observed.chat.has(modelName)) return null;
  if (nameLooksLikeEmbedding(modelName)) return 'name';
  return null;
}

export function isEmbeddingModel(modelName: string): boolean {
  return embeddingEvidence(modelName) !== null;
}
