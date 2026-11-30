import type { InputHTMLAttributes } from 'react';
import { cn } from '../../lib/cn';

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  invalid?: boolean;
}

export function Input({ className, invalid, ...props }: InputProps) {
  return (
    <input
      aria-invalid={invalid || undefined}
      className={cn(
        'h-[var(--control-h)] w-full rounded-md border bg-sunken px-3 text-[13px] text-ink placeholder:text-ink-faint',
        'transition-[border-color,box-shadow] duration-150 focus:outline-none',
        invalid
          ? 'border-danger/70 focus:border-danger focus:ring-3 focus:ring-danger/20'
          : 'border-line-strong focus:border-accent focus:ring-3 focus:ring-accent/20',
        className,
      )}
      {...props}
    />
  );
}
