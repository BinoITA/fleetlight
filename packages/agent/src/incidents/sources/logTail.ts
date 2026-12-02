import { closeSync, fstatSync, openSync, readSync } from 'fs';
import { redactSecrets } from '../../services/procTree.js';
import type { Exec } from '../exec.js';

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;
const MAX_LINE = 300;

export function cleanLogLines(lines: string[]): string[] {
  return lines.map(l => {
    const s = redactSecrets(l.replace(ANSI_RE, '').replace(/\r/g, ''));
    return s.length > MAX_LINE ? s.slice(0, MAX_LINE - 1) + '…' : s;
  });
}

export function lastLines(text: string, n: number): string[] {
  const lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.slice(-n);
}

// Reads only the end of the file: pm2 logs can reach hundreds of MB.
export function readFileTail(path: string, n = 40, maxBytes = 64 * 1024): string[] {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const len = Math.min(size, maxBytes);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    let text = buf.toString('utf8');
    if (size > len) text = text.slice(text.indexOf('\n') + 1);
    return cleanLogLines(lastLines(text, n));
  } catch {
    return [];
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* */ } }
  }
}

// pm2 prefixes each line with its log_date_format, local time: "2026-01-26 16:09:33: …".
export function parsePm2LogTime(line: string): number | null {
  const m = line.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
}

export async function journalTail(unit: string, exec: Exec, env: Record<string, string>, n = 40): Promise<string[]> {
  const r = await exec(['journalctl', '--user', '-u', unit, '-n', String(n), '--no-pager', '-o', 'short-iso'], { timeoutMs: 10_000, env });
  return r.code === 0 ? cleanLogLines(lastLines(r.stdout, n)) : [];
}
