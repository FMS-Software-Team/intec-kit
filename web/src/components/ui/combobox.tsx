import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Check, ChevronsUpDown, Search, X } from 'lucide-react';
import { cn } from '../../lib/cn';

export interface ComboboxOption {
  value: string;
  label: string;
  provider?: string;
  hint?: string;
}

interface ComboboxProps {
  id?: string;
  value: string | null;
  options: ComboboxOption[];
  onChange: (value: string | null) => void;
  placeholder?: string;
  emptyLabel?: string;
  clearLabel?: string;
  allowClear?: boolean;
  loading?: boolean;
  ariaDescribedBy?: string;
}

const MAX_RENDERED = 150;

/**
 * Searchable picker for large model catalogues (600+ rows). Supports multi-token
 * filtering, provider quick chips, full keyboard navigation, and clear-to-null.
 */
export function Combobox({
  id,
  value,
  options,
  onChange,
  placeholder = 'Chọn model mặc định',
  emptyLabel = 'Không có model nào khớp',
  clearLabel = 'Chưa cấu hình (chặn chạy agent)',
  allowClear = true,
  loading = false,
  ariaDescribedBy,
}: ComboboxProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [providerFilter, setProviderFilter] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const listboxId = useId();

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent): void => {
      if (box.current && !box.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    const raf = requestAnimationFrame(() => search.current?.focus());
    return () => {
      document.removeEventListener('mousedown', onDown);
      cancelAnimationFrame(raf);
    };
  }, [open]);

  const providers = useMemo(() => {
    const counts = new Map<string, number>();
    for (const option of options) {
      const p = option.provider ?? option.value.split('/')[0];
      if (p) counts.set(p, (counts.get(p) ?? 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 6);
  }, [options]);

  const selected = useMemo(() => options.find((option) => option.value === value) ?? null, [options, value]);

  const matching = useMemo(() => {
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const byProvider = providerFilter
      ? options.filter((o) => (o.provider ?? o.value.split('/')[0]) === providerFilter)
      : options;
    const list = tokens.length
      ? byProvider.filter((option) => {
          const hay = `${option.value} ${option.label} ${option.hint ?? ''}`.toLowerCase();
          return tokens.every((token) => hay.includes(token));
        })
      : byProvider;
    const sliced = list.slice(0, MAX_RENDERED);
    if (selected && list.includes(selected) && !sliced.includes(selected)) {
      return { sliced: [selected, ...sliced.slice(0, MAX_RENDERED - 1)], total: list.length };
    }
    return { sliced, total: list.length };
  }, [options, query, providerFilter, selected]);

  const sliced = matching.sliced;
  const totalMatched = matching.total;

  const flatRows: Array<{ kind: 'clear' } | { kind: 'option'; option: ComboboxOption }> = useMemo(() => {
    const rows: Array<{ kind: 'clear' } | { kind: 'option'; option: ComboboxOption }> = [];
    if (allowClear && !query.trim() && !providerFilter) {
      rows.push({ kind: 'clear' });
    }
    for (const option of sliced) rows.push({ kind: 'option', option });
    return rows;
  }, [allowClear, query, providerFilter, sliced]);

  useEffect(() => {
    if (!open) return;
    const currentIdx = flatRows.findIndex(
      (row) => (row.kind === 'clear' && value === null) || (row.kind === 'option' && row.option.value === value),
    );
    setActiveIndex(currentIdx >= 0 ? currentIdx : 0);
  }, [open, query, providerFilter, value, flatRows.length]);

  useEffect(() => {
    if (!open || !listRef.current) return;
    const activeEl = listRef.current.querySelector<HTMLElement>(`[data-row-idx="${activeIndex}"]`);
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, open]);

  function commit(next: string | null): void {
    onChange(next);
    setOpen(false);
    setQuery('');
    requestAnimationFrame(() => trigger.current?.focus());
  }

  function handleKeyDown(event: React.KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      setOpen(false);
      requestAnimationFrame(() => trigger.current?.focus());
      return;
    }
    if (flatRows.length === 0) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((idx) => (idx + 1) % flatRows.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((idx) => (idx - 1 + flatRows.length) % flatRows.length);
    } else if (event.key === 'Home') {
      event.preventDefault();
      setActiveIndex(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      setActiveIndex(flatRows.length - 1);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const row = flatRows[activeIndex];
      if (row) commit(row.kind === 'clear' ? null : row.option.value);
    }
  }

  const displayText = selected ? selected.value : value ?? (loading ? 'Đang tải danh sách model…' : placeholder);
  const missingFromList = Boolean(value && options.length > 0 && !selected);

  return (
    <div ref={box} className="relative">
      <div className="flex items-center gap-1.5">
        <button
          ref={trigger}
          id={id}
          type="button"
          role="combobox"
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={listboxId}
          aria-describedby={ariaDescribedBy}
          onClick={() => setOpen((was) => !was)}
          className={cn(
            'flex h-[var(--control-h)] min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 rounded-md border bg-sunken px-3 text-left text-[13px] transition-[border-color,box-shadow] duration-150',
            open ? 'border-accent ring-3 ring-accent/20' : 'border-line-strong hover:border-ink-faint',
          )}
        >
          <span className={cn('truncate font-mono text-xs', value ? 'text-ink' : 'text-ink-faint')}>
            {displayText}
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            {missingFromList ? (
              <span className="rounded bg-attention/15 px-1.5 py-0.5 text-[10px] font-medium text-attention">
                ngoài danh sách
              </span>
            ) : null}
            <ChevronsUpDown size={14} className="text-ink-faint" />
          </span>
        </button>
        {allowClear && value ? (
          <button
            type="button"
            aria-label="Xoá model đã chọn"
            title="Xoá model đã chọn"
            onClick={() => onChange(null)}
            className="inline-flex size-[var(--control-h)] shrink-0 cursor-pointer items-center justify-center rounded-md border border-line-strong bg-panel-2 text-ink-dim transition-colors hover:border-danger/50 hover:text-danger"
          >
            <X size={14} />
          </button>
        ) : null}
      </div>

      {open ? (
        <div
          className="absolute left-0 right-0 top-[calc(var(--control-h)+6px)] z-30 rounded-lg border border-line-strong bg-panel shadow-[var(--shadow-overlay)]"
          onKeyDown={handleKeyDown}
        >
          <div className="flex items-center gap-2 border-b border-line px-3 focus-within:border-accent/60">
            <Search size={14} className="shrink-0 text-ink-faint" />
            <input
              ref={search}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Gõ từ khoá (vd: litellm gpt 4.1, deepseek)..."
              aria-label="Tìm model"
              aria-activedescendant={flatRows[activeIndex] ? `${listboxId}-opt-${activeIndex}` : undefined}
              className="h-9 min-w-0 flex-1 bg-transparent text-xs text-ink placeholder:text-ink-faint focus:outline-none focus-visible:outline-none"
            />
            {query ? (
              <button
                type="button"
                aria-label="Xoá từ khoá tìm model"
                onClick={() => {
                  setQuery('');
                  search.current?.focus();
                }}
                className="cursor-pointer rounded p-1 text-ink-faint hover:text-ink"
              >
                <X size={13} />
              </button>
            ) : null}
          </div>

          {providers.length > 1 ? (
            <div className="flex flex-wrap gap-1 border-b border-line px-2.5 py-2">
              <button
                type="button"
                onClick={() => setProviderFilter(null)}
                className={cn(
                  'cursor-pointer rounded px-2 py-0.5 text-[11px] font-medium transition-colors',
                  providerFilter === null
                    ? 'bg-accent/18 text-accent ring-1 ring-accent/40'
                    : 'bg-sunken text-ink-dim hover:text-ink',
                )}
              >
                Tất cả ({options.length})
              </button>
              {providers.map(([provider, count]) => (
                <button
                  key={provider}
                  type="button"
                  onClick={() => setProviderFilter((curr) => (curr === provider ? null : provider))}
                  className={cn(
                    'cursor-pointer rounded px-2 py-0.5 font-mono text-[11px] transition-colors',
                    providerFilter === provider
                      ? 'bg-accent/18 text-accent ring-1 ring-accent/40'
                      : 'bg-sunken text-ink-dim hover:text-ink',
                  )}
                >
                  {provider} <span className="text-ink-faint">({count})</span>
                </button>
              ))}
            </div>
          ) : null}

          <ul
            ref={listRef}
            id={listboxId}
            role="listbox"
            className="max-h-[min(18rem,48dvh)] overflow-y-auto py-1"
          >
            {flatRows.map((row, idx) => {
              const isHighlighted = idx === activeIndex;
              if (row.kind === 'clear') {
                const isSelected = value === null;
                return (
                  <li key="__clear__" role="option" id={`${listboxId}-opt-${idx}`} aria-selected={isSelected}>
                    <button
                      type="button"
                      data-row-idx={idx}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={() => commit(null)}
                      className={cn(
                        'flex w-full cursor-pointer items-center justify-between px-3 py-2 text-left text-xs transition-colors',
                        isHighlighted ? 'bg-panel-2 text-ink' : 'text-ink-dim hover:bg-panel-2',
                      )}
                    >
                      <span>{clearLabel}</span>
                      {isSelected ? <Check size={14} className="shrink-0 text-accent" /> : null}
                    </button>
                  </li>
                );
              }
              const option = row.option;
              const isSelected = option.value === value;
              return (
                <li key={option.value} role="option" id={`${listboxId}-opt-${idx}`} aria-selected={isSelected}>
                  <button
                    type="button"
                    data-row-idx={idx}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => commit(option.value)}
                    className={cn(
                      'flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left transition-colors',
                      isHighlighted ? 'bg-panel-2' : 'hover:bg-panel-2/70',
                    )}
                  >
                    <span className="min-w-0">
                      <span className="block truncate font-mono text-xs text-ink">{option.value}</span>
                      {option.hint ? <span className="block truncate text-[11px] text-ink-faint">{option.hint}</span> : null}
                    </span>
                    {isSelected ? <Check size={14} className="shrink-0 text-accent" /> : null}
                  </button>
                </li>
              );
            })}
            {sliced.length === 0 ? (
              <li className="px-3 py-4 text-center text-xs text-ink-faint">
                {emptyLabel}
                {query || providerFilter ? (
                  <button
                    type="button"
                    onClick={() => {
                      setQuery('');
                      setProviderFilter(null);
                    }}
                    className="ml-2 cursor-pointer text-accent underline underline-offset-2"
                  >
                    Xoá bộ lọc
                  </button>
                ) : null}
              </li>
            ) : null}
          </ul>

          <div className="flex items-center justify-between border-t border-line px-3 py-1.5 text-[11px] text-ink-faint num">
            <span>
              Hiển thị {sliced.length} / {totalMatched} model
            </span>
            <span>↑↓ di chuyển · Enter chọn</span>
          </div>
        </div>
      ) : null}
    </div>
  );
}
