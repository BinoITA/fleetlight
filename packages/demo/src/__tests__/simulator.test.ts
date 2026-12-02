import { describe, it, expect } from 'vitest';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { MAX_MACHINES, buildFleet } from '../fleet.js';
import { MachineSim, START_CONCURRENCY, createRng, eachLimited, pushOffsets, startSimulator } from '../simulator.js';

// Review Focus 5: 40 simulated machines must stay well inside the front
// server's in-flight body budget (packages/dashboard/bodyCaps.mjs) and must
// not post all at once. Each push reserves its Content-Length until the
// response closes; past the budget the front server answers 503.

const MB = 1024 * 1024;
const BODY_CAPS = readFileSync(path.resolve(__dirname, '../../../dashboard/bodyCaps.mjs'), 'utf8');
const INFLIGHT_BODY_BUDGET = 64 * MB;
const METRICS_CAP = 8 * MB;

describe('push stagger', () => {
  it('matches the front server limits it is checked against', () => {
    expect(BODY_CAPS).toContain('export const INFLIGHT_BODY_BUDGET = 64 * MB;');
    expect(BODY_CAPS).toContain("{ prefix: '/api/agents/metrics', maxBytes: 8 * MB }");
  });

  it('spreads N machines evenly over one interval, never two at once', () => {
    expect(pushOffsets(4, 5_000)).toEqual([1_250, 2_500, 3_750, 5_000]);
    const offsets = pushOffsets(40, 5_000);
    expect(offsets).toHaveLength(40);
    expect(new Set(offsets).size).toBe(40);
    expect(Math.min(...offsets)).toBeGreaterThan(0);
    expect(Math.max(...offsets)).toBe(5_000);
    const gaps = offsets.slice(1).map((o, i) => o - offsets[i]);
    expect(Math.min(...gaps)).toBe(125);
    expect(pushOffsets(1, 5_000)).toEqual([5_000]);
    expect(pushOffsets(0, 5_000)).toEqual([]);
  });

  it('starts a few at a time and stops starting more after a failure', async () => {
    let running = 0, peak = 0;
    const started: number[] = [];
    const work = (fail: number | null) => async (i: number) => {
      started.push(i);
      running++; peak = Math.max(peak, running);
      await new Promise(r => setTimeout(r, 5));
      running--;
      if (i === fail) throw new Error(`item ${i} failed`);
    };
    const items = Array.from({ length: 40 }, (_, i) => i);
    await eachLimited(items, 4, work(null));
    expect(started).toHaveLength(40);
    expect(peak).toBe(4);
    started.length = 0;
    await expect(eachLimited(items, 4, work(1))).rejects.toThrow('item 1 failed');
    // The four in flight when item 1 failed, give or take the lane that picked one up meanwhile.
    expect(started.length).toBeLessThanOrEqual(5);
  });

  it('keeps even an all-at-once burst of 40 pushes far under the budget and the metrics cap', () => {
    let largest = 0;
    for (const m of buildFleet(MAX_MACHINES)) {
      const sim = new MachineSim(m, { rng: createRng(1) });
      sim.tick({ load: 1 });
      largest = Math.max(largest, Buffer.byteLength(JSON.stringify(sim.pushPayload())));
    }
    expect(largest).toBeLessThan(METRICS_CAP / 100);
    // The worst case the stagger avoids: every machine in flight together.
    expect(largest * MAX_MACHINES).toBeLessThan(INFLIGHT_BODY_BUDGET / 100);
  });

  it('runs 40 machines against a dashboard without bunching their pushes', async () => {
    const intervalMs = 1_000;
    const fleet = buildFleet(MAX_MACHINES).map(m => ({ ...m, agentPort: 0, offlineAfterMs: undefined }));
    let inFlight = 0, inFlightBytes = 0, peak = 0, peakBytes = 0;
    const pushes = new Map<string, number>();
    const registered = new Set<string>();
    const statuses: number[] = [];

    const dashboard = http.createServer((req, res) => {
      const bytes = Number(req.headers['content-length'] ?? 0);
      inFlight++; inFlightBytes += bytes;
      peak = Math.max(peak, inFlight); peakBytes = Math.max(peakBytes, inFlightBytes);
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { machineId: string };
        if (req.url === '/api/agents/register') registered.add(body.machineId);
        else pushes.set(body.machineId, (pushes.get(body.machineId) ?? 0) + 1);
        // Some database work per request, as the real ingest does.
        setTimeout(() => {
          inFlight--; inFlightBytes -= bytes;
          statuses.push(200);
          res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
        }, 15);
      });
    });
    await new Promise<void>(r => dashboard.listen(0, '127.0.0.1', () => r()));
    const { port } = dashboard.address() as AddressInfo;

    const sim = await startSimulator({
      dashboardUrl: `http://127.0.0.1:${port}`,
      fleetSecret: 'a-test-fleet-secret-of-at-least-32-chars',
      machines: fleet,
      pushIntervalMs: intervalMs,
      rng: createRng(4),
      log: () => {},
    });
    try {
      // Startup done: every machine registered and pushed once, a few at a time.
      expect(registered.size).toBe(MAX_MACHINES);
      expect([...pushes.values()].every(n => n === 1)).toBe(true);
      expect(peak).toBeLessThanOrEqual(START_CONCURRENCY);
      peak = 0; peakBytes = 0;
      await new Promise(r => setTimeout(r, 2 * intervalMs + 300));
    } finally {
      await sim.stop();
      await new Promise<void>(r => dashboard.close(() => r()));
    }
    // Two more pushes each, spread out: 40 machines at once would peak at 40.
    expect(Math.min(...[...pushes.values()])).toBeGreaterThanOrEqual(3);
    expect(peak).toBeLessThanOrEqual(8);
    expect(peakBytes).toBeLessThan(INFLIGHT_BODY_BUDGET / 1_000);
    expect(statuses.every(s => s === 200)).toBe(true);
  }, 20_000);
});
