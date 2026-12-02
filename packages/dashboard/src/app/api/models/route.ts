import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { isEmbeddingModel } from '@/lib/modelKind';
import { listModels } from '@/lib/modelList';
import type { ModelWithMachine } from '@fleetlight/shared';

// No request-dependent input, so Next 14 prerenders this route STATIC at
// build time and serves that frozen snapshot forever — live DB reads never
// happen (models list stuck at whatever the last deploy's build saw).
// force-dynamic makes every request hit SQLite.
export const dynamic = 'force-dynamic';


export async function GET() {
  try {
    const db = getDb();

    const result: ModelWithMachine[] = listModels(db).map(m => ({
      ...m,
      embedding: isEmbeddingModel(m.name) || undefined,
    }));

    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json({ error: 'Failed to fetch models' }, { status: 500 });
  }
}
