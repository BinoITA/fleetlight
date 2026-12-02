'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { searchMachineOptions, type MachineOption } from '@/lib/fleetView';

// A searchable machine picker (ARIA 1.2 combobox with a listbox popup): click,
// type or Down Arrow to open, type to filter, arrows to move, Enter to pick,
// Escape to close. "All machines" (or the × button) clears the filter. Used
// where a row of machine chips would overflow.

export default function MachineCombobox({ options, value, onChange, label = 'Filter by machine' }: {
  options: MachineOption[];
  value: string | null;
  onChange: (id: string | null) => void;
  label?: string;
}) {
  const id = useId();
  const listId = `${id}-list`;
  const optId = (i: number) => `${id}-opt-${i}`;
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const selected = options.find(o => o.id === value) ?? null;

  // null = "All machines", offered while the query is empty.
  const items = useMemo<(MachineOption | null)[]>(
    () => (query.trim() ? searchMachineOptions(options, query) : [null, ...options]),
    [options, query],
  );
  const activeIdx = Math.min(active, items.length - 1);

  // Keep the active option in view while arrowing through a long list.
  useEffect(() => {
    if (open && activeIdx >= 0) document.getElementById(`${id}-opt-${activeIdx}`)?.scrollIntoView({ block: 'nearest' });
  }, [id, open, activeIdx]);

  const close = () => { setOpen(false); setQuery(''); setActive(0); };
  const choose = (o: MachineOption | null) => { onChange(o?.id ?? null); close(); };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) { setOpen(true); return; }
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setActive(Math.max(0, Math.min(items.length - 1, activeIdx + step)));
    } else if (e.key === 'Enter') {
      if (open && activeIdx >= 0 && items.length > 0) { e.preventDefault(); choose(items[activeIdx]); }
    } else if (e.key === 'Escape') {
      if (open) { e.preventDefault(); close(); }
    } else if (e.key === 'Home' && open) {
      e.preventDefault(); setActive(0);
    } else if (e.key === 'End' && open) {
      e.preventDefault(); setActive(items.length - 1);
    }
  };

  return (
    <div className="relative">
      <label htmlFor={id} className="sr-only">{label}</label>
      <input
        id={id}
        ref={inputRef}
        type="text"
        role="combobox"
        autoComplete="off"
        spellCheck={false}
        aria-expanded={open}
        // Only while the list exists: aria-controls must name an element in the page.
        aria-controls={open ? listId : undefined}
        aria-autocomplete="list"
        aria-activedescendant={open && activeIdx >= 0 && items.length > 0 ? optId(activeIdx) : undefined}
        value={open ? query : (selected?.name ?? '')}
        placeholder={open ? 'Search machines…' : 'All machines'}
        // Opens on click, typing or Down Arrow, not on focus: tabbing through
        // (or the clear button handing focus back) shouldn't pop the list.
        onClick={() => setOpen(true)}
        onBlur={close}
        onChange={e => { setQuery(e.target.value); setActive(0); setOpen(true); }}
        onKeyDown={onKeyDown}
        className={clsx(
          'w-48 bg-card border border-border rounded-btn pl-2.5 pr-7 py-1 text-[11px] text-ink placeholder:text-ink-hint',
          'focus:outline-none focus:border-focus transition-colors',
          selected && !open && 'font-medium',
        )}
      />
      {selected && !open ? (
        <button
          type="button"
          onClick={() => { onChange(null); inputRef.current?.focus(); }}
          aria-label="Clear machine filter"
          title="Show all machines"
          className="absolute right-1 top-1/2 -translate-y-1/2 w-5 h-5 flex items-center justify-center rounded-btn text-ink-hint hover:text-ink hover:bg-card-active focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
        >
          <span aria-hidden className="text-[13px] leading-none">×</span>
        </button>
      ) : (
        <svg aria-hidden viewBox="0 0 10 6" className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 w-2 h-1.5 text-ink-hint">
          <path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )}
      {open && (
        <ul
          id={listId}
          role="listbox"
          aria-label="Machines"
          // A click on the list's scrollbar would blur the input and close the list.
          onMouseDown={e => e.preventDefault()}
          className="absolute right-0 z-30 mt-1 w-56 max-h-64 overflow-y-auto rounded-btn border border-border bg-card py-1 shadow-lg"
        >
          {items.length === 0 ? (
            <li role="presentation" className="px-3 py-1.5 text-body-sm text-ink-hint">No machine matches</li>
          ) : items.map((o, i) => {
            const isSelected = (o?.id ?? null) === value;
            return (
              <li
                key={o?.id ?? '\u0000all'}
                id={optId(i)}
                role="option"
                aria-selected={isSelected}
                // Keep focus in the input, so the blur doesn't close the list before the click.
                onMouseDown={e => e.preventDefault()}
                onClick={() => choose(o)}
                onMouseEnter={() => setActive(i)}
                className={clsx(
                  'flex items-center gap-2 px-3 py-1.5 text-body-sm cursor-pointer',
                  i === activeIdx ? 'bg-card-active text-ink' : 'text-ink-label',
                  isSelected && 'font-semibold',
                )}
              >
                <span className="min-w-0 truncate">{o ? o.name : 'All machines'}</span>
                {isSelected && <span aria-hidden className="ml-auto text-[10px] text-ink-hint">✓</span>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
