import { describe, it, expect } from 'vitest';
import { clampTail } from '../logTail';

describe('clampTail', () => {
  it('passes a plain number between 1 and 5000 to the agent, never raw input', () => {
    expect(clampTail('300')).toBe(300);
    expect(clampTail('999999')).toBe(5000);
    expect(clampTail('0')).toBe(200);
    expect(clampTail('-5')).toBe(200);
    expect(clampTail(null)).toBe(200);
    expect(clampTail('abc')).toBe(200);
    expect(clampTail('100&follow=true')).toBe(100);
  });
});
