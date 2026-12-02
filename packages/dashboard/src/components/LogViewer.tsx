'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import clsx from 'clsx';

interface LogViewerProps {
  url: string;
  follow?: boolean;
}

// Basic ANSI color map (30-37 foreground, 90-97 bright)
const ANSI_COLORS: Record<number, string> = {
  30: '#4b5563', 31: '#f87171', 32: '#34d399', 33: '#fbbf24',
  34: '#60a5fa', 35: '#c084fc', 36: '#22d3ee', 37: '#e5e7eb',
  90: '#9ca3af', 91: '#f87171', 92: '#4ade80', 93: '#fbbf24',
  94: '#60a5fa', 95: '#c084fc', 96: '#22d3ee', 97: '#ffffff',
};

function parseAnsi(text: string): { segments: { text: string; color?: string; bold?: boolean }[] } {
  const segments: { text: string; color?: string; bold?: boolean }[] = [];
  let currentColor: string | undefined;
  let bold = false;
  let pos = 0;

  const regex = /\x1b\[([0-9;]*)m/g;
  let match;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > pos) {
      segments.push({ text: text.slice(pos, match.index), color: currentColor, bold });
    }
    const codes = match[1].split(';').map(Number);
    for (const code of codes) {
      if (code === 0) { currentColor = undefined; bold = false; }
      else if (code === 1) { bold = true; }
      else if (ANSI_COLORS[code]) { currentColor = ANSI_COLORS[code]; }
    }
    pos = match.index + match[0].length;
  }

  if (pos < text.length) {
    segments.push({ text: text.slice(pos), color: currentColor, bold });
  }

  return { segments };
}

export default function LogViewer({ url, follow = false }: LogViewerProps) {
  const [lines, setLines] = useState<string[]>([]);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [autoscroll, setAutoscroll] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  // Static fetch
  useEffect(() => {
    if (follow) return;
    setLoading(true);
    fetch(url)
      .then(r => r.json())
      .then(data => { setLines(data.lines || []); setLoading(false); })
      .catch(() => { setLines(['Error: Failed to fetch logs']); setLoading(false); });
  }, [url, follow]);

  // SSE follow
  useEffect(() => {
    if (!follow) return;
    setLoading(true);
    setLines([]);

    const source = new EventSource(`${url}&follow=true`);

    source.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.done) { source.close(); return; }
        if (data.line) {
          // Cap the follow buffer: a
          // chatty container followed for hours would otherwise grow the
          // array + rendered DOM + per-render ANSI parsing without bound.
          setLines(prev => [...prev, data.line].slice(-1000));
          setLoading(false);
        }
      } catch { /* skip */ }
    };

    source.onerror = () => {
      source.close();
      setLoading(false);
    };

    return () => source.close();
  }, [url, follow]);

  // Auto-scroll
  useEffect(() => {
    if (autoscroll) bottomRef.current?.scrollIntoView({ behavior: 'auto' });
  }, [lines, autoscroll]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    setAutoscroll(atBottom);
  }, []);

  const filteredLines = search
    ? lines.filter(l => l.toLowerCase().includes(search.toLowerCase()))
    : lines;

  const download = () => {
    const blob = new Blob([lines.join('\n')], { type: 'text/plain' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'logs.txt';
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    <div className="flex flex-col h-full">
      {/* Toolbar */}
      <div className="flex items-center gap-2 px-3 py-2 border-b border-border bg-card">
        <input
          type="text"
          placeholder="Search logs..."
          value={search}
          onChange={e => setSearch(e.target.value)}
          className="flex-1 bg-card-alt border border-border rounded-lg px-2.5 py-1 text-[11px] font-mono text-ink focus:outline-none focus:border-ink/40"
        />
        <span className="text-[10px] font-mono text-ink-hint">{filteredLines.length} lines</span>
        <button onClick={download} className="fl-btn fl-btn-secondary text-[10px] px-2 py-1">Download</button>
        {!autoscroll && (
          <button onClick={() => { setAutoscroll(true); bottomRef.current?.scrollIntoView(); }} className="text-[10px] text-ink font-mono">
            ↓ Bottom
          </button>
        )}
      </div>

      {/* Log content */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="flex-1 overflow-auto p-3 bg-card-alt"
      >
        {loading ? (
          <div className="text-ink-hint text-xs font-mono animate-subtle-pulse">Loading logs...</div>
        ) : filteredLines.length === 0 ? (
          <div className="text-ink-hint text-xs font-mono">No log lines</div>
        ) : (
          <div className="font-mono text-[11px] leading-[1.6] whitespace-pre-wrap">
            {filteredLines.map((line, i) => {
              const { segments } = parseAnsi(line);
              const matchesSearch = search && line.toLowerCase().includes(search.toLowerCase());
              return (
                <div
                  key={i}
                  className={clsx(
                    'hover:bg-card-active/30 px-1 -mx-1 rounded',
                    matchesSearch && 'bg-accent/5 border-l-2 border-ink',
                  )}
                >
                  <span className="text-ink-hint select-none mr-3 inline-block w-8 text-right">{i + 1}</span>
                  {segments.map((seg, j) => (
                    <span
                      key={j}
                      style={{ color: seg.color, fontWeight: seg.bold ? 'bold' : undefined }}
                    >
                      {seg.text}
                    </span>
                  ))}
                </div>
              );
            })}
          </div>
        )}
        <div ref={bottomRef} />
      </div>
    </div>
  );
}
