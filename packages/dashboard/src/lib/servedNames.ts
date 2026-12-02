import type { ModelInstance } from '@fleetlight/shared';

// Strip dashboard-internal prefixes (gguf:, hf:, ollama-cache:) so the API receives a backend-meaningful name.
// Backend-reported names (e.g. ollama's "qwen3:8b") pass through untouched — those colons aren't prefixes.
export function apiModelName(name: string): string {
  return name.replace(/^(gguf|hf|ollama-cache):/, '');
}

// The model ids a Serving row offers to copy, spelled as a client passes them
// in `model` (the same value as the row's curl). The first name is the
// primary. The rest are shown, and copyable, only for backends where they are
// structurally related to it (vLLM LoRA adapters loaded via --lora-modules);
// an ollama daemon advertises its whole `ollama list` catalog, already in the
// List tab and /v1/models, so those stay hidden.
export function servedNames(instance: Pick<ModelInstance, 'backend' | 'modelNames'>): { primary: string | null; extras: string[] } {
  const [first, ...rest] = instance.modelNames.map(apiModelName);
  return { primary: first ?? null, extras: instance.backend === 'ollama' ? [] : rest };
}
