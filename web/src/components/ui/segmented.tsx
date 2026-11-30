import { cn } from '../../lib/cn';

interface SegmentedProps<T extends string> {
  value: T | null;
  options: { value: T; label: string; hint?: string }[];
  onChange: (value: T) => void;
  ariaLabel?: string;
  className?: string;
}

/** Accessible radio group where every option carries a visible label. */
export function Segmented<T extends string>({ value, options, onChange, ariaLabel, className }: SegmentedProps<T>) {
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className={cn('inline-flex flex-wrap gap-0.5 rounded-md border border-line bg-sunken p-1', className)}
    >
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={active}
            title={option.hint}
            onClick={() => onChange(option.value)}
            className={cn(
              'min-h-[28px] cursor-pointer rounded-[5px] px-3 py-1 text-xs font-medium transition-[color,background-color] duration-150',
              active ? 'bg-panel-2 text-ink ring-1 ring-line-strong' : 'text-ink-dim hover:text-ink',
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
