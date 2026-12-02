import { describe, it, expect } from 'vitest';
import { apiModelName, servedNames } from '../servedNames';

describe('apiModelName', () => {
  it('strips the dashboard-internal source prefixes', () => {
    expect(apiModelName('gguf:Phi-3.5-mini-instruct')).toBe('Phi-3.5-mini-instruct');
    expect(apiModelName('hf:meta-llama/Llama-3.3-70B-Instruct')).toBe('meta-llama/Llama-3.3-70B-Instruct');
    expect(apiModelName('ollama-cache:qwen3:8b')).toBe('qwen3:8b');
  });

  it('leaves backend-reported names alone, colons included', () => {
    expect(apiModelName('qwen3:8b')).toBe('qwen3:8b');
    expect(apiModelName('Llama-3.3-70B-Instruct-Q4_K_M')).toBe('Llama-3.3-70B-Instruct-Q4_K_M');
    expect(apiModelName('mlx-community/Meta-Llama-3.1-8B-Instruct-4bit')).toBe('mlx-community/Meta-Llama-3.1-8B-Instruct-4bit');
  });
});

describe('servedNames', () => {
  it('copies the only name of a single-model server', () => {
    expect(servedNames({ backend: 'vllm', modelNames: ['llama-3.1-8b'] })).toEqual({ primary: 'llama-3.1-8b', extras: [] });
  });

  it('keeps the base model primary and lists vLLM LoRA adapters as extras', () => {
    expect(servedNames({ backend: 'vllm', modelNames: ['llama-3.3-70b', 'invoice-extractor', 'support-bot'] }))
      .toEqual({ primary: 'llama-3.3-70b', extras: ['invoice-extractor', 'support-bot'] });
  });

  it('hides an ollama daemon’s catalog, keeping the first name primary', () => {
    expect(servedNames({ backend: 'ollama', modelNames: ['qwen3:8b', 'llama3.1:8b'] })).toEqual({ primary: 'qwen3:8b', extras: [] });
  });

  it('copies the name a client passes, without internal prefixes', () => {
    expect(servedNames({ backend: 'llamacpp', modelNames: ['gguf:Phi-3.5-mini-instruct'] })).toEqual({ primary: 'Phi-3.5-mini-instruct', extras: [] });
  });

  it('has no primary when the server reported no names', () => {
    expect(servedNames({ backend: 'openai-compat', modelNames: [] })).toEqual({ primary: null, extras: [] });
  });
});
