import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { upsertRegisteredMachine } from '@/lib/registerMachine';
import { AgentRegistrationSchema } from '@fleetlight/shared';
import { precheckAgentToken, requireAgent } from '@/lib/auth/agentToken';
import { AGENT_REGISTER_MAX_BYTES, readJsonBody } from '@/lib/readJsonBody';

export async function POST(req: NextRequest) {
  try {
    // Before reading anything: a token of the wrong shape is refused, and the
    // body is capped at 1 MB.
    const malformed = precheckAgentToken(req);
    if (malformed) return malformed;
    const read = await readJsonBody(req, AGENT_REGISTER_MAX_BYTES);
    if (!read.ok) return read.response;
    const body = read.value as { machineId?: unknown } | null;
    // The token is bound to the machine id in the body, so a box can only
    // register (and set the address the dashboard dials) as itself.
    const denied = requireAgent(req, typeof body?.machineId === 'string' ? body.machineId : '');
    if (denied) return denied;
    const parsed = AgentRegistrationSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.message }, { status: 400 });
    }

    const { machineId, name, ip } = parsed.data;
    const db = getDb();

    // Block check — keyed by machineId OR hostname so renaming/cloning a machine
    // can't smuggle the same agent back in under a fresh id. The row in
    // blocked_machines is the authority; absence of the machine row in `machines`
    // is irrelevant here.
    const blocked = db.prepare(
      'SELECT machine_id, hostname, reason FROM blocked_machines WHERE machine_id = ? OR hostname = ?'
    ).get(machineId, name) as { machine_id: string; hostname: string | null; reason: string | null } | undefined;
    if (blocked) {
      console.warn(`[register] rejected blocked agent machineId=${machineId} hostname=${name} from ${ip}`);
      return NextResponse.json(
        { error: 'This machine is blocked from registering with the dashboard.', blockedBy: blocked.hostname ? 'hostname' : 'machineId' },
        { status: 403 },
      );
    }

    // O2: warn if same machineId arrives from a different IP (likely fat-fingered MACHINE_ID).
    const existing = db.prepare('SELECT ip, port FROM machines WHERE id = ?').get(machineId) as
      | { ip: string; port: number }
      | undefined;
    if (existing && existing.ip !== ip) {
      console.warn(`[register] machineId=${machineId} re-registered from ${ip} (was ${existing.ip}). Updating.`);
    }

    upsertRegisteredMachine(db, parsed.data);

    return NextResponse.json({ status: 'registered', machineId });
  } catch (err) {
    return NextResponse.json({ error: 'Registration failed' }, { status: 500 });
  }
}
