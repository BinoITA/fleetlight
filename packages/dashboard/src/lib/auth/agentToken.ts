import { createHmac, timingSafeEqual } from 'crypto';
import { getAuthConfig } from './config';
import { getDb } from '../db';

// Per-agent token, used in both directions in the X-Agent-Token header:
//
//   token(machineId) = base64url(HMAC-SHA256(FLEET_SECRET, "agent:" + machineId))
//
// The dashboard stores no token table: it recomputes the token from the id.
// Binding the token to the id means a compromised box only knows its own
// token, so it cannot register as another machine and redirect that machine's
// traffic (or sudo passwords) to itself.
//
// A custom header, not Authorization: the agent's /v1/proxy forwards
// Authorization to model servers, and this token must never reach one.

export const AGENT_TOKEN_HEADER = 'X-Agent-Token';

export function deriveAgentToken(machineId: string, fleetSecret: string): string {
  return createHmac('sha256', fleetSecret).update(`agent:${machineId}`).digest('base64url');
}

const BAD_TOKEN_ERROR =
  'Missing or invalid agent token. Set AGENT_TOKEN on the agent to the output of `node scripts/print-agent-token.mjs <machine-id>` on the dashboard host.';
// base64url of a 32-byte HMAC: always 43 characters from this alphabet.
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/**
 * Cheap check before reading the body: a missing token, or one that cannot be
 * a derived token, is refused without buffering anything. The full check
 * (requireAgent) needs the machine id from the body.
 */
export function precheckAgentToken(req: Request): Response | null {
  return TOKEN_SHAPE.test(req.headers.get(AGENT_TOKEN_HEADER) ?? '')
    ? null
    : Response.json({ error: BAD_TOKEN_ERROR }, { status: 401 });
}

function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  // Token length is public (43 characters), so the length check leaks nothing.
  return a.length === b.length && timingSafeEqual(a, b);
}

// Revocation: blocking a machine (POST /api/machines/[id]/block) adds it to
// blocked_machines, and from then on its still-valid token is refused.
// Rotating FLEET_SECRET revokes every agent at once.
function isBlocked(machineId: string): boolean {
  return !!getDb().prepare('SELECT 1 FROM blocked_machines WHERE machine_id = ?').get(machineId);
}

/**
 * For the agent ingest routes (register, metrics push). Returns null when the
 * request carries the token for `machineId` and that machine is not blocked;
 * otherwise the 401 or 403 JSON response to return. The token is checked
 * first, so only the machine itself learns that it is blocked.
 */
export function requireAgent(req: Request, machineId: string): Response | null {
  const given = req.headers.get(AGENT_TOKEN_HEADER) ?? '';
  if (!machineId || !given || !sameToken(given, deriveAgentToken(machineId, getAuthConfig().fleetSecret))) {
    return Response.json({ error: BAD_TOKEN_ERROR }, { status: 401 });
  }
  if (isBlocked(machineId)) return Response.json({ error: 'machine is blocked' }, { status: 403 });
  return null;
}
