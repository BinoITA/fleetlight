import { timingSafeEqual } from 'crypto';
import type { RequestHandler } from 'express';

// The agent's one gate. Every route except GET /api/health needs the
// X-Agent-Token header with this machine's token, the value the dashboard
// derives as base64url(HMAC-SHA256(FLEET_SECRET, "agent:" + machineId)).
// Browsers never call agents (there is no CORS), only the dashboard does.
//
// A custom header, not Authorization: /v1/proxy forwards Authorization to the
// model server, and the agent token must never reach one.

export const AGENT_TOKEN_HEADER = 'X-Agent-Token';
// Same floor as the dashboard's secrets. Derived tokens are 43 characters.
export const MIN_AGENT_TOKEN_LENGTH = 32;

function sameToken(given: string, expected: Buffer): boolean {
  const a = Buffer.from(given);
  // Token length is public, so the length check leaks nothing.
  return a.length === expected.length && timingSafeEqual(a, expected);
}

export function requireToken(expected: string): RequestHandler {
  if (!expected) throw new Error('AGENT_TOKEN is empty: the agent cannot authenticate the dashboard.');
  if (expected.length < MIN_AGENT_TOKEN_LENGTH) {
    throw new Error(`AGENT_TOKEN is shorter than ${MIN_AGENT_TOKEN_LENGTH} characters.`);
  }
  const want = Buffer.from(expected);
  // Named so the wiring test can find the gate in the router stack.
  return function agentTokenGate(req, res, next) {
    // Open, with a trimmed payload: the dashboard's down-path probe and the
    // installer's health check use it.
    if (req.method === 'GET' && req.path === '/api/health') return next();
    const given = req.get(AGENT_TOKEN_HEADER);
    if (given && sameToken(given, want)) return next();
    res.status(401).json({ error: 'Missing or invalid X-Agent-Token. Only the dashboard can call this agent.' });
  };
}

/**
 * Logs "token rejected by dashboard" at most once per interval. The agent
 * pushes every 5 s, so a wrong AGENT_TOKEN would otherwise fill the log.
 */
export function createRejectionLogger(opts: { log?: (line: string) => void; now?: () => number; intervalMs?: number } = {}) {
  const log = opts.log ?? (line => console.error(line));
  const now = opts.now ?? Date.now;
  const intervalMs = opts.intervalMs ?? 60_000;
  let last = -Infinity;
  return (url: string, status: number): void => {
    const t = now();
    if (t - last < intervalMs) return;
    last = t;
    log(`[agent] token rejected by dashboard (${status} from ${url}). Check AGENT_TOKEN: it must be the output of \`node scripts/print-agent-token.mjs <machine-id>\` on the dashboard host, for this MACHINE_ID.`);
  };
}
