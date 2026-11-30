import type { HTMLAttributes } from 'react';
import { cn } from '../../lib/cn';

export function Badge({ className, ...props }: HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded border border-line px-1.5 py-0.5 text-[11px] leading-none text-ink-dim',
        className,
      )}
      {...props}
    />
  );
}