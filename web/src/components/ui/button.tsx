import { cva, type VariantProps } from 'class-variance-authority';
import type { ButtonHTMLAttributes } from 'react';
import { cn } from '../../lib/cn';

const button = cva(
  'inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-md border font-medium whitespace-nowrap transition-[color,background-color,border-color,transform] duration-150 active:scale-[0.98] disabled:pointer-events-none disabled:opacity-45',
  {
    variants: {
      variant: {
        default: 'border-line-strong bg-panel-2 text-ink hover:border-ink-faint hover:bg-panel-2/85',
        primary: 'border-transparent bg-accent font-semibold text-on-accent hover:bg-accent/90',
        danger: 'border-danger/45 bg-danger/12 text-danger hover:bg-danger/22',
        ghost: 'border-transparent bg-transparent text-ink-dim hover:bg-panel-2 hover:text-ink',
      },
      size: {
        sm: 'h-[var(--control-h-sm)] px-3 text-xs',
        md: 'h-[var(--control-h)] px-3.5 text-[13px]',
        icon: 'size-[var(--control-h-sm)] p-0',
      },
    },
    defaultVariants: { variant: 'default', size: 'md' },
  },
);

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement>, VariantProps<typeof button> {}

export function Button({ className, variant, size, type = 'button', ...props }: ButtonProps) {
  return <button type={type} className={cn(button({ variant, size }), className)} {...props} />;
}
