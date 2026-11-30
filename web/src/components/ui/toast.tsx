import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, CheckCircle2, Info, X } from 'lucide-react';
import { cn } from '../../lib/cn';

type ToastTone = 'success' | 'error' | 'info';

interface ToastItem {
  id: number;
  message: string;
  tone: ToastTone;
}

interface ToastContextValue {
  push: (message: string, tone?: ToastTone) => void;
}

const ToastContext = createContext<ToastContextValue>({ push: () => {} });

export function useToast(): ToastContextValue {
  return useContext(ToastContext);
}

const ICONS: Record<ToastTone, typeof CheckCircle2> = {
  success: CheckCircle2,
  error: AlertTriangle,
  info: Info,
};

const TONE_STYLES: Record<ToastTone, string> = {
  success: 'border-accent/45 bg-panel text-ink',
  error: 'border-danger/50 bg-panel text-danger',
  info: 'border-line-strong bg-panel text-ink',
};

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const seq = useRef(0);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());

  const dismiss = useCallback((id: number) => {
    const t = timers.current.get(id);
    if (t) {
      clearTimeout(t);
      timers.current.delete(id);
    }
    setItems((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const schedule = useCallback(
    (id: number) => {
      const existing = timers.current.get(id);
      if (existing) clearTimeout(existing);
      const t = setTimeout(() => dismiss(id), 4500);
      timers.current.set(id, t);
    },
    [dismiss],
  );

  const push = useCallback(
    (message: string, tone: ToastTone = 'success') => {
      const id = ++seq.current;
      setItems((prev) => [...prev.slice(-2), { id, message, tone }]);
      schedule(id);
    },
    [schedule],
  );

  return (
    <ToastContext.Provider value={{ push }}>
      {children}
      <div
        role="status"
        aria-live="polite"
        className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-[min(360px,calc(100vw-2rem))] flex-col gap-2 max-sm:left-4 max-sm:right-4 max-sm:w-auto"
      >
        {items.map((item) => {
          const Icon = ICONS[item.tone];
          return (
            <div
              key={item.id}
              onMouseEnter={() => {
                const t = timers.current.get(item.id);
                if (t) clearTimeout(t);
              }}
              onMouseLeave={() => schedule(item.id)}
              className={cn(
                'pointer-events-auto flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-xs shadow-[var(--shadow-overlay)]',
                TONE_STYLES[item.tone],
              )}
            >
              <Icon
                size={15}
                className={cn('mt-0.5 shrink-0', item.tone === 'success' ? 'text-accent' : item.tone === 'error' ? 'text-danger' : 'text-progress')}
              />
              <span className="min-w-0 flex-1 text-ink">{item.message}</span>
              <button
                type="button"
                aria-label="Đóng thông báo"
                onClick={() => dismiss(item.id)}
                className="cursor-pointer rounded p-0.5 text-ink-faint hover:text-ink"
              >
                <X size={13} />
              </button>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}
