import { cva, type VariantProps } from 'class-variance-authority';
import type { HTMLAttributes } from 'react';
import { cn } from '../../lib/cn';

const badge = cva(
  'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium leading-tight tabular-nums',
  {
    variants: {
      tone: {
        neutral: 'border-line bg-sunken text-ink-dim',
        accent: 'border-accent/40 bg-accent/12 text-accent',
        attention: 'border-attention/40 bg-attention/12 text-attention',
        progress: 'border-progress/40 bg-progress/12 text-progress',
        danger: 'border-danger/40 bg-danger/12 text-danger',
      },
    },
    defaultVariants: { tone: 'neutral' },
  },
);

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement>, VariantProps<typeof badge> {}

export function Badge({ className, tone, ...props }: BadgeProps) {
  return <span className={cn(badge({ tone }), className)} {...props} />;
}
