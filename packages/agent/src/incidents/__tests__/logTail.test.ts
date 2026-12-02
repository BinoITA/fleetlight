import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { readFileTail, parsePm2LogTime, cleanLogLines, lastLines } from '../sources/logTail.js';

const dir = mkdtempSync(join(tmpdir(), 'logtail-'));

describe('log tails', () => {
  it('returns the last N lines', () => {
    const p = join(dir, 'a.log');
    writeFileSync(p, Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n') + '\n');
    const tail = readFileTail(p, 40);
    expect(tail).toHaveLength(40);
    expect(tail[0]).toBe('line 60');
    expect(tail[39]).toBe('line 99');
  });

  it('drops the partial first line when only the end of a big file is read', () => {
    const p = join(dir, 'b.log');
    writeFileSync(p, 'x'.repeat(5000) + '\nlast line\n');
    expect(readFileTail(p, 40, 100)).toEqual(['last line']);
  });

  it('returns [] for a missing file', () => {
    expect(readFileTail(join(dir, 'missing.log'))).toEqual([]);
  });

  it('strips ANSI colours, caps line length and redacts secrets', () => {
    const [a, b, c] = cleanLogLines(['\x1b[31mred\x1b[0m', 'y'.repeat(500), 'llama-server --api-key abc123 --port 8082']);
    expect(a).toBe('red');
    expect(b.length).toBe(300);
    expect(c).toBe('llama-server --api-key [REDACTED] --port 8082');
  });

  it('reads pm2 log timestamps as local time', () => {
    expect(parsePm2LogTime('2026-01-26 16:09:33: ERROR:    [Errno 48] error while attempting to bind'))
      .toBe(new Date(2026, 0, 26, 16, 9, 33).getTime());
    expect(parsePm2LogTime('no timestamp here')).toBeNull();
  });

  it('lastLines ignores the trailing newline', () => {
    expect(lastLines('a\nb\n', 5)).toEqual(['a', 'b']);
  });
});
