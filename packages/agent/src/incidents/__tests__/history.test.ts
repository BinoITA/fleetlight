import { describe, it, expect } from 'vitest';
import { RestartHistory } from '../history.js';

const MIN = 60_000;

describe('RestartHistory', () => {
  it('needs two samples before it reports anything', () => {
    const h = new RestartHistory();
    h.record('pm2:x', 300, 0);
    expect(h.delta('pm2:x')).toBe(0);
  });

  it('counts restarts inside the window only', () => {
    const h = new RestartHistory(10 * MIN);
    h.record('pm2:x', 100, 0);
    h.record('pm2:x', 104, 5 * MIN);
    h.record('pm2:x', 110, 9 * MIN);
    expect(h.delta('pm2:x')).toBe(10);
    h.record('pm2:x', 111, 14 * MIN); // the 0-min sample falls out
    expect(h.delta('pm2:x')).toBe(7);
  });

  it('treats a counter that goes down as a new baseline', () => {
    const h = new RestartHistory();
    h.record('launchd:a', 50, 0);
    h.record('launchd:a', 1, MIN);   // job reloaded
    h.record('launchd:a', 4, 2 * MIN);
    expect(h.delta('launchd:a')).toBe(3);
  });

  it('forgets services that disappeared', () => {
    const h = new RestartHistory();
    h.record('a', 1, 0); h.record('a', 9, MIN);
    h.prune(new Set(['b']));
    expect(h.delta('a')).toBe(0);
  });
});
