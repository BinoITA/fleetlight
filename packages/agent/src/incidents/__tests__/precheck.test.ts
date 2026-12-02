import { describe, it, expect } from 'vitest';
import { parseVllmRunning, parseLlamaSlots, precheckPorts } from '../precheck.js';

const respond = (body: string, status = 200) => new Response(body, { status });

describe('busy check', () => {
  it('sums vLLM running requests', () => {
    expect(parseVllmRunning('# HELP x\nvllm:num_requests_running{model_name="a"} 2.0\nvllm:num_requests_running{model_name="b"} 1.0\n')).toBe(3);
    expect(parseVllmRunning('nothing here')).toBeNull();
  });

  it('counts processing llama.cpp slots (old and new field names)', () => {
    expect(parseLlamaSlots([{ id: 0, is_processing: true }, { id: 1, is_processing: false }, { id: 2, state: 1 }])).toBe(2);
    expect(parseLlamaSlots({ error: 'x' })).toBeNull();
  });

  it('reports per port, unknown for backends that cannot tell', async () => {
    const fetchFn = (async (url: RequestInfo | URL) => String(url).endsWith('/slots')
      ? respond(JSON.stringify([{ is_processing: true }]))
      : respond('vllm:num_requests_running 0\n')) as typeof fetch;
    const r = await precheckPorts([8082, 8000, 8090], [
      { port: 8082, backend: 'llamacpp' }, { port: 8000, backend: 'vllm' }, { port: 8090, backend: 'mlx' },
    ], fetchFn);
    expect(r).toEqual([
      { port: 8082, backend: 'llamacpp', busy: 1, detail: '1 request in progress' },
      { port: 8000, backend: 'vllm', busy: 0, detail: '0 requests in progress' },
      { port: 8090, backend: 'mlx', busy: null, detail: 'unknown: this server does not report requests in progress; check with the team' },
    ]);
  });

  it('a disabled /slots endpoint is unknown, not idle', async () => {
    const fetchFn = (async () => respond('{"error":"slots disabled"}', 501)) as typeof fetch;
    const [r] = await precheckPorts([8082], [{ port: 8082, backend: 'llamacpp' }], fetchFn);
    expect(r.busy).toBeNull();
  });
});
