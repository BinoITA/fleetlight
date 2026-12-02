import type { Model, BackendType, ModelInstance } from '@fleetlight/shared';
import { isVisionModelName } from '@fleetlight/shared';
import { detectModelInstances } from './instances.js';

// Project the unified ModelInstance[] list down to the legacy Model[] shape so the
// dashboard's `models` table + Models page keep working. Each (instance, modelName)
// pair produces one Model entry; duplicates within a single instance for the same
// name are collapsed.
//
// For backends that distinguish loaded vs available (ollama, lmstudio), models not
// currently in RAM are emitted as 'available' so they still appear in the Launchable
// bucket; loaded ones are 'running'. Single-model backends (llama.cpp, vllm, mlx,
// tgi) always emit 'running' for the one model the process is serving.
export async function getModels(): Promise<Omit<Model, 'id' | 'machineId' | 'backendId'>[]> {
  const instances = await detectModelInstances();
  // Keyed by model name (the dashboard's upsert key is (machine, name)).
  // Iterate every instance and PROMOTE the entry on later hits — a model
  // listed as 'available' by one backend (e.g. ollama /api/tags cache) must
  // not shadow a 'running' from another backend serving the same name.
  const byName = new Map<string, Omit<Model, 'id' | 'machineId' | 'backendId'>>();
  const now = new Date().toISOString();

  for (const inst of instances) {
    const backend = mapInstanceBackend(inst.backend);
    // loadedModelNames === undefined means "couldn't determine what's hot"
    // (e.g. llama-swap whose /running probe failed) — that must project to
    // 'available', NOT "everything is running". Single-model backends always
    // have it filled in by the instance layer, so nothing legitimate is lost.
    const loadedSet = new Set(inst.loadedModelNames ?? []);
    for (const name of inst.modelNames) {
      const status: Model['status'] = loadedSet.has(name) ? 'running' : 'available';
      const details = inst.modelDetails?.[name];
      const candidate: Omit<Model, 'id' | 'machineId' | 'backendId'> = {
        name,
        displayName: shortDisplayName(name),
        type: isVisionModelName(name) ? 'vision' : 'text',
        status,
        backend,
        size: details?.size,
        quantization: details?.quantization,
        lastSeen: now,
      };
      const existing = byName.get(name);
      if (!existing) {
        byName.set(name, candidate);
        continue;
      }
      // Promote 'available' → 'running' when a later instance reports it loaded.
      // Otherwise keep the first hit (deterministic given the (managed, port) sort).
      if (existing.status !== 'running' && status === 'running') {
        byName.set(name, {
          ...candidate,
          // Preserve any size/quant the first hit had if the new one lacks it.
          size: candidate.size ?? existing.size,
          quantization: candidate.quantization ?? existing.quantization,
        });
      } else {
        if (!existing.size && candidate.size) existing.size = candidate.size;
        if (!existing.quantization && candidate.quantization) {
          existing.quantization = candidate.quantization;
        }
      }
    }
  }
  return Array.from(byName.values());
}

function mapInstanceBackend(b: ModelInstance['backend']): BackendType {
  // Identity: BackendType includes mlx/tgi/llama-swap/
  // openai-compat, so models keep their real backend label end to end (the
  // old vllm-bucketing put a VLLM chip on every MLX server). Only the legacy
  // `backends` table projection in detector.ts still maps down to four types.
  return b;
}

function shortDisplayName(name: string): string {
  // Strip HF org prefix ("meta-llama/Meta-Llama-3-8B-Instruct" → "Meta-Llama-3-8B-Instruct"),
  // ollama tag suffix ("llama3:latest" → "llama3"), and .gguf extension.
  let s = name;
  if (s.includes('/')) s = s.split('/').pop() || s;
  if (s.includes(':') && !s.startsWith('http')) s = s.split(':')[0];
  return s.replace(/\.gguf$/i, '');
}
