'use client';

import { useState } from 'react';
import clsx from 'clsx';
import LogViewer from './LogViewer';

export interface LogTarget {
  type: 'docker' | 'service';
  machineId: string;
  machineName: string;
  targetId: string;
  targetName: string;
}

interface LogPanelProps {
  target: LogTarget;
  onClose: () => void;
}

export default function LogPanel({ target, onClose }: LogPanelProps) {
  const [follow, setFollow] = useState(false);
  const [tail, setTail] = useState(200);

  const baseUrl = target.type === 'docker'
    ? `/api/machines/${target.machineId}/docker/containers/${target.targetId}/logs?tail=${tail}`
    : `/api/machines/${target.machineId}/services/${encodeURIComponent(target.targetId)}/logs?tail=${tail}`;

  const url = follow ? `${baseUrl}&follow=true` : baseUrl;

  return (
    <>
      {/* Backdrop */}
      <div className="fixed inset-0 bg-black/50 z-40" onClick={onClose} />

      {/* Panel */}
      <div className="fixed top-0 right-0 h-screen w-[55%] min-w-[480px] max-w-[900px] z-50 flex flex-col bg-card border-l border-border shadow-2xl animate-slide-in">
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-border">
          <div className="flex items-center gap-3 min-w-0">
            <span className="font-mono text-ink text-xs">
              {target.type === 'docker' ? '▣' : '⚙'}
            </span>
            <div className="min-w-0">
              <div className="font-semibold text-sm truncate">{target.targetName}</div>
              <div className="text-[10px] font-mono text-ink-hint">{target.machineName}</div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setFollow(!follow)}
              className={clsx(
                'text-[10px] font-mono px-2 py-1 rounded transition-colors',
                follow
                  ? 'bg-accent/15 text-ink border border-ink/30'
                  : 'fl-btn fl-btn-secondary',
              )}
            >
              {follow ? '● Live' : '○ Static'}
            </button>
            <select
              value={tail}
              onChange={e => setTail(parseInt(e.target.value))}
              className="bg-card-alt border border-border rounded px-2 py-1 text-[10px] font-mono text-ink focus:outline-none"
            >
              <option value="50">50 lines</option>
              <option value="200">200 lines</option>
              <option value="500">500 lines</option>
              <option value="1000">1000 lines</option>
            </select>
            <button onClick={onClose} className="text-ink-hint hover:text-ink text-sm ml-2">✕</button>
          </div>
        </div>

        {/* Log viewer */}
        <LogViewer url={url} follow={follow} />
      </div>
    </>
  );
}
