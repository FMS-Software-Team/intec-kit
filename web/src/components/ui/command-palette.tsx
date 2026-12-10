import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, Copy, FolderGit2, Layers, LayoutDashboard, ListTodo, Plus, RefreshCw, Search, Settings2, TerminalSquare,
} from 'lucide-react';
import { cn } from '../../lib/cn';
import type { Snapshot } from '../../lib/types';

export type NavPage = 'overview' | 'todos' | 'queue' | 'capacity' | 'projects' | 'settings';

interface PaletteAction {
  id: string;
  group: 'Điều hướng' | 'Thao tác nhanh' | 'Todos' | 'Dự án';
  label: string;
  hint?: string;
  shortcut?: string;
  icon: typeof LayoutDashboard;
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  snapshot: Snapshot;
  onNavigate: (page: NavPage) => void;
  onOpenTodo: (id: number) => void;
  onAddProject: () => void;
  onRefresh: () => void;
  onCopyMarkdown: () => void;
}

export function CommandPalette({
  open,
  onClose,
  snapshot,
  onNavigate,
  onOpenTodo,
  onAddProject,
  onRefresh,
  onCopyMarkdown,
}: CommandPaletteProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      setQuery('');
      setActive(0);
      el.showModal();
      requestAnimationFrame(() => inputRef.current?.focus());
    } else if (!open && el.open) {
      el.close();
    }
  }, [open]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onCancel = (event: Event): void => {
      event.preventDefault();
      onClose();
    };
    el.addEventListener('cancel', onCancel);
    return () => el.removeEventListener('cancel', onCancel);
  }, [onClose]);

  const actions = useMemo<PaletteAction[]>(() => {
    const base: PaletteAction[] = [
      {
        id: 'nav-overview',
        group: 'Điều hướng',
        label: 'Cần bạn xử lý',
        hint: 'Tổng quan cảnh báo và agent đang chạy',
        icon: LayoutDashboard,
        run: () => onNavigate('overview'),
      },
      {
        id: 'nav-todos',
        group: 'Điều hướng',
        label: 'Danh sách Todos',
        hint: `${snapshot.todos.length} todo trong hàng đợi`,
        icon: ListTodo,
        run: () => onNavigate('todos'),
      },
      {
        id: 'nav-queue',
        group: 'Điều hướng',
        label: 'Hàng đợi & Slot',
        hint: 'Thứ tự FIFO, ETA, tạm dừng và độ ưu tiên',
        icon: Layers,
        run: () => onNavigate('queue'),
      },
      {
        id: 'nav-capacity',
        group: 'Điều hướng',
        label: 'Tài nguyên & Capacity',
        hint: 'Slice RAM, Docker disk, container stats và agent budget',
        icon: Activity,
        run: () => onNavigate('capacity'),
      },
      {
        id: 'nav-projects',
        group: 'Điều hướng',
        label: 'Dự án Orca',
        hint: `${snapshot.projects.length} dự án đã đăng ký`,
        icon: FolderGit2,
        run: () => onNavigate('projects'),
      },
      {
        id: 'nav-settings',
        group: 'Điều hướng',
        label: 'Cài đặt model mặc định',
        hint: snapshot.settings.defaults.model ?? 'Chưa cấu hình model',
        icon: Settings2,
        run: () => onNavigate('settings'),
      },
      {
        id: 'act-add-project',
        group: 'Thao tác nhanh',
        label: 'Thêm dự án mới',
        hint: 'Đăng ký repo từ Orca hoặc đường dẫn cục bộ',
        icon: Plus,
        run: onAddProject,
      },
      {
        id: 'act-copy-md',
        group: 'Thao tác nhanh',
        label: 'Sao chép snapshot Markdown',
        hint: 'Xuất trạng thái queue và cấu hình cho AI hoặc báo cáo',
        icon: Copy,
        run: onCopyMarkdown,
      },
      {
        id: 'act-refresh',
        group: 'Thao tác nhanh',
        label: 'Làm mới trạng thái ngay',
        icon: RefreshCw,
        run: onRefresh,
      },
    ];

    const todoItems: PaletteAction[] = snapshot.todos.slice(0, 40).map((todo) => {
      // The todo's own snapshot is null on a fresh queue; the resolved runner still names a model.
      const model = todo.run?.model ?? todo.runner?.model ?? todo.model;
      return {
        id: `todo-${todo.id}`,
        group: 'Todos',
        label: `#${todo.id} ${todo.name}`,
        hint: `${todo.projects.join(', ')} · ${todo.state}${model ? ` · ${model}` : ''}`,
        icon: TerminalSquare,
        run: () => onOpenTodo(todo.id),
      };
    });

    const projectItems: PaletteAction[] = snapshot.projects.map((p) => ({
      id: `proj-${p.name}`,
      group: 'Dự án',
      label: p.name,
      hint: p.cwd,
      icon: FolderGit2,
      run: () => onNavigate('projects'),
    }));

    return [...base, ...todoItems, ...projectItems];
  }, [snapshot, onNavigate, onOpenTodo, onAddProject, onCopyMarkdown, onRefresh]);

  const filtered = useMemo(() => {
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!tokens.length) return actions.slice(0, 14);
    return actions
      .filter((item) => {
        const hay = `${item.group} ${item.label} ${item.hint ?? ''}`.toLowerCase();
        return tokens.every((t) => hay.includes(t));
      })
      .slice(0, 16);
  }, [actions, query]);

  useEffect(() => {
    setActive(0);
  }, [query]);

  function execute(item: PaletteAction): void {
    onClose();
    item.run();
  }

  return (
    <dialog
      ref={ref}
      aria-label="Tìm nhanh và chạy lệnh"
      className="fixed inset-0 m-0 h-full max-h-none w-full max-w-none bg-transparent"
      onClick={(event) => {
        if (event.target === ref.current) onClose();
      }}
    >
      <div
        className="dialog-center mx-auto mt-[14vh] flex w-[min(600px,94vw)] flex-col overflow-hidden rounded-[10px] border border-line-strong bg-panel text-ink shadow-[var(--shadow-overlay)]"
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            onClose();
            return;
          }
          if (filtered.length === 0) return;
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            setActive((prev) => (prev + 1) % filtered.length);
          } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            setActive((prev) => (prev - 1 + filtered.length) % filtered.length);
          } else if (event.key === 'Enter') {
            event.preventDefault();
            const item = filtered[active];
            if (item) execute(item);
          }
        }}
      >
        <div className="flex items-center gap-2.5 border-b border-line px-3.5 focus-within:border-accent/60">
          <Search size={15} className="shrink-0 text-ink-faint" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Tìm trang, todo (#id, tên), dự án hoặc lệnh..."
            className="h-11 min-w-0 flex-1 bg-transparent text-[13px] text-ink placeholder:text-ink-faint focus:outline-none focus-visible:outline-none"
          />
          <kbd className="rounded border border-line bg-sunken px-1.5 py-0.5 font-mono text-[11px] text-ink-faint">
            ESC
          </kbd>
        </div>

        <ul className="max-h-[min(22rem,55dvh)] overflow-y-auto py-1.5">
          {filtered.length === 0 ? (
            <li className="px-4 py-6 text-center text-xs text-ink-faint">Không tìm thấy kết quả cho "{query}"</li>
          ) : (
            filtered.map((item, idx) => {
              const Icon = item.icon;
              const isSelected = idx === active;
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    onMouseEnter={() => setActive(idx)}
                    onClick={() => execute(item)}
                    className={cn(
                      'flex w-full cursor-pointer items-center gap-3 px-3.5 py-2 text-left transition-colors',
                      isSelected ? 'bg-panel-2 text-ink' : 'text-ink-dim hover:bg-panel-2/60',
                    )}
                  >
                    <Icon size={15} className={isSelected ? 'shrink-0 text-accent' : 'shrink-0 text-ink-faint'} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] font-medium text-ink">{item.label}</span>
                      {item.hint ? <span className="block truncate text-[11px] text-ink-faint">{item.hint}</span> : null}
                    </span>
                    <span className="shrink-0 rounded border border-line bg-sunken px-1.5 py-0.5 text-[10px] text-ink-faint">
                      {item.group}
                    </span>
                  </button>
                </li>
              );
            })
          )}
        </ul>
      </div>
    </dialog>
  );
}
