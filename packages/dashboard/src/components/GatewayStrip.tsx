'use client';

import Link from 'next/link';
import clsx from 'clsx';
import type { LiteLLMGateway, LiteLLMGatewayStatus } from '@fleetlight/shared';
import { usePolling } from '@/lib/hooks';

interface Snapshot { gateways: LiteLLMGateway[]; statuses: Record<number, LiteLLMGatewayStatus> }
const fetchSnapshot = () => fetch('/api/litellm').then(r => (r.ok ? r.json() : { gateways: [], statuses: {} }) as Promise<Snapshot>);

// One segment per registered LiteLLM gateway (one per site, say): reachable,
// ready, and how many of its deployments LiteLLM itself reports healthy. The
// Overview's "is the single URL the clients use actually alive" answer.
// Segments share one row and wrap one per line when it's narrower than their content.
export default function GatewayStrip() {
  const { data } = usePolling(fetchSnapshot, 20_000);
  const gateways = data?.gateways ?? [];
  if (gateways.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-3 mb-5">
      {gateways.map(g => {
        const s = data?.statuses[g.id];
        const unexpected = s ? s.unhealthyCount - s.unhealthyExpectedCount : 0;
        const level: 'ok' | 'warn' | 'err' | 'none' = !s ? 'none' : !s.reachable ? 'err' : (!s.ready || !s.keyOk || unexpected > 0) ? 'warn' : 'ok';
        const text = !s ? 'probing…'
          : !s.reachable ? 'unreachable'
          : !s.ready ? 'not ready'
          : !s.keyOk ? (g.hasKey ? 'key rejected' : 'no key')
          : `${s.healthyCount} healthy${unexpected > 0 ? ` · ${unexpected} down` : ''}${s.unhealthyExpectedCount > 0 ? ` · ${s.unhealthyExpectedCount} on offline host` : ''} · ${s.aliasCount} aliases`;
        return (
          <Link
            key={g.id}
            href="/litellm"
            className={clsx('fl-card flex-1 py-2.5 hover:bg-card-alt transition-colors', level === 'err' && 'fl-accent-left-err', level === 'warn' && 'fl-accent-left-warn', level === 'ok' && 'fl-accent-left-ok')}
            title={`${g.baseUrl}/v1`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="fl-label">LITELLM{g.site.trim() ? <> · <span className="normal-case">{g.site.trim()}</span></> : null}</span>
              <span className={clsx('fl-dot', level === 'err' ? 'fl-dot-err' : level === 'warn' ? 'fl-dot-warn' : level === 'ok' ? 'fl-dot-service' : 'fl-dot-ok')} />
            </div>
            <div className="flex items-baseline justify-between gap-2 mt-1">
              <span className="text-body-sm font-semibold text-ink truncate">{g.name}</span>
              <span className={clsx('text-[11px] font-mono tabular-nums', level === 'err' ? 'text-status-err' : level === 'warn' ? 'text-status-warn' : 'text-ink-label')}>{text}</span>
            </div>
          </Link>
        );
      })}
    </div>
  );
}
