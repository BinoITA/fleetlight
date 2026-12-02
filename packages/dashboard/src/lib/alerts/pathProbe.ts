// When a machine is down, which way is it down? The VPN address and the LAN
// address are probed separately: "VPN ✗, LAN ✓" is a VPN problem on that
// host; "VPN ✗, LAN ✗" is the host itself or its Wi-Fi. Fire-and-forget:
// the result shows up in the next evaluator tick.
export interface PathStatus { vpn: boolean | null; lan: boolean | null; at: number }

const CACHE_MS = 30_000;
const cache = new Map<string, PathStatus>();
const inflight = new Set<string>();

export function describePaths(p: PathStatus | undefined): string | null {
  if (!p) return null;
  const mark = (v: boolean | null) => (v == null ? '?' : v ? '✓' : '✗');
  return `VPN ${mark(p.vpn)}, LAN ${mark(p.lan)}`;
}

export function getPathStatus(machineId: string): PathStatus | undefined {
  return cache.get(machineId);
}

export function probePaths(m: { id: string; vpnIp: string | null; lanIp: string | null; port: number }, fetchFn: typeof fetch = fetch): void {
  const prev = cache.get(m.id);
  if (inflight.has(m.id) || (prev && Date.now() - prev.at < CACHE_MS)) return;
  inflight.add(m.id);
  const hit = async (host: string | null): Promise<boolean | null> => {
    if (!host) return null;
    try {
      const r = await fetchFn(`http://${host}:${m.port}/api/health`, { signal: AbortSignal.timeout(2_000), cache: 'no-store' });
      try { await r.body?.cancel(); } catch { /* */ }
      return true;
    } catch {
      return false;
    }
  };
  Promise.all([hit(m.vpnIp), hit(m.lanIp && m.lanIp !== m.vpnIp ? m.lanIp : null)])
    .then(([vpn, lan]) => { cache.set(m.id, { vpn, lan, at: Date.now() }); })
    .finally(() => { inflight.delete(m.id); });
}
