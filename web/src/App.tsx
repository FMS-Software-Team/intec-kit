import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  FolderGit2, LayoutDashboard, ListTodo, PlugZap, RefreshCw, Settings2, WifiOff,
} from 'lucide-react';
import { api, ApiError, openEvents } from './lib/api';
import { cn } from './lib/cn';
import { relative } from './lib/format';
import type { Snapshot, TodoView } from './lib/types';
import { Badge } from './components/ui/badge';
import { Button } from './components/ui/button';
import { AddProjectDialog } from './components/add-project-dialog';
import { TodoDrawer } from './components/todo-drawer';
import { OverviewPage } from './pages/overview';
import { TodosPage } from './pages/todos';
import { ProjectsPage } from './pages/projects';
import { SettingsPage } from './pages/settings';

type Page = 'overview' | 'todos' | 'projects' | 'settings';

const NAV: { value: Page; label: string; icon: typeof LayoutDashboard }[] = [
  { value: 'overview', label: 'Cần bạn xử lý', icon: LayoutDashboard },
  { value: 'todos', label: 'Todos', icon: ListTodo },
  { value: 'projects', label: 'Dự án', icon: FolderGit2 },
  { value: 'settings', label: 'Cài đặt', icon: Settings2 },
];

export default function App() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [page, setPage] = useState<Page>('overview');
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<number | null>(null);
  const [adding, setAdding] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const load = useCallback(async () => {
    try {
      setSnapshot(await api.state());
      setError(null);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => openEvents((next) => setSnapshot(next), setConnected), []);

  // Tick every second so "cập nhật x giây trước" stays honest without new data.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const openTodo: TodoView | null = useMemo(
    () => (openId === null ? null : snapshot?.todos.find((todo) => todo.id === openId) ?? null),
    [openId, snapshot],
  );

  const counts = useMemo(() => {
    const todos = snapshot?.todos ?? [];
    return {
      attention: todos.filter((todo) => todo.state === 'done' || todo.state === 'failed').length,
      running: todos.filter((todo) => todo.state === 'running' || todo.state === 'dispatching').length,
    };
  }, [snapshot]);

  if (!api.hasToken) {
    return (
      <Centered>
        <h1 className="text-sm font-semibold">Thiếu token</h1>
        <p className="mt-2 text-xs text-ink-dim">
          Mở đúng URL mà <code className="font-mono">intec web</code> in ra; token nằm trong query string.
        </p>
      </Centered>
    );
  }

  if (!snapshot) {
    return (
      <Centered>
        <p className="text-xs text-ink-dim">{error ?? 'Đang tải trạng thái…'}</p>
        {error ? (
          <Button className="mt-3" size="sm" onClick={() => void load()}>
            <RefreshCw size={13} /> Thử lại
          </Button>
        ) : null}
      </Centered>
    );
  }

  return (
    <div className="flex h-full">
      <aside className="flex w-56 shrink-0 flex-col border-r border-line bg-panel">
        <div className="flex items-center gap-2 border-b border-line px-3 py-3">
          <PlugZap size={15} className="text-accent" />
          <div className="min-w-0">
            <div className="truncate text-[13px] font-semibold tracking-tight">intec web</div>
            <div className="text-[11px] text-ink-faint">127.0.0.1 · cục bộ</div>
          </div>
        </div>
        <nav className="flex-1 space-y-0.5 p-2">
          {NAV.map((item) => {
            const active = page === item.value;
            return (
              <button
                key={item.value}
                type="button"
                aria-current={active ? 'page' : undefined}
                onClick={() => setPage(item.value)}
                className={cn(
                  'flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[13px] transition-colors',
                  active ? 'bg-panel-2 text-ink ring-1 ring-line-strong' : 'text-ink-dim hover:bg-panel-2/60 hover:text-ink',
                )}
              >
                <item.icon size={14} className={active ? 'text-accent' : 'text-ink-faint'} />
                <span className="flex-1 truncate">{item.label}</span>
                {item.value === 'overview' && counts.attention > 0 ? (
                  <Badge className="border-attention/40 text-attention">{counts.attention}</Badge>
                ) : null}
                {item.value === 'todos' && counts.running > 0 ? (
                  <Badge className="border-progress/40 text-progress">{counts.running}</Badge>
                ) : null}
              </button>
            );
          })}
        </nav>
        <div className="border-t border-line px-3 py-2 text-[11px] text-ink-faint">
          <div className="flex items-center gap-1.5">
            <span className={cn('size-1.5 rounded-full', connected ? 'bg-accent' : 'bg-attention pulse-dot')} />
            {connected ? 'realtime' : 'đang kết nối lại…'}
          </div>
          <div className="mt-1" title={snapshot.generatedAt}>
            cập nhật {relative(snapshot.generatedAt, now)}
          </div>
          <div className="mt-1">runner: {snapshot.settings.runner}</div>
        </div>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col">
        {connected ? null : (
          <div className="flex items-center gap-2 border-b border-attention/40 bg-attention/10 px-4 py-1.5 text-xs text-attention">
            <WifiOff size={13} /> Mất kết nối realtime — dashboard tự thử lại mỗi 2 giây.
            <Button size="sm" variant="ghost" className="ml-auto" onClick={() => void load()}>
              <RefreshCw size={12} /> Tải lại
            </Button>
          </div>
        )}
        {error ? (
          <div className="border-b border-danger/40 bg-danger/10 px-4 py-1.5 text-xs text-danger">{error}</div>
        ) : null}

        <header className="flex items-center justify-between gap-3 border-b border-line px-4 py-2.5">
          <div>
            <h1 className="text-[13px] font-semibold tracking-tight">
              {NAV.find((item) => item.value === page)?.label}
            </h1>
            <p className="text-[11px] text-ink-faint">
              {snapshot.todos.length} todo · {snapshot.projects.length} dự án · slots{' '}
              {snapshot.todos.filter((todo) => todo.state === 'running' || todo.state === 'dispatching').length}/
              {snapshot.settings.maxParallel}
            </p>
          </div>
          <Button size="sm" variant="ghost" onClick={() => void load()}>
            <RefreshCw size={12} /> Làm mới
          </Button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
          {page === 'overview' ? <OverviewPage snapshot={snapshot} onOpen={(todo) => setOpenId(todo.id)} /> : null}
          {page === 'todos' ? <TodosPage snapshot={snapshot} onOpen={(todo) => setOpenId(todo.id)} /> : null}
          {page === 'projects' ? (
            <ProjectsPage snapshot={snapshot} onAdd={() => setAdding(true)} onChanged={() => void load()} />
          ) : null}
          {page === 'settings' ? <SettingsPage snapshot={snapshot} onSaved={() => void load()} /> : null}
        </div>
      </main>

      <TodoDrawer todo={openTodo} todos={snapshot.todos} onClose={() => setOpenId(null)} onRefresh={() => void load()} />
      <AddProjectDialog
        open={adding}
        suggestions={snapshot.suggestions}
        taken={snapshot.projects.map((project) => project.name)}
        onClose={() => setAdding(false)}
        onAdded={() => {
          setPage('projects');
          void load();
        }}
      />
    </div>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="flex h-full items-center justify-center px-6 text-center"><div className="max-w-sm">{children}</div></div>;
}
