import type Database from 'better-sqlite3';
import type { AgentRegistration } from '@fleetlight/shared';

// The machines upsert behind POST /api/agents/register, apart from the route
// so lib/__tests__/registerMachine.test.ts can run it on an in-memory DB.
//
// vpn_ip: preserve last-known when the new registration omits it. macOS WG
// can drop its handshake without losing connectivity (the LAN IP still
// works), and on the next registration the agent's getVpnIp() returns
// undefined because no utun interface holds the address. Overwriting with
// NULL would erase a valid VPN IP from the UI just because the tunnel is
// temporarily down. To explicitly clear it, set AGENT_VPN_IP='' on the
// agent (the schema rejects empty strings, so this won't ever land as a
// false positive — only `null`/missing triggers the preserve behavior).
//
// site is the opposite: configuration (MACHINE_SITE), not detection, so it is
// written as sent and removing the env clears it.
export function upsertRegisteredMachine(db: Database.Database, reg: AgentRegistration): void {
  const { machineId, name, ip, vpnIp, port, specs, codeMtime, bootAt, lanIp, site } = reg;
  db.prepare(`
    INSERT INTO machines (id, name, ip, vpn_ip, lan_ip, site, port, user, specs, code_mtime, boot_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      ip = excluded.ip,
      vpn_ip = COALESCE(excluded.vpn_ip, machines.vpn_ip),
      lan_ip = COALESCE(excluded.lan_ip, machines.lan_ip),
      site = excluded.site,
      port = excluded.port,
      specs = excluded.specs,
      code_mtime = COALESCE(excluded.code_mtime, machines.code_mtime),
      boot_at = COALESCE(excluded.boot_at, machines.boot_at)
  `).run(machineId, name, ip, vpnIp || null, lanIp || null, site || null, port, reg.user || null, specs ? JSON.stringify(specs) : null, codeMtime || null, bootAt || null);
}
