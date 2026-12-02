import { describe, it, expect } from 'vitest';
import type { NetworkService } from '@fleetlight/shared';
import { classifyService, humanizeName, extractModelHint } from '../activeServices';

function svc(partial: Partial<NetworkService>): NetworkService {
  return {
    machineId: 'm1', name: 'x', ports: [1234], addresses: ['*'],
    exposure: 'network', ...partial,
  } as NetworkService;
}

describe('classifyService', () => {
  it('classifies model servers as ai', () => {
    expect(classifyService(svc({ name: 'vllm', supervisor: 'systemd' }))).toBe('ai');
    expect(classifyService(svc({ name: 'llama-server', supervisor: 'pm2' }))).toBe('ai');
    expect(classifyService(svc({ name: 'ollama' }))).toBe('ai');
    expect(classifyService(svc({ name: 'LM Studio' }))).toBe('ai');
    expect(classifyService(svc({ name: 'VLLM::EngineCor' }))).toBe('ai');
    expect(classifyService(svc({ name: 'Python', cmdline: 'python -m mlx_vlm.server --port 8000' }))).toBe('ai');
  });

  it('classifies fleetlight pieces as fleet', () => {
    expect(classifyService(svc({ name: 'dev.fleetlight.dashboard', unit: 'dev.fleetlight.dashboard' }))).toBe('fleet');
    expect(classifyService(svc({ name: 'node', processName: 'node', ports: [3001] }))).toBe('fleet');
    expect(classifyService(svc({ name: 'node', processName: 'node', ports: [3005] }), 3005)).toBe('fleet');
    expect(classifyService(svc({ name: 'node', processName: 'node', ports: [3005] }))).toBe('other');
    expect(classifyService(svc({ name: 'node', processName: 'node', ports: [8080], cmdline: 'node fleetlight/packages/agent/src/index.ts' }))).toBe('fleet');
  });

  it('classifies OS daemons and pid-less unknowns as system', () => {
    expect(classifyService(svc({ name: 'com.apple.controlcenter' }))).toBe('system');
    expect(classifyService(svc({ name: 'application.com.example.Browser.43871958.43872832' }))).toBe('system');
    expect(classifyService(svc({ name: 'ARDAgent' }))).toBe('system');
    expect(classifyService(svc({ name: 'unknown (:22)', ports: [22] }))).toBe('system');
    expect(classifyService(svc({ name: 'gnome-remote-de', supervisor: 'systemd' }))).toBe('system');
  });

  it('classifies docker containers and known apps as app', () => {
    expect(classifyService(svc({ name: 'some-random-container', supervisor: 'docker' }))).toBe('app');
    expect(classifyService(svc({ name: 'open-webui', supervisor: 'docker' }))).toBe('app');
    expect(classifyService(svc({ name: 'homebrew.mxcl.postgresql@17' }))).toBe('app');
    expect(classifyService(svc({ name: 'langfuse-langfuse-web-1', supervisor: 'docker' }))).toBe('app');
  });

  it('ai beats docker (a vllm container is ai, not app)', () => {
    expect(classifyService(svc({ name: 'vllm-openai', supervisor: 'docker' }))).toBe('ai');
  });

  it('falls back to other', () => {
    expect(classifyService(svc({ name: 'some_server' }))).toBe('other');
  });
});

describe('humanizeName', () => {
  it('extracts the bundle segment from launchd application labels', () => {
    expect(humanizeName(svc({ name: 'application.com.example.Browser.43871958.43872832' }))).toBe('Browser');
  });
  it('extracts the formula from homebrew labels', () => {
    expect(humanizeName(svc({ name: 'homebrew.mxcl.postgresql@17' }))).toBe('postgresql@17');
  });
  it('prefixes fleetlight units', () => {
    expect(humanizeName(svc({ name: 'dev.fleetlight.dashboard' }))).toBe('fleetlight dashboard');
  });
  it('takes the last segment of other reverse-DNS labels', () => {
    expect(humanizeName(svc({ name: 'com.apple.controlcenter' }))).toBe('controlcenter');
  });
  it('passes plain names through', () => {
    expect(humanizeName(svc({ name: 'llama-server' }))).toBe('llama-server');
    expect(humanizeName(svc({ name: 'unknown (:22)' }))).toBe('unknown (:22)');
  });
});

describe('extractModelHint', () => {
  it('prefers --served-model-name', () => {
    expect(extractModelHint('vllm serve /models/Mistral-7B-Instruct --served-model-name mistral-7b --port 8000'))
      .toBe('mistral-7b');
  });
  it('takes the basename of --model paths', () => {
    expect(extractModelHint('python -m vllm.entrypoints.openai.api_server --model /data/models/Llama-3.3-70B-Instruct'))
      .toBe('Llama-3.3-70B-Instruct');
  });
  it('strips .gguf from model file names', () => {
    expect(extractModelHint('llama-server -m /models/Llama-3.3-70B-Q4_K_M.gguf --port 8081'))
      .toBe('Llama-3.3-70B-Q4_K_M');
  });
  it('finds bare gguf paths', () => {
    expect(extractModelHint('llama-server --ctx-size 8192 /models/phi-4-Q8_0.gguf'))
      .toBe('phi-4-Q8_0');
  });
  it('returns undefined when nothing matches', () => {
    expect(extractModelHint('node server.js')).toBeUndefined();
    expect(extractModelHint(undefined)).toBeUndefined();
  });
});
