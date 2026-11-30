import { cva, type VariantProps } from 'class-variance-authority';
import type { ButtonHTMLAttributes } from 'react';
import { cn } from '../../lib/cn';

const button = cva(
  'inline-flex items-center justify-center gap-1.5 rounded-md border font-medium transition-colors disabled:pointer-events-none disabled:opacity-45',
  {
    variants: {
      variant: {
        default: 'border-line-strong bg-panel-2 text-ink hover:border-accent/60 hover:text-accent',
        primary: 'border-accent/40 bg-accent/15 text-accent hover:bg-accent/25',
        danger: 'border-danger/40 bg-danger/10 text-danger hover:bg-danger/20',
        ghost: 'border-transparent bg-transparent text-ink-dim hover:bg-panel-2 hover:text-ink',
      },
      size: {
        sm: 'h-7 px-2.5 text-xs',
        md: 'h-8 px-3 text-[13px]',
        icon: 'size-7',
      },
    },
    defaultVariants: { variant: 'default', size: 'md' },
  },
);

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement>, VariantProps<typeof button> {}

export function Button({ className, variant, size, type = 'button', ...props }: ButtonProps) {
  return <button type={type} className={cn(button({ variant, size }), className)} {...props} />;
}