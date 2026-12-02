import type { LiteLLMDeployment } from '@fleetlight/shared';
import { getDb } from '../db';
import { readFixStates, syncDashboardIncidents } from './store';
import { ZombieTracker } from './zombie';

const tracker = new ZombieTracker();

// Called after every LiteLLM probe pass (lib/litellm/probe.ts). A pass whose
// /health call failed says nothing about the deployments, so it is skipped.
export function onLitellmProbe(deployments: LiteLLMDeployment[], healthChecked: boolean): void {
  if (!healthChecked) return;
  const now = Date.now();
  tracker.observe(deployments, now);
  const db = getDb();
  const fixState = readFixStates(db);
  syncDashboardIncidents(db, tracker.incidents(now, id => (fixState[id] ?? []).includes('zombie')), new Date(now).toISOString());
}
