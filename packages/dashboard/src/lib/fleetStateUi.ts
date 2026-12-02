import type { FleetState } from './fleetView';

// How each fleet state (lib/fleetView.ts fleetState) looks, wherever the
// large-fleet views show one: the sidebar summary, the Overview tiles and the
// Machines page's tabs and table. Tailwind and globals.css class names only.

export interface FleetStateUi {
  /** "Online", "Lagging", "Down". */
  label: string;
  /** The status dot's colour class. */
  dot: string;
  /** Text in the state's colour. */
  text: string;
  /** A table row's tint. */
  row: string;
  /** A tile's left accent. */
  accent: string;
}

export const FLEET_STATE_UI: Record<FleetState, FleetStateUi> = {
  online: { label: 'Online', dot: 'fl-dot-service', text: 'text-ink', row: '', accent: '' },
  lagging: { label: 'Lagging', dot: 'fl-dot-warn', text: 'text-status-warn', row: 'fl-row-warn', accent: 'fl-accent-left-warn' },
  down: { label: 'Down', dot: 'fl-dot-err', text: 'text-status-err', row: 'fl-row-err', accent: 'fl-accent-left-err' },
};
