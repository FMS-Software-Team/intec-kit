import { cn } from '../../lib/cn';

interface SegmentedProps<T extends string> {
  value: T | null;
  options: { value: T; label: string; hint?: string }[];
  onChange: (value: T) => void;
  className?: string;
}

/** A small radio group: each option is a visible word, not only a colour. */
export function Segmented<T extends string>({ value, options, onChange, className }: SegmentedProps<T>) {
  return (
    <div className={cn('inline-flex rounded-md border border-line bg-canvas p-0.5', className)}>
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            title={option.hint}
            onClick={() => onChange(option.value)}
            className={cn(
              'rounded px-2.5 py-1 text-xs transition-colors',
              active ? 'bg-panel-2 text-ink shadow-sm ring-1 ring-line-strong' : 'text-ink-dim hover:text-ink',
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}