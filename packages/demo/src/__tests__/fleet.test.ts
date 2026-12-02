import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { AgentMetricsPushSchema, AgentRegistrationSchema, MetricsSchema } from '@fleetlight/shared';
import { FLEET, MAX_MACHINES, buildFleet, isSyntheticAddress } from '../fleet.js';
import { MachineSim, createRng } from '../simulator.js';
import { startFakeAgent } from '../fakeAgent.js';
import { deriveAgentToken } from '../agentToken.js';
import { keepForFleet, planSeedTraffic, SEED_REQUESTS, SEED_WINDOW_MS } from '../seed.js';

const T0 = Date.parse('2026-11-18T12:00:00.000Z');
// The wire format: what the dashboard parses is the JSON, not the object.
const wire = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

describe('demo fleet', () => {
  it('fleet payloads validate against shared push schema', () => {
    expect(FLEET.map(m => m.id)).toEqual(['gpu-box-1', 'mac-studio', 'edge-node', 'old-box']);
    let incidents = 0;
    for (const machine of FLEET) {
      const sim = new MachineSim(machine, { rng: createRng(7), now: () => T0 });

      const reg = wire(sim.registration({ host: '127.0.0.1', port: machine.agentPort }));
      const r = AgentRegistrationSchema.safeParse(reg);
      expect(r.success, `${machine.id} registration: ${r.success ? '' : r.error.message}`).toBe(true);
      // .catch() drops a bad lanIp or site silently, and unknown keys are
      // stripped: the parsed value must be the payload, unchanged.
      expect(r.data).toEqual(reg);
      // The dashboard dials 127.0.0.1 (the fake agent) and shows lanIp in its
      // place. Every machine has one, in the documentation range 192.0.2.0/24
      // (RFC 5737): when the dashboard probes it (old-box, once down), the
      // request can never reach a real host on the visitor's network.
      expect(reg.ip).toBe('127.0.0.1');
      expect(reg.lanIp, `${machine.id} lanIp`).toMatch(/^192\.0\.2\.\d{1,3}$/);
      expect(isSyntheticAddress(reg.lanIp!), reg.lanIp).toBe(true);

      for (let i = 0; i < 12; i++) {
        sim.tick();
        const push = wire(sim.pushPayload());
        const p = AgentMetricsPushSchema.safeParse(push);
        expect(p.success, `${machine.id} push ${i}: ${p.success ? '' : p.error.message}`).toBe(true);
        // incidents, incidentRuns and fixesEnabled use .catch(undefined): a
        // malformed incident would vanish instead of failing. Equality catches it.
        expect(p.data).toEqual(push);
        expect(push.machineId).toBe(machine.id);
        expect(push.runningInstances?.length).toBe(machine.instances.length);
      }
      incidents += sim.pushPayload().incidents?.length ?? 0;
    }
    // One open incident across the fleet, reported the way agents report it.
    expect(incidents).toBe(1);
    // old-box alone goes offline: its agent stops at 30 s, and the dashboard
    // flags it once its metrics are 30 s old, so it reads offline at about 60 s.
    expect(FLEET.filter(m => m.offlineAfterMs != null).map(m => [m.id, m.offlineAfterMs])).toEqual([['old-box', 30_000]]);
  });

  it('metrics stay within realistic bounds over 100 ticks', () => {
    // Seeded walks, plus the two extremes of the random source: the clamps,
    // not luck, must keep every value in range.
    const sources: Array<[string, () => () => number]> = [
      ['seed 1', () => createRng(1)],
      ['seed 99', () => createRng(99)],
      ['always 0', () => () => 0],
      ['always ~1', () => () => 0.999999],
    ];
    const fleet = buildFleet(MAX_MACHINES);
    expect(fleet).toHaveLength(40); // never pass on an empty fleet
    for (const machine of fleet) {
      for (const [label, source] of sources) {
        const sim = new MachineSim(machine, { rng: source(), now: () => T0 });
        let prev = sim.tick();
        for (let i = 1; i < 100; i++) {
          // Gateway traffic comes in bursts: full load for 10 ticks, idle for 10.
          const m = sim.tick({ load: i % 20 < 10 ? 1 : 0 });
          const at = `${machine.id} (${label}) tick ${i}`;
          expect(MetricsSchema.safeParse(m).success, at).toBe(true);

          expect(m.cpuPercent, at).toBeGreaterThanOrEqual(0);
          expect(m.cpuPercent, at).toBeLessThanOrEqual(100);
          expect(m.ramTotalGb, at).toBe(machine.profile.ramGb.total);
          expect(m.ramUsedGb, at).toBeGreaterThan(0);
          expect(m.ramUsedGb, at).toBeLessThanOrEqual(m.ramTotalGb);
          expect(m.diskUsedGb!, at).toBeLessThanOrEqual(m.diskTotalGb!);
          expect(m.netInBytes, at).toBeGreaterThanOrEqual(0);
          expect(m.netOutBytes, at).toBeGreaterThanOrEqual(0);
          // 10 Gbit/s is the fastest link in the fleet.
          expect(m.netInBytes, at).toBeLessThanOrEqual(1.25e9);
          expect(m.netOutBytes, at).toBeLessThanOrEqual(1.25e9);
          if (m.cpuTempC !== null) {
            expect(m.cpuTempC, at).toBeGreaterThanOrEqual(25);
            expect(m.cpuTempC, at).toBeLessThanOrEqual(95);
          }

          const gpu = machine.profile.gpu;
          if (gpu) {
            // NVIDIA: utilisation, VRAM and temperature, like nvidia-smi reports them.
            expect(m.gpuPercent, at).not.toBeNull();
            expect(m.gpuPercent!, at).toBeGreaterThanOrEqual(0);
            expect(m.gpuPercent!, at).toBeLessThanOrEqual(100);
            expect(m.gpuMemTotalGb, at).toBe(gpu.memTotalGb);
            expect(m.gpuMemUsedGb!, at).toBeGreaterThan(0);
            expect(m.gpuMemUsedGb!, at).toBeLessThanOrEqual(gpu.memTotalGb);
            expect(m.gpuTempC!, at).toBeGreaterThanOrEqual(25);
            expect(m.gpuTempC!, at).toBeLessThanOrEqual(90);
            expect(Math.abs(m.gpuPercent! - prev.gpuPercent!), at).toBeLessThanOrEqual(25);
          } else {
            // Apple Silicon (unified memory) and CPU-only boxes report no GPU
            // figures, as the real agent does.
            expect(m.gpuPercent, at).toBeNull();
            expect(m.gpuMemUsedGb, at).toBeNull();
            expect(m.gpuMemTotalGb, at).toBeNull();
            expect(m.gpuTempC, at).toBeNull();
          }

          // Smooth: no jumps a real host would not make in 5 s.
          expect(Math.abs(m.cpuPercent - prev.cpuPercent), at).toBeLessThanOrEqual(25);
          expect(Math.abs(m.ramUsedGb - prev.ramUsedGb), at).toBeLessThanOrEqual(m.ramTotalGb * 0.05);
          prev = m;
        }
      }
    }
  });

  it('fake agent rejects requests without X-Agent-Token', async () => {
    const machine = FLEET[0];
    const token = deriveAgentToken(machine.id, 'a-test-fleet-secret-of-at-least-32-chars');
    const sim = new MachineSim(machine, { rng: createRng(3) });
    sim.tick();
    const agent = await startFakeAgent({ sim, token, host: '127.0.0.1', port: 0, latencyScale: 0 });
    const base = `http://127.0.0.1:${agent.port}`;
    try {
      // The one open route, as on the real agent.
      const health = await fetch(`${base}/api/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toMatchObject({ status: 'ok' });

      const port = machine.instances[0].port;
      const paths = [
        '/api/services', '/api/ports', '/api/network-services', '/api/docker/containers',
        '/api/docker/images', '/api/processes', '/api/incidents', `/v1/proxy/${port}/models`,
      ];
      for (const p of paths) {
        const none = await fetch(`${base}${p}`);
        expect(none.status, `${p} without a token`).toBe(401);
        expect((await none.json()).error, p).toMatch(/X-Agent-Token/);

        const wrong = await fetch(`${base}${p}`, { headers: { 'X-Agent-Token': deriveAgentToken('mac-studio', 'a-test-fleet-secret-of-at-least-32-chars') } });
        expect(wrong.status, `${p} with another machine's token`).toBe(401);
        await wrong.body?.cancel();

        const ok = await fetch(`${base}${p}`, { headers: { 'X-Agent-Token': token } });
        expect(ok.status, `${p} with the token`).toBe(200);
        await ok.json();
      }

      // A body-bearing request is refused before its body is read.
      const post = await fetch(`${base}/v1/proxy/${port}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: machine.instances[0].modelNames[0], messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(post.status).toBe(401);
      await post.body?.cancel();
    } finally {
      await agent.close();
    }
  });

  it('fake agent echoes chat completions through /v1/proxy and refuses ports it does not serve', async () => {
    const machine = FLEET.find(m => m.id === 'mac-studio')!;
    const token = deriveAgentToken(machine.id, 'a-test-fleet-secret-of-at-least-32-chars');
    const sim = new MachineSim(machine, { rng: createRng(5) });
    sim.tick();
    const agent = await startFakeAgent({ sim, token, host: '127.0.0.1', port: 0, latencyScale: 0 });
    const base = `http://127.0.0.1:${agent.port}`;
    const headers = { 'X-Agent-Token': token, 'Content-Type': 'application/json' };
    const inst = machine.instances[0];
    try {
      const plain = await fetch(`${base}/v1/proxy/${inst.port}/chat/completions`, {
        method: 'POST', headers,
        body: JSON.stringify({ model: inst.modelNames[0], messages: [{ role: 'user', content: 'ping from the test' }] }),
      });
      expect(plain.status).toBe(200);
      const json = await plain.json();
      expect(json.object).toBe('chat.completion');
      expect(json.choices[0].message.content).toContain('ping from the test');
      expect(json.usage.completion_tokens).toBeGreaterThan(0);

      const streamed = await fetch(`${base}/v1/proxy/${inst.port}/chat/completions`, {
        method: 'POST', headers,
        body: JSON.stringify({ model: inst.modelNames[0], stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'stream this back' }] }),
      });
      expect(streamed.headers.get('content-type')).toContain('text/event-stream');
      const text = await streamed.text();
      expect(text).toContain('"chat.completion.chunk"');
      expect(text).toContain('"completion_tokens"');
      expect(text.trim().endsWith('data: [DONE]')).toBe(true);

      // Only the ports of the machine's model servers, like the real proxy.
      const other = await fetch(`${base}/v1/proxy/9999/models`, { headers });
      expect(other.status).toBe(403);
      await other.body?.cancel();

      // Paths the dashboard never calls get a clean JSON 404.
      const missing = await fetch(`${base}/api/launcher`, { headers });
      expect(missing.status).toBe(404);
      expect(await missing.json()).toHaveProperty('error');
    } finally {
      await agent.close();
    }
  });

  it('fake agent serves logs only for its own services and containers (__proto__ is a clean 404)', async () => {
    const machine = FLEET.find(m => m.id === 'gpu-box-1')!;
    const token = deriveAgentToken(machine.id, 'a-test-fleet-secret-of-at-least-32-chars');
    const sim = new MachineSim(machine, { rng: createRng(9) });
    const agent = await startFakeAgent({ sim, token, host: '127.0.0.1', port: 0, latencyScale: 0 });
    const get = (p: string) => fetch(`http://127.0.0.1:${agent.port}${p}`, { headers: { 'X-Agent-Token': token } });
    try {
      // Keys that are not own entries of the logs map: inherited properties and unknown names.
      for (const key of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'no-such.service']) {
        for (const p of [`/api/services/${key}/logs?tail=5`, `/api/docker/containers/${key}/logs?tail=5`, `/api/services/${key}/logs?follow=true`]) {
          const res = await get(p);
          expect(res.status, p).toBe(404);
          expect(res.headers.get('content-type'), p).toContain('application/json');
          expect((await res.json()).error, p).toMatch(/no logs/);
        }
      }
      // A service with log lines, a container by id, and a known service without lines.
      const svc = await get('/api/services/docker.service/logs?tail=5');
      expect(svc.status).toBe(200);
      expect((await svc.json()).lines).toEqual(machine.logs['docker.service']);
      const ctr = await get('/api/docker/containers/3f9c2a7d1b44/logs?tail=1');
      expect((await ctr.json()).lines).toEqual(machine.logs['vllm-llama31-8b'].slice(-1));
      const quiet = await get('/api/services/cron.service/logs');
      expect(quiet.status).toBe(200);
      expect(await quiet.json()).toEqual({ lines: [] });
    } finally {
      await agent.close();
    }
  });

  it('agent token matches the dashboard derivation (scripts/print-agent-token.mjs)', () => {
    const secret = 'a-test-fleet-secret-of-at-least-32-chars';
    const script = path.resolve(__dirname, '../../../../scripts/print-agent-token.mjs');
    const out = execFileSync(process.execPath, [script, 'gpu-box-1'], { env: { PATH: process.env.PATH ?? '', FLEET_SECRET: secret } }).toString().trim();
    expect(deriveAgentToken('gpu-box-1', secret)).toBe(out);
    expect(out).toHaveLength(43);
  });

  it('seed traffic: 200 requests in the first minute, to models the fleet serves', () => {
    const plan = planSeedTraffic(createRng(11));
    expect(plan).toHaveLength(SEED_REQUESTS);
    expect(SEED_REQUESTS).toBe(200);
    expect(Math.max(...plan.map(r => r.atMs))).toBeLessThan(SEED_WINDOW_MS);
    const served = new Set(FLEET.flatMap(m => m.instances.flatMap(i => i.modelNames)));
    const unknown = plan.filter(r => !served.has(r.body.model));
    // A few requests name a model nobody serves (a misconfigured client): the
    // Analytics error panels need something to show, but not much.
    expect(unknown.length).toBeGreaterThan(0);
    expect(unknown.length).toBeLessThan(plan.length * 0.06);
    expect(new Set(plan.map(r => r.workload))).toEqual(new Set(['invoice-extractor', 'support-bot', 'embeddings-svc']));
    expect(plan.some(r => r.kind === 'embeddings')).toBe(true);
  });
});

describe('demo fleet of N machines (--machines)', () => {
  const STYLE = /^(gpu-box|mac-studio|edge)-\d+$/;

  it('takes the first N of the default four, or the four plus generated extras', () => {
    expect(buildFleet(4)).toEqual([...FLEET]);
    expect(buildFleet(1).map(m => m.id)).toEqual(['gpu-box-1']);
    expect(buildFleet(3).map(m => m.id)).toEqual(['gpu-box-1', 'mac-studio', 'edge-node']);
    const ids = buildFleet(10).map(m => m.id);
    expect(ids.slice(0, 4)).toEqual(FLEET.map(m => m.id));
    // The extras rotate the three styles.
    expect(ids.slice(4)).toEqual(['gpu-box-2', 'mac-studio-2', 'edge-1', 'gpu-box-3', 'mac-studio-3', 'edge-2']);
    for (const n of [0, 41, 2.5, NaN]) expect(() => buildFleet(n), String(n)).toThrow(RangeError);
  });

  it('is deterministic', () => {
    expect(JSON.stringify(buildFleet(40))).toBe(JSON.stringify(buildFleet(40)));
  });

  it('gives 40 machines unique ids, names, agent ports 3101-3140 and documentation-range addresses', () => {
    const fleet = buildFleet(40);
    expect(new Set(fleet.map(m => m.id)).size).toBe(40);
    expect(new Set(fleet.map(m => m.name)).size).toBe(40);
    expect(fleet.map(m => m.agentPort)).toEqual(Array.from({ length: 40 }, (_, i) => 3101 + i));
    expect(new Set(fleet.map(m => m.lanIp)).size).toBe(40);
    const extras = fleet.slice(4);
    for (const m of extras) {
      expect(m.id, m.id).toMatch(STYLE);
      expect(m.name).toBe(m.id);
      expect(isSyntheticAddress(m.lanIp), m.lanIp).toBe(true);
    }
    // 192.0.2.x first, then 198.51.100.x.
    const firstTest2 = extras.findIndex(m => m.lanIp.startsWith('198.51.100.'));
    expect(firstTest2).toBeGreaterThan(0);
    expect(extras.slice(0, firstTest2).every(m => m.lanIp.startsWith('192.0.2.'))).toBe(true);
    expect(extras.slice(firstTest2).every(m => m.lanIp.startsWith('198.51.100.'))).toBe(true);
    // Both sites, every style at each.
    for (const site of ['lab', 'cloud'] as const)
      for (const style of ['gpu-box', 'mac-studio', 'edge'])
        expect(extras.some(m => m.site === site && m.id.startsWith(`${style}-`)), `${style} at ${site}`).toBe(true);
  });

  it('gives the extras only the usual synthetic ports, each agent on its own', () => {
    // ssh, the agent, vLLM, MLX, llama.cpp and Ollama: nothing else.
    const usual = [22, 8000, 8080, 8081, 11434];
    for (const m of buildFleet(40).slice(4)) {
      const ports = [...m.instances.map(i => i.port), ...m.ports.map(p => p.port), ...m.networkServices.flatMap(s => s.ports)];
      expect(ports.filter(p => p !== m.agentPort && !usual.includes(p)), m.id).toEqual([]);
      expect(m.ports.some(p => p.port === m.agentPort), m.id).toBe(true);
    }
  });

  it('puts one extra machine down, one at disk >= 90 %, one at VRAM >= 95 %, and keeps them there', () => {
    const extras = buildFleet(25).slice(4);
    const down = extras.filter(m => m.offlineAfterMs != null);
    expect(down.map(m => m.id)).toEqual(['edge-1']);
    const diskFull = extras.filter(m => m.profile.diskGb.used / m.profile.diskGb.total >= 0.9);
    const vramFull = extras.filter(m => m.profile.gpu && m.profile.gpu.memUsedGb / m.profile.gpu.memTotalGb >= 0.95);
    expect(diskFull.map(m => m.id)).toEqual(['mac-studio-2']);
    expect(vramFull.map(m => m.id)).toEqual(['gpu-box-3']);
    // The walks must not drift them back under the line (lowest random source).
    for (const m of [...diskFull, ...vramFull]) {
      const sim = new MachineSim(m, { rng: () => 0, now: () => T0 });
      for (let i = 0; i < 200; i++) {
        const x = sim.tick({ load: i % 2 });
        if (diskFull.includes(m)) expect(x.diskUsedGb! / x.diskTotalGb!, `${m.id} tick ${i}`).toBeGreaterThanOrEqual(0.9);
        else expect(x.gpuMemUsedGb! / x.gpuMemTotalGb!, `${m.id} tick ${i}`).toBeGreaterThanOrEqual(0.95);
      }
    }
  });

  it('sends registrations and pushes the dashboard accepts, for every extra', () => {
    for (const machine of buildFleet(40).slice(4)) {
      const sim = new MachineSim(machine, { rng: createRng(5), now: () => T0 });
      const reg = wire(sim.registration({ host: '127.0.0.1', port: machine.agentPort }));
      const r = AgentRegistrationSchema.safeParse(reg);
      expect(r.success, `${machine.id} registration: ${r.success ? '' : r.error.message}`).toBe(true);
      expect(r.data).toEqual(reg);
      sim.tick();
      const push = wire(sim.pushPayload());
      const p = AgentMetricsPushSchema.safeParse(push);
      expect(p.success, `${machine.id} push: ${p.success ? '' : p.error.message}`).toBe(true);
      expect(p.data).toEqual(push);
      expect(push.incidents).toEqual([]);
      expect(push.runningInstances?.length, machine.id).toBeGreaterThan(0);
    }
  });

  it('serves logs for its own services and containers through the fake agent', async () => {
    const machine = buildFleet(5)[4]; // gpu-box-2: docker and systemd
    const token = deriveAgentToken(machine.id, 'a-test-fleet-secret-of-at-least-32-chars');
    const sim = new MachineSim(machine, { rng: createRng(2) });
    const agent = await startFakeAgent({ sim, token, host: '127.0.0.1', port: 0, latencyScale: 0 });
    const get = (p: string) => fetch(`http://127.0.0.1:${agent.port}${p}`, { headers: { 'X-Agent-Token': token } });
    try {
      const container = machine.docker!.containers[0];
      const ctr = await get(`/api/docker/containers/${container.id}/logs?tail=2`);
      expect(ctr.status).toBe(200);
      expect((await ctr.json()).lines.length).toBeGreaterThan(0);
      const svc = await get('/api/services/fleetlight-agent.service/logs?tail=2');
      expect((await svc.json()).lines.join('\n')).toContain(`registered with the dashboard as ${machine.id}`);
    } finally {
      await agent.close();
    }
  });
});

describe('seed traffic for a smaller fleet', () => {
  it('keeps requests for models the fleet serves, plus the deliberate misconfigured ones', () => {
    const plan = planSeedTraffic(createRng(11));
    const all = new Set(buildFleet(4).flatMap(m => m.instances.flatMap(i => i.modelNames)));
    // The default fleet keeps everything.
    expect(plan.filter(r => keepForFleet(r, all))).toHaveLength(plan.length);
    // gpu-box-1 alone: its two vLLM models and the misconfigured requests.
    const one = new Set(buildFleet(1).flatMap(m => m.instances.flatMap(i => i.modelNames)));
    const kept = plan.filter(r => keepForFleet(r, one));
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(plan.length);
    expect(new Set(kept.map(r => r.body.model))).toEqual(new Set(['meta-llama/Llama-3.1-8B-Instruct', 'mistralai/Mistral-7B-Instruct-v0.3', 'gpt-4o-mini']));
  });
});
