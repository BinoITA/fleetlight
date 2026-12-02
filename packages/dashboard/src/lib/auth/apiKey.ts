// API key check for /v1/* and /api/mcp. Edge-safe (Web Crypto only).
//
// Constant-time without Node's timingSafeEqual: hash both values with
// SHA-256, then compare the two fixed-length digests with an XOR fold, so the
// time taken does not depend on where the first wrong character is.

const enc = new TextEncoder();

async function sha256(s: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)));
}

export async function checkApiKey(header: string | null | undefined, apiKey: string): Promise<boolean> {
  if (!header || !apiKey) return false;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!m) return false;
  const [a, b] = await Promise.all([sha256(m[1]), sha256(apiKey)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
