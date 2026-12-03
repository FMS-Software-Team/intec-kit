import { cn } from '../../lib/cn';

interface SwitchProps {
  id?: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  /** Accessible name; the visible word stays "Đang bật" / "Đang tắt". */
  label: string;
  disabled?: boolean;
}

/** An on/off control that states its current value in words, not by colour alone. */
export function Switch({ id, checked, onChange, label, disabled = false }: SwitchProps) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        'inline-flex min-h-[28px] cursor-pointer items-center gap-2 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors',
        checked
          ? 'border-accent/45 bg-accent/12 text-accent'
          : 'border-line bg-panel-2 text-ink-dim hover:text-ink',
        disabled && 'pointer-events-none opacity-45',
      )}
    >
      <span
        aria-hidden
        className={cn(
          'relative inline-block h-4 w-7 shrink-0 rounded-full transition-colors',
          checked ? 'bg-accent/70' : 'bg-line-strong',
        )}
      >
        <span
          className={cn(
            'absolute top-0.5 size-3 rounded-full bg-panel transition-[left] duration-150',
            checked ? 'left-3.5' : 'left-0.5',
          )}
        />
      </span>
      {checked ? 'Đang bật' : 'Đang tắt'}
    </button>
  );
}
