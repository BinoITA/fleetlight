import { NextResponse } from 'next/server';
import { listAllServedModels } from '@/lib/modelRouter';

// OpenAI's GET /v1/models/{model_id} — returns the single-model variant of
// the catalog entry, or 404 with OpenAI error shape. Many client libraries
// (incl. the official openai-python) call this during init to validate that
// a configured model exists.
//
// Decodes URI-encoded model ids so HF-style names ("meta-llama/Llama-3-8B")
// round-trip correctly when passed as `encodeURIComponent(...)` in the path.
export async function GET(_req: Request, { params }: { params: { id: string } }) {
  const id = decodeURIComponent(params.id);
  const match = listAllServedModels().find(m => m.id === id);
  if (!match) {
    return NextResponse.json(
      { error: { message: `Model "${id}" not found`, type: 'model_not_found', code: 404 } },
      { status: 404 },
    );
  }
  return NextResponse.json({
    id: match.id,
    object: 'model',
    created: match.created,
    owned_by: match.ownedBy,
    backends: match.backends,
  });
}
