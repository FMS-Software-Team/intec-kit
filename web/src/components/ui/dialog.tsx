import { useEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { cn } from '../../lib/cn';
import { Button } from './button';

interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children: ReactNode;
  /** `right` slides a drawer, `center` is a normal confirm dialog. */
  side?: 'center' | 'right';
  footer?: ReactNode;
  width?: string;
}

/**
 * Native <dialog>, so focus trapping, Escape and the backdrop come from the browser
 * instead of another dependency.
 */
export function Dialog({ open, onClose, title, description, children, side = 'center', footer, width }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    if (open && !element.open) element.showModal();
    if (!open && element.open) element.close();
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
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onClose();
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
          'flex h-full flex-col border-line bg-panel text-ink shadow-2xl',
          side === 'right'
            ? 'ml-auto h-full max-h-none border-l'
            : 'mx-auto mt-[8vh] max-h-[80vh] rounded-lg border',
        )}
        style={{ width: width ?? (side === 'right' ? 'min(560px, 100vw)' : 'min(520px, 92vw)') }}
      >
        <header className="flex items-start justify-between gap-3 border-b border-line px-4 py-3">
          <div>
            <h2 className="text-sm font-semibold tracking-tight">{title}</h2>
            {description ? <p className="mt-0.5 text-xs text-ink-dim">{description}</p> : null}
          </div>
          <Button variant="ghost" size="icon" aria-label="Đóng" onClick={onClose}>
            <X size={14} />
          </Button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">{children}</div>
        {footer ? <footer className="flex items-center justify-end gap-2 border-t border-line px-4 py-3">{footer}</footer> : null}
      </div>
    </dialog>
  );
}