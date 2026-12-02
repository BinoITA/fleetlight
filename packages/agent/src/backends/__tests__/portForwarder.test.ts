import { describe, it, expect } from 'vitest';
import { isPortForwarder } from '../instances.js';

// An SSH tunnel to another host's model ports listens locally (e.g.
// 127.0.0.1:28082/28000/28091) and answers /v1/models with that host's
// catalog, so the blind probe would report those models as served locally.
describe('isPortForwarder', () => {
  it('recognizes ssh clients, bare or by path', () => {
    expect(isPortForwarder('ssh -N -o BatchMode=yes -L 127.0.0.1:28082:127.0.0.1:8082 bob@203.0.113.10')).toBe(true);
    expect(isPortForwarder('/usr/bin/ssh -N -L 8082:localhost:8082 host')).toBe(true);
  });

  it('leaves servers and the ssh daemon alone', () => {
    expect(isPortForwarder('sshd: alice@notty')).toBe(false);
    expect(isPortForwarder('/usr/sbin/sshd -D')).toBe(false);
    expect(isPortForwarder('python model_server.py --port 8093')).toBe(false);
    expect(isPortForwarder('/opt/venv/bin/python -m vllm.entrypoints.openai.api_server --port 8082')).toBe(false);
  });

  it('is false when the command is unknown', () => {
    expect(isPortForwarder(undefined)).toBe(false);
    expect(isPortForwarder('')).toBe(false);
  });
});
