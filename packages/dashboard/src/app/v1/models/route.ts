import { NextResponse } from 'next/server';
import { listAllServedModels, listModelAliases, findInstanceForModel } from '@/lib/modelRouter';
import { tsToMs } from '@/lib/db';

// No request-dependent input, so Next 14 prerenders this route STATIC at
// build time and serves that frozen snapshot forever — live DB reads never
// happen (models list stuck at whatever the last deploy's build saw).
// force-dynamic makes every request hit SQLite.
export const dynamic = 'force-dynamic';


// OpenAI-shape model catalog. Each model name currently served by any fleet
// host appears once, deduped across machines. `created` is the unix-seconds
// of the earliest first_seen across instances; `owned_by` lists the machines
// that serve it (joined with comma) so operators inspecting the API can see
// where a model lives without opening the dashboard.
//
// `backends` is a non-standard extension — it's harmless for OpenAI clients
// (they ignore unknown fields) and useful for fleetlight tooling that wants
// to know what kind of server backs a given model id.
export async function GET() {
  const models = listAllServedModels();
  // Aliases appear in the catalog like any other model so clients can pick
  // them from a model list. `alias_for` is a non-standard extension (ignored
  // by OpenAI clients) telling fleetlight tooling which concrete model the
  // alias currently points at. Aliases whose target isn't served right now
  // are still listed — the alias is the stable contract, not its target.
  const aliases = listModelAliases();
  return NextResponse.json({
    object: 'list',
    data: [
      ...models.map(m => ({
        id: m.id,
        object: 'model',
        created: m.created,
        owned_by: m.ownedBy,
        backends: m.backends,  // extension (non-standard)
      })),
      ...aliases.map(a => ({
        id: a.alias,
        object: 'model',
        created: Math.floor(tsToMs(a.createdAt) / 1000),
        owned_by: 'alias',
        alias_for: a.targetModel,            // extension (non-standard)
        // Full router match (tag-prefix + HF-basename rules), not a plain
        // name-set lookup — "llama3" targeting "llama3:latest" must read
        // available. Alias counts are small, so the per-alias lookup is cheap.
        available: findInstanceForModel(a.targetModel) !== null, // extension (non-standard)
      })),
    ],
  });
}
