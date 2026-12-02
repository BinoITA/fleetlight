import { NextRequest, NextResponse } from 'next/server';
import { getDb, logEvent } from '@/lib/db';
import { listModelAliases, findInstanceForModel } from '@/lib/modelRouter';

// Live SQLite reads; GET has no request input so Next would prerender it
// static and serve a frozen alias list forever (same bug as /v1/models).
export const dynamic = 'force-dynamic';

// Alias names travel in OpenAI `model` fields and URL paths, so keep them to
// characters that survive both without escaping. Dots/dashes cover the
// "default-chat" / "embed.v2" styles; slashes and colons are reserved for
// real model names so an alias is visually distinguishable from one.
const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export async function GET() {
  const aliases = listModelAliases().map(a => ({
    ...a,
    // Live routability of the target — drives the status dot in Settings.
    available: findInstanceForModel(a.targetModel) !== null,
  }));
  return NextResponse.json(aliases);
}

// Create or re-point an alias (upsert on alias name).
export async function POST(req: NextRequest) {
  let body: { alias?: unknown; targetModel?: unknown; note?: unknown };
  try { body = await req.json(); }
  catch { return NextResponse.json({ ok: false, error: 'invalid JSON body' }, { status: 400 }); }

  const alias = typeof body.alias === 'string' ? body.alias.trim() : '';
  const targetModel = typeof body.targetModel === 'string' ? body.targetModel.trim() : '';
  const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim() : null;

  if (!ALIAS_RE.test(alias)) {
    return NextResponse.json(
      { ok: false, error: 'alias must be 1-64 chars of letters, digits, ".", "_" or "-"' },
      { status: 400 },
    );
  }
  if (!targetModel) {
    return NextResponse.json({ ok: false, error: 'targetModel is required' }, { status: 400 });
  }
  if (alias === targetModel) {
    return NextResponse.json({ ok: false, error: 'alias cannot point at itself' }, { status: 400 });
  }

  const db = getDb();
  // One level of indirection only: refuse a target that is itself an alias.
  // Without this, chains (and cycles) form and resolveModelAlias would need
  // loop detection on every gateway call.
  const targetIsAlias = db.prepare('SELECT 1 FROM model_aliases WHERE alias = ?').get(targetModel);
  if (targetIsAlias) {
    return NextResponse.json(
      { ok: false, error: `"${targetModel}" is itself an alias — point at a concrete model name instead` },
      { status: 400 },
    );
  }

  db.prepare(`
    INSERT INTO model_aliases (alias, target_model, note, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(alias) DO UPDATE SET
      target_model = excluded.target_model,
      note = excluded.note,
      updated_at = excluded.updated_at
  `).run(alias, targetModel, note, new Date().toISOString(), new Date().toISOString());

  logEvent({ kind: 'alias.save', target: alias, ok: true, payload: { targetModel, note } });
  return NextResponse.json({ ok: true, alias, targetModel });
}
