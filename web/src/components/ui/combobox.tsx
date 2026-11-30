import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronsUpDown, Search } from 'lucide-react';
import { cn } from '../../lib/cn';

export interface ComboboxOption {
  value: string;
  label: string;
  hint?: string;
}

interface ComboboxProps {
  value: string | null;
  options: ComboboxOption[];
  onChange: (value: string | null) => void;
  placeholder?: string;
  emptyLabel?: string;
}

/**
 * Searchable picker for the model list. The catalogue has hundreds of rows, so typing
 * filters on both `provider/id` and the bare id.
 */
export function Combobox({ value, options, onChange, placeholder = 'Chọn model', emptyLabel = 'Không có model nào khớp' }: ComboboxProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent): void => {
      if (box.current && !box.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    search.current?.focus();
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  const selected = options.find((option) => option.value === value) ?? null;
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const list = needle
      ? options.filter((option) => option.value.toLowerCase().includes(needle) || option.label.toLowerCase().includes(needle))
      : options;
    return list.slice(0, 200);
  }, [options, query]);

  return (
    <div ref={box} className="relative">
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((was) => !was)}
        className="flex h-8 w-full items-center justify-between gap-2 rounded-md border border-line bg-canvas px-2.5 text-left text-[13px] hover:border-line-strong"
      >
        <span className={cn('truncate font-mono text-xs', selected ? 'text-ink' : 'text-ink-faint')}>
          {selected ? selected.value : placeholder}
        </span>
        <ChevronsUpDown size={13} className="shrink-0 text-ink-faint" />
      </button>
      {open ? (
        <div className="absolute left-0 right-0 top-9 z-20 rounded-md border border-line-strong bg-panel shadow-xl">
          <div className="flex items-center gap-2 border-b border-line px-2">
            <Search size={13} className="text-ink-faint" />
            <input
              ref={search}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') setOpen(false);
              }}
              placeholder="Tìm theo provider hoặc tên model"
              className="h-8 flex-1 bg-transparent text-xs text-ink placeholder:text-ink-faint focus:outline-none"
            />
          </div>
          <ul className="max-h-64 overflow-y-auto py-1">
            <li>
              <button
                type="button"
                onClick={() => {
                  onChange(null);
                  setOpen(false);
                  setQuery('');
                }}
                className="flex w-full items-center justify-between px-2.5 py-1.5 text-left text-xs text-ink-dim hover:bg-panel-2"
              >
                <span>Mặc định của agent</span>
                {value === null ? <Check size={13} className="text-accent" /> : null}
              </button>
            </li>
            {filtered.map((option) => (
              <li key={option.value}>
                <button
                  type="button"
                  onClick={() => {
                    onChange(option.value);
                    setOpen(false);
                    setQuery('');
                  }}
                  className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left hover:bg-panel-2"
                >
                  <span className="min-w-0">
                    <span className="block truncate font-mono text-xs text-ink">{option.value}</span>
                    {option.hint ? <span className="block text-[11px] text-ink-faint">{option.hint}</span> : null}
                  </span>
                  {option.value === value ? <Check size={13} className="shrink-0 text-accent" /> : null}
                </button>
              </li>
            ))}
            {filtered.length === 0 ? <li className="px-2.5 py-2 text-xs text-ink-faint">{emptyLabel}</li> : null}
          </ul>
        </div>
      ) : null}
    </div>
  );
}