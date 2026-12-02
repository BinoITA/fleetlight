import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db';
import { correlateDeployments, parseBaseUrl, resolveTargetMachine, summarize, expectedDown, type CorrelateInputs } from '../litellm/correlate';
import { listGateways } from '../litellm/probe';

const machines = [
  { id: 'mac-studio', name: 'Mac Studio', ip: '10.0.0.137', vpnIp: '10.0.0.2' },
  { id: 'edge-node', name: 'Edge Node', ip: '10.0.0.116', vpnIp: '10.0.0.3' },
  { id: 'gpu-box-1', name: 'GPU Box 1', ip: '10.0.0.4' },
  { id: 'gateway-box', name: 'Gateway Box', ip: '10.0.0.10', vpnIp: '10.0.0.10' },
  { id: 'old-box', name: 'Old Box', ip: '10.0.0.232' },
];
const main = { id: 1, name: 'Main LiteLLM', baseUrl: 'http://10.0.0.2:4000', machineId: 'mac-studio' };
const cloud = { id: 2, name: 'Cloud LiteLLM', baseUrl: 'http://10.0.0.10:4000', machineId: 'gateway-box' };

const base = (over: Partial<CorrelateInputs> = {}): CorrelateInputs => ({
  gateway: main,
  otherGateways: [cloud],
  machines,
  instances: [
    { machineId: 'mac-studio', port: 8081, backend: 'llamacpp', modelNames: ['Phi-3.5-mini-instruct-Q4_K_M.gguf'], live: true },
    { machineId: 'gpu-box-1', port: 8000, backend: 'vllm', modelNames: ['mistralai/Mistral-7B-Instruct-v0.3'], live: false },
  ],
  modelInfo: [],
  health: null,
  ...over,
});

describe('parseBaseUrl', () => {
  it('extracts host + port, defaulting by scheme', () => {
    expect(parseBaseUrl('http://host.docker.internal:8081/v1')).toEqual({ host: 'host.docker.internal', port: 8081 });
    expect(parseBaseUrl('https://api.example.com/v1')).toEqual({ host: 'api.example.com', port: 443 });
    expect(parseBaseUrl('not a url')).toBeNull();
  });
});

describe('resolveTargetMachine', () => {
  it('maps docker self-hosts to the gateway machine', () => {
    expect(resolveTargetMachine('host.docker.internal', main, machines)?.id).toBe('mac-studio');
  });
  it('falls back to matching the gateway URL host when machineId is unset', () => {
    expect(resolveTargetMachine('localhost', { ...main, machineId: undefined }, machines)?.id).toBe('mac-studio');
  });
  it('matches LAN or VPN address', () => {
    expect(resolveTargetMachine('10.0.0.3', main, machines)?.id).toBe('edge-node');
    expect(resolveTargetMachine('10.0.0.116', main, machines)?.id).toBe('edge-node');
    expect(resolveTargetMachine('10.9.9.9', main, machines)).toBeUndefined();
  });
});

describe('correlateDeployments', () => {
  const modelInfo = [
    { model_name: 'phi-3.5-mini', litellm_params: { model: 'openai/Phi-3.5-mini-instruct-Q4_K_M.gguf', api_base: 'http://host.docker.internal:8081/v1', order: 1 }, model_info: { id: 'mac-phi-3.5-mini' } },
    { model_name: 'mistral-7b', litellm_params: { model: 'openai/mistralai/Mistral-7B-Instruct-v0.3', api_base: 'http://10.0.0.4:8000/v1', order: 2 }, model_info: { id: 'gpu-mistral' } },
    { model_name: 'mistral-7b-remote', litellm_params: { model: 'openai/mistral-7b', api_base: 'http://10.0.0.10:4000/v1' }, model_info: {} },
    { model_name: 'nomic-embed-text', litellm_params: { model: 'openai/nomic-embed-text', api_base: 'http://10.0.0.3:8081/v1' } },
  ];

  it('resolves machines, instances and gateway hops', () => {
    const out = correlateDeployments(base({ modelInfo }));
    const by = Object.fromEntries(out.map(d => [d.alias, d]));
    expect(by['phi-3.5-mini']).toMatchObject({ deploymentId: 'mac-phi-3.5-mini', machineId: 'mac-studio', targetPort: 8081, instanceLive: true, instanceBackend: 'llamacpp', order: 1, health: 'unknown' });
    expect(by['mistral-7b']).toMatchObject({ machineId: 'gpu-box-1', instanceLive: false, instanceBackend: 'vllm' });
    expect(by['mistral-7b-remote']).toMatchObject({ viaGatewayId: 2, viaGatewayName: 'Cloud LiteLLM', machineId: 'gateway-box' });
    expect(by['mistral-7b-remote'].instanceLive).toBeUndefined();
    expect(by['nomic-embed-text']).toMatchObject({ machineId: 'edge-node', instanceLive: false });
    expect(by['nomic-embed-text'].instanceBackend).toBeUndefined();
  });

  it('applies /health by (api_base, model) and leaves unprobed deployments unknown', () => {
    const health = {
      healthy_endpoints: [{ api_base: 'http://host.docker.internal:8081/v1', model: 'openai/Phi-3.5-mini-instruct-Q4_K_M.gguf' }],
      unhealthy_endpoints: [{ api_base: 'http://10.0.0.4:8000/v1/', model: 'openai/mistralai/Mistral-7B-Instruct-v0.3', error: 'Connection refused ' + 'x'.repeat(500) }],
    };
    const out = correlateDeployments(base({ modelInfo, health }));
    const by = Object.fromEntries(out.map(d => [d.alias, d]));
    expect(by['phi-3.5-mini'].health).toBe('healthy');
    expect(by['mistral-7b'].health).toBe('unhealthy');
    expect(by['mistral-7b'].healthError!.length).toBeLessThanOrEqual(300);
    expect(by['mistral-7b-remote'].health).toBe('unknown');
    expect(summarize(out)).toEqual({ aliasCount: 4, healthyCount: 1, unhealthyCount: 1, unhealthyExpectedCount: 0 });
    // gpu-box-1's agent is fresh → its unhealthy deployment is never 'expected down';
    // a target whose agent has a missing or stale heartbeat is.
    expect(summarize(out, () => expectedDown(5_000)).unhealthyExpectedCount).toBe(0);
    const offOut = correlateDeployments(base({ modelInfo: [{ model_name: 'off', litellm_params: { model: 'm', api_base: 'http://10.0.0.232:8000/v1' } }], health: { unhealthy_endpoints: [{ api_base: 'http://10.0.0.232:8000/v1', model: 'm' }] } }));
    expect(summarize(offOut, () => expectedDown(null)).unhealthyExpectedCount).toBe(1);
    expect(summarize(offOut, () => expectedDown(5_000)).unhealthyExpectedCount).toBe(0);
  });

  it('expects any machine with a silent agent to be down, whatever its name or site', () => {
    expect(expectedDown(null)).toBe(true);
    expect(expectedDown(10 * 60_000)).toBe(true);
    expect(expectedDown(5_000)).toBe(false);
    expect(expectedDown(5 * 60_000, 10 * 60_000)).toBe(false);
  });

  it('sorts by alias then order', () => {
    const out = correlateDeployments(base({ modelInfo: [
      { model_name: 'b', litellm_params: { model: 'x', api_base: 'http://192.0.2.1:1/v1', order: 2 } },
      { model_name: 'b', litellm_params: { model: 'y', api_base: 'http://192.0.2.2:1/v1', order: 1 } },
      { model_name: 'a', litellm_params: { model: 'z' } },
    ] }));
    expect(out.map(d => `${d.alias}:${d.model}`)).toEqual(['a:z', 'b:y', 'b:x']);
    expect(out[0].targetHost).toBeUndefined();
  });
});

describe('listGateways', () => {
  it('lists untagged gateways first, then by site tag, then by id', () => {
    const db = new Database(':memory:');
    initSchema(db);
    const add = db.prepare('INSERT INTO litellm_gateways (name, base_url, site) VALUES (?, ?, ?)');
    add.run('Main LiteLLM', 'http://10.0.0.2:4000', 'lab');
    add.run('Cloud LiteLLM', 'http://10.0.0.10:4000', 'cloud');
    add.run('Main LiteLLM 2', 'http://10.0.0.3:4000', 'Lab');
    add.run('Cloud LiteLLM 2', 'http://10.0.0.11:4000', 'cloud');
    db.prepare('INSERT INTO litellm_gateways (name, base_url) VALUES (?, ?)').run('Untagged LiteLLM', 'http://10.0.0.4:4000');
    expect(listGateways(db).map(g => [g.name, g.site])).toEqual([
      ['Untagged LiteLLM', ''],
      ['Cloud LiteLLM', 'cloud'],
      ['Cloud LiteLLM 2', 'cloud'],
      ['Main LiteLLM', 'lab'],
      ['Main LiteLLM 2', 'Lab'],
    ]);
  });
});
