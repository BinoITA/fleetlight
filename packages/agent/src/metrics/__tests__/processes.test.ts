import { describe, it, expect, vi } from 'vitest';

vi.mock('systeminformation', () => ({
  default: {
    processes: async () => ({
      list: [
        { pid: 101, name: 'llama-server', command: '/opt/llama/llama-server --port 8081 --api-key sk-live-123 -m /home/alice/models/q.gguf', user: 'alice', cpu: 50, memRss: 4_000_000 },
        { pid: 102, name: 'node', command: 'AGENT_TOKEN=tok-abc FLEET_SECRET=fs-abc node agent.mjs --password hunter2', user: 'alice', cpu: 10, memRss: 100_000 },
        { pid: 103, name: 'python', command: 'python serve.py --token=tk-xyz HF_TOKEN=hf_abc', user: 'bob', cpu: 5, memRss: 200_000 },
      ],
    }),
  },
}));

const { getTopProcesses } = await import('../processes.js');

describe('process list', () => {
  it('redacts secrets in command-line arguments', async () => {
    const snap = await getTopProcesses();
    const commands = snap.topByCpu.map(r => r.command).join('\n');
    for (const secret of ['sk-live-123', 'tok-abc', 'fs-abc', 'hunter2', 'tk-xyz', 'hf_abc']) {
      expect(commands).not.toContain(secret);
    }
    expect(commands).toContain('--port 8081');
    expect(commands).toContain('[REDACTED]');
  });
});
