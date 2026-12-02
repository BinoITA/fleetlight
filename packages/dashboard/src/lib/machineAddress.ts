import type { Machine } from '@fleetlight/shared';

// What a machine card shows (and copies) as the machine's address. Agents
// reached through an SSH tunnel or running on the dashboard host advertise
// loopback, which is useless to anyone reading the card — and the copy button
// used to put 127.0.0.1 on the clipboard. Such an agent's LAN address (lanIp,
// reported at registration) is shown instead when it has one.
//
// Display only. Which address the dashboard dials is decided elsewhere
// (lib/agents.ts, lib/endpointHost.ts) and does not change here.

export function isLoopback(address: string): boolean {
  const a = address.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
  return a === 'localhost' || a === '::1' || /^(::ffff:)?127\./.test(a);
}

export interface MachineAddress {
  /** The address to show first and the one the copy button copies. */
  address: string | null;
  /** Where `address` comes from: the agent's IP (or, when that is loopback,
   *  the LAN address it reports), or its VPN IP (promoted when neither is
   *  real). Null when there is none. */
  kind: 'ip' | 'vpn' | null;
  /** A second, VPN address — only when it differs from `address`. */
  vpnIp: string | null;
  /** Plain text in place of an address when there is no real one. */
  note: string | null;
}

export function machineAddress(machine: Pick<Machine, 'ip' | 'vpnIp' | 'lanIp'>): MachineAddress {
  const real = (a?: string) => (a && !isLoopback(a) ? a : null);
  // A real registered ip wins; lanIp only stands in for a loopback one.
  const ip = real(machine.ip) ?? real(machine.lanIp);
  const vpn = real(machine.vpnIp);
  const address = ip ?? vpn;
  if (address) {
    return { address, kind: ip ? 'ip' : 'vpn', vpnIp: vpn && vpn !== address ? vpn : null, note: null };
  }
  return { address: null, kind: null, vpnIp: null, note: 'local' };
}
