import Link from 'next/link';
import clsx from 'clsx';
import type { MachineStatus } from '@fleetlight/shared';
import { FLEET_STATES, countByState } from '@/lib/fleetView';
import { FLEET_STATE_UI } from '@/lib/fleetStateUi';

// The sidebar's MACHINES block for a large fleet (lib/fleetView.ts
// isCompactFleet): one row per state instead of one per machine, each a link
// to the Machines page filtered to that state. Counts come from fleetState, so
// a "silent" machine (no metrics for 30 s to 2 min) counts as down.

export default function FleetStatusSummary({ machines }: { machines: MachineStatus[] }) {
  const counts = countByState(machines);
  return (
    <ul className="-mx-2" aria-label="Machines by status">
      {FLEET_STATES.map(state => {
        const r = FLEET_STATE_UI[state];
        const n = counts[state];
        return (
          <li key={state}>
            <Link
              href={`/machines?status=${state}`}
              aria-label={`${r.label}: ${n} machine${n === 1 ? '' : 's'}`}
              className="flex items-center gap-2 px-2 py-1 mt-0.5 rounded-btn text-body-sm hover:bg-card-active transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
            >
              {/* Zero is calm: no colour, no pulse. */}
              <span className={clsx('fl-dot', n > 0 ? r.dot : 'fl-dot-ok')} aria-hidden />
              <span className={n > 0 ? 'text-ink font-medium' : 'text-ink-muted'}>{r.label}</span>
              <span className={clsx('ml-auto font-mono tabular-nums', n > 0 ? r.text : 'text-ink-muted')}>{n}</span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
