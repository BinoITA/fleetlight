// Helpers for handing a running model's OpenAI-compatible coordinates to a code
// project. The dashboard fronts every model through its /v1 gateway, so the only
// two things a client needs are the gateway base URL and the model id.

import { copyToClipboard } from './copyToClipboard';

/**
 * The OpenAI-compatible gateway base URL for whatever origin the page is being
 * viewed from (LAN or VPN), e.g. `http://10.0.0.2:3030/v1`. Reading
 * `window.location.origin` at call time means the copied URL is always reachable
 * from the same network the user is already on.
 */
export function gatewayBaseUrl(): string {
  if (typeof window === 'undefined') return '/v1';
  return `${window.location.origin}/v1`;
}

/**
 * A paste-ready two-line block: the `base_url` an OpenAI client points at plus
 * the `model` id you pass on each request. Column-aligned so it reads cleanly
 * when dropped into a comment or config.
 */
export function modelApiSnippet(modelName: string): string {
  return `base_url: ${gatewayBaseUrl()}\nmodel:    ${modelName}`;
}

interface ToastLike {
  success: (m: string) => void;
  error: (m: string) => void;
}

/**
 * Copy {@link modelApiSnippet} to the clipboard and toast the outcome. Shared by
 * every "click a model to grab its API coordinates" surface so the copied value
 * and the feedback stay identical.
 */
export async function copyModelApi(modelName: string, toast: ToastLike): Promise<void> {
  const ok = await copyToClipboard(modelApiSnippet(modelName));
  if (ok) toast.success('Copied base URL + model');
  else toast.error('Copy failed');
}
