// Log line count for the log routes: a positive integer, at most 5000. The
// value goes into the agent URL, so it must be a plain number, not raw input.
export const MAX_LOG_TAIL = 5000;
export const DEFAULT_LOG_TAIL = 200;

export function clampTail(raw: string | null | undefined): number {
  const n = Number.parseInt(raw ?? '', 10);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_LOG_TAIL;
  return Math.min(n, MAX_LOG_TAIL);
}
