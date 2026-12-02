// Reads a JSON body with a size cap, for the routes that read a body before
// the caller is fully authenticated (agent register and metrics, login). Next route
// handlers put no limit on req.json(), so an anonymous client could make the
// dashboard buffer any amount. Two checks: a declared Content-Length over the
// cap is refused without reading, and a body without one (chunked) is counted
// while it streams and dropped as soon as it passes the cap.

const MB = 1024 * 1024;

// One cap per route. Registration and sign-in bodies are tiny. A metrics push
// carries the model and disk-scan lists, which grow with the files on a host,
// so it gets more room; the token's shape is checked before any byte is read.
export const AGENT_REGISTER_MAX_BYTES = 1 * MB;
export const AGENT_METRICS_MAX_BYTES = 8 * MB;
export const LOGIN_MAX_BYTES = 1 * MB;

export type JsonBody = { ok: true; value: unknown } | { ok: false; response: Response };

const tooLarge = (maxBytes: number): JsonBody => ({
  ok: false,
  response: Response.json({ error: `Request body is larger than ${Math.round(maxBytes / MB)} MB.` }, { status: 413 }),
});

/** Parses the body as JSON, refusing more than maxBytes. Junk or an empty body gives value null. */
export async function readJsonBody(req: Request, maxBytes: number): Promise<JsonBody> {
  const declared = req.headers.get('content-length');
  if (declared !== null) {
    if (!/^\d+$/.test(declared)) {
      return { ok: false, response: Response.json({ error: 'Invalid Content-Length header.' }, { status: 400 }) };
    }
    if (Number(declared) > maxBytes) return tooLarge(maxBytes);
  }
  if (!req.body) return { ok: true, value: null };

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => { /* already closed */ });
      return tooLarge(maxBytes);
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) { bytes.set(c, offset); offset += c.byteLength; }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return { ok: true, value: null };
  }
}
