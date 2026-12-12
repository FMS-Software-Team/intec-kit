import { Copy } from 'lucide-react';
import { copyText } from '../lib/format';
import { cn } from '../lib/cn';
import { useToast } from './ui/toast';

interface ModelRefProps {
  /** The full model ref: the tooltip, and what the copy button puts on the clipboard. */
  value: string;
  /** Text rendered in the row; the full value still lives in `title`. */
  display?: string;
  className?: string;
  /** Off inside another button, where a nested button would be invalid markup. */
  copyable?: boolean;
}

/** A truncated model ref that keeps the full value one hover or one click away. */
export function ModelRef({ value, display, className, copyable = true }: ModelRefProps) {
  const toast = useToast();
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1">
      <span className={cn('truncate', className)} title={value}>
        {display ?? value}
      </span>
      {copyable ? (
        <button
          type="button"
          title={`Chép model ${value}`}
          aria-label={`Chép model ${value}`}
          onClick={(event) => {
            event.stopPropagation();
            copyText(value)
              .then(() => toast.push(`Đã chép model ${value}`, 'info'))
              .catch((error: unknown) =>
                toast.push(error instanceof Error ? error.message : 'Không chép được', 'error'),
              );
          }}
          onKeyDown={(event) => event.stopPropagation()}
          className="shrink-0 cursor-pointer rounded p-0.5 text-ink-faint transition-colors hover:text-accent focus-visible:text-accent"
        >
          <Copy size={10} />
        </button>
      ) : null}
    </span>
  );
}
