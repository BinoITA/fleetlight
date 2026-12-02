import { isLoopback } from './machineAddress';

// The host a person should dial to reach a machine's model ports directly:
// curl examples, "Copy endpoint", machine cards. One rule everywhere in the UI
// (MCP clients get the gateway instead: lib/mcpEndpoints.ts):
//   1. the first real address of VPN, agent IP, LAN IP. VPN first: it works
//      from any VPN-attached machine whatever LAN you are on, and an agent on
//      the dashboard host (or behind an SSH tunnel) registers 127.0.0.1;
//   2. else the agent IP as-is.
// The gateway doesn't use this: it proxies through the agent (modelRouter.ts).

export interface EndpointAddresses {
  vpnIp?: string | null;
  ip: string;
  lanIp?: string | null;
}

export function endpointHost({ vpnIp, ip, lanIp }: EndpointAddresses): string {
  return [vpnIp, ip, lanIp].find((a): a is string => !!a && !isLoopback(a)) ?? ip;
}

/** `host:port`, an IPv6 host in brackets so the result can follow `http://`. */
export function endpointUrl(host: string, port: number): string {
  const bare = host.replace(/^\[(.*)\]$/, '$1');
  return `${bare.includes(':') ? `[${bare}]` : bare}:${port}`;
}
