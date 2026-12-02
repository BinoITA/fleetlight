// Tiny in-process pub/sub for alert state changes. SSE handlers subscribe;
// the evaluator publishes after each tick when the active set has changed.

import type { AlertState } from './types';

type Listener = (active: AlertState[]) => void;

const listeners = new Set<Listener>();

export function subscribe(fn: Listener): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function publish(active: AlertState[]): void {
  for (const fn of listeners) {
    try { fn(active); } catch (err) { console.error('[alerts/broadcaster]', err); }
  }
}
