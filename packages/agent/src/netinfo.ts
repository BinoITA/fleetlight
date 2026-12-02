import type { NetworkInterfaceInfo } from 'os';
import { SiteTagSchema } from '@fleetlight/shared';

// Overlays, containers and Apple's link-local helpers never carry the LAN.
const SKIP_IFACE = /^(lo|wg|utun|tailscale|docker|br-|veth|bridge|awdl|llw|anpi|ap\d|gif|stf|vmnet|vboxnet|zt)/;

const rank = (ip: string): number =>
  ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3;

// The LAN address: the dashboard's second path to this agent when the VPN
// address fails (for example, the host dropped off the VPN).
export function pickLanIp(ifaces: NodeJS.Dict<NetworkInterfaceInfo[]>): string | undefined {
  const candidates: string[] = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (SKIP_IFACE.test(name)) continue;
    for (const a of addrs ?? []) if (a.family === 'IPv4' && !a.internal) candidates.push(a.address);
  }
  return candidates.filter(ip => rank(ip) < 3).sort((a, b) => rank(a) - rank(b))[0];
}

// The machine's site tag (MACHINE_SITE), e.g. "lab" or "cloud": free text the
// dashboard shows as given and groups machines by. Only from the environment,
// never detected. Undefined when unset, blank or not a valid tag.
export function siteFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  const parsed = SiteTagSchema.safeParse(env.MACHINE_SITE ?? '');
  return parsed.success ? parsed.data : undefined;
}
