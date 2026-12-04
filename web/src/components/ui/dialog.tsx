import { useEffect, useId, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { cn } from '../../lib/cn';
import { Button } from './button';

interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children: ReactNode;
  /** `right` slides a drawer, `center` is a focused modal. */
  side?: 'center' | 'right';
  footer?: ReactNode;
  width?: string;
}

/**
 * Native <dialog> handles top-layer stacking, focus trapping, and Escape while keeping
 * closed dialogs out of layout and restoring trigger focus on close.
 */
export function Dialog({ open, onClose, title, description, children, side = 'center', footer, width }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const descId = useId();

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    if (open && !element.open) {
      previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      element.showModal();
    } else if (!open && element.open) {
      element.close();
      previousFocus.current?.focus();
    }
  }, [open]);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const onCancel = (event: Event): void => {
      event.preventDefault();
      onClose();
    };
    element.addEventListener('cancel', onCancel);
    return () => element.removeEventListener('cancel', onCancel);
  }, [onClose]);

  return (
    <dialog
      ref={ref}
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={description ? descId : undefined}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          onClose();
        }
      }}
      className={cn(
        'fixed inset-0 m-0 h-full max-h-none w-full max-w-none bg-transparent',
        side === 'right' ? 'ml-auto' : '',
      )}
      onClick={(event) => {
        if (event.target === ref.current) onClose();
      }}
    >
      <div
        className={cn(
          'flex flex-col border-line-strong bg-panel text-ink shadow-[var(--shadow-overlay)]',
          side === 'right'
            ? 'dialog-right ml-auto h-full max-h-none border-l'
            : 'dialog-center mx-auto mt-[8vh] max-h-[82vh] rounded-[10px] border',
        )}
        style={{ width: width ?? (side === 'right' ? 'min(560px, 100vw)' : 'min(540px, 94vw)') }}
      >
        <header className="flex items-start justify-between gap-3 border-b border-line px-4 py-3.5">
          <div className="min-w-0">
            <h2 id={titleId} className="truncate text-[15px] font-semibold tracking-tight text-ink">
              {title}
            </h2>
            {description ? (
              <p id={descId} className="mt-0.5 text-xs text-ink-dim">
                {description}
              </p>
            ) : null}
          </div>
          <Button variant="ghost" size="icon" aria-label="Đóng hộp thoại" onClick={onClose}>
            <X size={15} />
          </Button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">{children}</div>
        {footer ? (
          <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-line px-4 py-3">
            {footer}
          </footer>
        ) : null}
      </div>
    </dialog>
  );
}
