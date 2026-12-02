import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { scanSafetensorsDirs, scanLocalModels, modelScanDirs } from '../scanner.js';

// Synthetic $HOME with MLX fine-tunes dumped straight into it (config.json +
// sharded safetensors), which the GGUF / HF-cache / ollama scanners all
// ignore — so without this scanner the dashboard would list neither.
let root: string;
const write = (rel: string, content = 'x') => {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content);
};

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'ol-scan-'));
  write('my-vlm-finetune-mlx8/config.json', JSON.stringify({ model_type: 'llava', vision_config: {} }));
  write('my-vlm-finetune-mlx8/model-00001-of-00002.safetensors', 'a'.repeat(1000));
  write('my-vlm-finetune-mlx8/model-00002-of-00002.safetensors', 'b'.repeat(500));
  write('my-vlm-finetune-mlx8/chat_template.jinja');
  write('Mistral-7B-Instruct-v0.3-4bit/config.json', JSON.stringify({ model_type: 'mistral' }));
  write('Mistral-7B-Instruct-v0.3-4bit/model.safetensors', 'c'.repeat(300));
  // Nested three levels down is still a model dir within the default depth.
  write('deep/nested/Llama-3-8B/config.json', JSON.stringify({ model_type: 'llama' }));
  write('deep/nested/Llama-3-8B/model.safetensors');
  // Not models: config.json without weights, weights without config, hidden
  // dirs, node_modules, a LoRA adapter (not launchable standalone).
  write('some-app/config.json', '{}');
  write('weights-only/model.safetensors');
  write('.cache/huggingface/hub/models--x--y/snapshots/1/config.json', '{}');
  write('.cache/huggingface/hub/models--x--y/snapshots/1/model.safetensors');
  write('node_modules/pkg/config.json', '{}');
  write('node_modules/pkg/model.safetensors');
  write('my_lora_adapter/adapter_config.json', '{}');
  write('my_lora_adapter/adapter_model.safetensors');
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('scanSafetensorsDirs', () => {
  it('finds config.json + *.safetensors directories and reports them as launchable HF models', () => {
    const found = scanSafetensorsDirs([root]);
    const byName = new Map(found.map(m => [m.name, m]));

    const ft = byName.get('hf:my-vlm-finetune-mlx8');
    expect(ft).toBeDefined();
    expect(ft).toMatchObject({
      displayName: 'my-vlm-finetune-mlx8',
      source: 'huggingface',
      backend: 'disk',
      status: 'discovered',
      path: join(root, 'my-vlm-finetune-mlx8'),
      fileSizeBytes: 1500,
      type: 'vision',
    });

    expect(byName.get('hf:Mistral-7B-Instruct-v0.3-4bit')).toMatchObject({ type: 'text', fileSizeBytes: 300 });
    expect(byName.has('hf:Llama-3-8B')).toBe(true);
  });

  it('ignores non-model directories, hidden trees, node_modules and bare adapters', () => {
    const names = scanSafetensorsDirs([root]).map(m => m.name).sort();
    expect(names).toEqual(['hf:Llama-3-8B', 'hf:Mistral-7B-Instruct-v0.3-4bit', 'hf:my-vlm-finetune-mlx8']);
  });

  it('respects the depth limit', () => {
    expect(scanSafetensorsDirs([root], 1).map(m => m.name)).not.toContain('hf:Llama-3-8B');
  });

  it('tolerates a missing root', () => {
    expect(scanSafetensorsDirs([join(root, 'does-not-exist')])).toEqual([]);
  });
});

describe('scanLocalModels', () => {
  it('walks $HOME one level deep for model directories', () => {
    const prevHome = process.env.HOME;
    process.env.HOME = root;
    try {
      const names = scanLocalModels({ forceRefresh: true }).map(m => m.name);
      expect(names).toContain('hf:my-vlm-finetune-mlx8');
      expect(names).toContain('hf:Mistral-7B-Instruct-v0.3-4bit');
      // $HOME is walked one level deep only; deeper trees need MODEL_SCAN_DIRS.
      expect(names).not.toContain('hf:Llama-3-8B');
    } finally {
      process.env.HOME = prevHome;
    }
  });

  it('walks the extra roots from MODEL_SCAN_DIRS', () => {
    const prev = { HOME: process.env.HOME, MODEL_SCAN_DIRS: process.env.MODEL_SCAN_DIRS };
    process.env.HOME = root;
    process.env.MODEL_SCAN_DIRS = '~/deep';
    try {
      expect(scanLocalModels({ forceRefresh: true }).map(m => m.name)).toContain('hf:Llama-3-8B');
    } finally {
      process.env.HOME = prev.HOME;
      if (prev.MODEL_SCAN_DIRS === undefined) delete process.env.MODEL_SCAN_DIRS;
      else process.env.MODEL_SCAN_DIRS = prev.MODEL_SCAN_DIRS;
    }
  });
});

describe('modelScanDirs', () => {
  it('defaults to ~/models and ~/.lmstudio/models, with no personal paths', () => {
    expect(modelScanDirs({}, '/home/alice')).toEqual(['/home/alice/models', '/home/alice/.lmstudio/models']);
  });

  it('appends MODEL_SCAN_DIRS: comma-separated, trimmed, ~ expanded, duplicates dropped', () => {
    expect(modelScanDirs({ MODEL_SCAN_DIRS: ' /data/gguf, ~/llama.cpp/models ,,~/models' }, '/home/alice')).toEqual([
      '/home/alice/models', '/home/alice/.lmstudio/models', '/data/gguf', '/home/alice/llama.cpp/models',
    ]);
  });
});
