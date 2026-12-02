import { createHmac, timingSafeEqual } from 'node:crypto';

// The per-agent token, derived exactly as the dashboard derives it
// (packages/dashboard/src/lib/auth/agentToken.ts, scripts/print-agent-token.mjs):
//   base64url(HMAC-SHA256(FLEET_SECRET, "agent:" + machineId))
// The demo cannot import the dashboard's module (Next path aliases and the
// database come with it), so the one line is repeated here; a test checks it
// against scripts/print-agent-token.mjs.

export const AGENT_TOKEN_HEADER = 'X-Agent-Token';

export function deriveAgentToken(machineId: string, fleetSecret: string): string {
  return createHmac('sha256', fleetSecret).update(`agent:${machineId}`).digest('base64url');
}

/** Constant-time comparison; the token length is public. */
export function sameToken(given: string | undefined, expected: Buffer): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  return a.length === expected.length && timingSafeEqual(a, expected);
}
