// navigator.clipboard.writeText only works on secure contexts (https or
// localhost). When the dashboard is served over plain http (not a secure
// context), window.isSecureContext is false and navigator.clipboard is
// undefined, so every Copy button would fail. Fall through to the legacy
// textarea + execCommand path, which still works on non-secure origins.
export async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof window !== 'undefined' && window.isSecureContext && navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Permission denied or transient failure — try the fallback before giving up.
    }
  }
  return legacyCopy(text);
}

function legacyCopy(text: string): boolean {
  if (typeof document === 'undefined') return false;
  const el = document.createElement('textarea');
  el.value = text;
  el.setAttribute('readonly', '');
  // Off-screen so the page doesn't scroll/flicker; opacity 0 so it can't be seen
  // even briefly during the synchronous select+execCommand window.
  el.style.position = 'fixed';
  el.style.top = '-1000px';
  el.style.opacity = '0';
  document.body.appendChild(el);
  el.select();
  el.setSelectionRange(0, text.length);
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  document.body.removeChild(el);
  return ok;
}
