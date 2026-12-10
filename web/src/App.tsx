import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, AlertTriangle, Copy, FolderGit2, Layers, LayoutDashboard, ListTodo, Menu, PanelLeftClose, PanelLeftOpen,
  PlugZap, RefreshCw, Search, Settings2, WifiOff, X,
} from 'lucide-react';
import { api, ApiError, openEvents, type EventStream } from './lib/api';
import { cn } from './lib/cn';
import { countTodos } from './lib/dashboard';
import { copyText, relative } from './lib/format';
import type { CapacityPayload, QueuePayload, Snapshot, TodoSummaryItem, TodoView } from './lib/types';
import {
  readUrlState, writeUrlState, type SortDir, type TodoFilter, type TodoMode, type TodoSort, type ViewPage,
} from './lib/url-state';
import { Badge } from './components/ui/badge';
import { Button } from './components/ui/button';
import { CommandPalette } from './components/ui/command-palette';
import { DashboardSkeleton } from './components/ui/skeleton';
import { ToastProvider, useToast } from './components/ui/toast';
import { AddProjectDialog } from './components/add-project-dialog';
import { CapacityPanel } from './components/capacity-panel';
import { PwaInstallBanner } from './components/pwa-install-banner';
import { QueuePanel } from './components/queue-panel';
import { TodoDrawer } from './components/todo-drawer';
import { OverviewPage } from './pages/overview';
import { TodosPage } from './pages/todos';
import { ProjectsPage } from './pages/projects';
import { SettingsPage } from './pages/settings';

const NAV: { value: ViewPage; label: string; icon: typeof LayoutDashboard }[] = [
  { value: 'overview', label: 'Cần bạn xử lý', icon: LayoutDashboard },
  { value: 'todos', label: 'Todos', icon: ListTodo },
  { value: 'queue', label: 'Hàng đợi', icon: Layers },
  { value: 'capacity', label: 'Tài nguyên', icon: Activity },
  { value: 'projects', label: 'Dự án', icon: FolderGit2 },
  { value: 'settings', label: 'Cài đặt', icon: Settings2 },
];

const SIDEBAR_STORAGE_KEY = 'intec.web.sidebarCollapsed';

export default function App() {
  return (
    <ToastProvider>
      <Dashboard />
    </ToastProvider>
  );
}

function Dashboard() {
  const toast = useToast();
  const initialUrl = useMemo(() => readUrlState(), []);

  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [todoSummaries, setTodoSummaries] = useState<TodoSummaryItem[]>([]);
  const [queuePayload, setQueuePayload] = useState<QueuePayload | null>(null);
  const [capacityPayload, setCapacityPayload] = useState<CapacityPayload | null>(null);
  const [page, setPage] = useState<ViewPage>(initialUrl.view);
  const [todoMode, setTodoMode] = useState<TodoMode>(initialUrl.mode);
  const [todoFilter, setTodoFilter] = useState<TodoFilter>(initialUrl.filter);
  const [todoProject, setTodoProject] = useState<string>(initialUrl.project);
  const [todoQuery, setTodoQuery] = useState<string>(initialUrl.q);
  const [todoSort, setTodoSort] = useState<TodoSort>(initialUrl.sort);
  const [todoDir, setTodoDir] = useState<SortDir>(initialUrl.dir);
  const [openId, setOpenId] = useState<number | null>(initialUrl.todo);

  const [connected, setConnected] = useState(false);
  const [sseSettled, setSseSettled] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [addingProject, setAddingProject] = useState(false);
  const [initialRepoId, setInitialRepoId] = useState<string | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [now, setNow] = useState(() => Date.now());

  const loadAux = useCallback(async () => {
    const [todosRes, queueRes, capRes] = await Promise.allSettled([
      api.todos(),
      api.queue(),
      api.capacity(),
    ]);
    if (todosRes.status === 'fulfilled') setTodoSummaries(todosRes.value.items);
    if (queueRes.status === 'fulfilled') setQueuePayload(queueRes.value);
    if (capRes.status === 'fulfilled') setCapacityPayload(capRes.value);
  }, []);

  const load = useCallback(async () => {
    try {
      setSnapshot(await api.state());
      setError(null);
      void loadAux();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    }
  }, [loadAux]);

  useEffect(() => {
    void load();
  }, [load]);

  const streamRef = useRef<EventStream | null>(null);
  const lastProbeRef = useRef(0);

  /**
   * A stream error can mean the session was revoked by `intec web passwd`. Asking for state
   * makes the server answer 401, and `api.state` already redirects that to /login. The probe
   * is throttled so a flapping network does not hammer the server.
   */
  const probeSession = useCallback(() => {
    if (document.visibilityState === 'hidden') return;
    const at = Date.now();
    if (at - lastProbeRef.current < 5000) return;
    lastProbeRef.current = at;
    void load();
  }, [load]);

  useEffect(() => {
    const timer = setTimeout(() => setSseSettled(true), 2000);
    const stream = openEvents(
      (next) => {
        setSnapshot(next);
        void loadAux();
      },
      (isUp) => {
        setConnected(isUp);
        if (isUp) setSseSettled(true);
      },
      probeSession,
      (cap) => setCapacityPayload(cap),
    );
    streamRef.current = stream;
    return () => {
      clearTimeout(timer);
      stream.close();
      streamRef.current = null;
    };
  }, [probeSession, loadAux]);

  // iOS drops the EventSource while the app is in the background; coming back must resync
  // data and leave exactly one stream open.
  useEffect(() => {
    const resume = (): void => {
      if (document.visibilityState === 'hidden') return;
      void load();
      const stream = streamRef.current;
      if (stream && !stream.isOpen()) stream.reconnect();
    };
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') resume();
    };
    const onPageShow = (): void => resume();
    const onOnline = (): void => resume();
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('online', onOnline);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('online', onOnline);
    };
  }, [load]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const onPopState = (): void => {
      const next = readUrlState();
      setPage(next.view);
      setTodoMode(next.mode);
      setOpenId(next.todo);
      setTodoFilter(next.filter);
      setTodoProject(next.project);
      setTodoQuery(next.q);
      setTodoSort(next.sort);
      setTodoDir(next.dir);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPaletteOpen((was) => !was);
      } else if (event.key === 'Escape' && mobileNavOpen) {
        setMobileNavOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileNavOpen]);

  const navigate = useCallback((nextPage: ViewPage, opts?: { filter?: TodoFilter; project?: string; q?: string }) => {
    setPage(nextPage);
    setMobileNavOpen(false);
    const patch: Partial<{ view: ViewPage; filter: TodoFilter; project: string; q: string }> = { view: nextPage };
    if (opts?.filter !== undefined) {
      setTodoFilter(opts.filter);
      patch.filter = opts.filter;
    }
    if (opts?.project !== undefined) {
      setTodoProject(opts.project);
      patch.project = opts.project;
    }
    if (opts?.q !== undefined) {
      setTodoQuery(opts.q);
      patch.q = opts.q;
    }
    writeUrlState(patch);
  }, []);

  const rowFocusRef = useRef<HTMLElement | null>(null);
  const selectTodo = useCallback((id: number | null) => {
    if (id === null) {
      const row = rowFocusRef.current;
      rowFocusRef.current = null;
      setOpenId(null);
      writeUrlState({ todo: null });
      // The native <dialog> restores focus itself, but a click that opened the row may have
      // moved it; put it back on the row so keyboard users continue where they were.
      if (row?.isConnected) requestAnimationFrame(() => row.focus());
      return;
    }
    const active = document.activeElement;
    rowFocusRef.current = active instanceof HTMLElement && active.matches('[data-todo-row]') ? active : null;
    setOpenId(id);
    writeUrlState({ todo: id });
  }, []);

  const toggleSidebar = useCallback(() => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SIDEBAR_STORAGE_KEY, next ? '1' : '0');
      } catch {
        // Ignore storage quota / privacy mode errors.
      }
      return next;
    });
  }, []);

  const copyMarkdownSnapshot = useCallback(async () => {
    try {
      const md = await api.stateMarkdown();
      await copyText(md);
      toast.push('Đã chép snapshot Markdown vào clipboard', 'success');
    } catch (e) {
      toast.push(e instanceof Error ? e.message : 'Không chép được Markdown', 'error');
    }
  }, [toast]);

  const openTodo: TodoView | null = useMemo(
    () => (openId === null ? null : snapshot?.todos.find((todo) => todo.id === openId) ?? null),
    [openId, snapshot],
  );

  const counts = useMemo(() => countTodos(snapshot?.todos ?? []), [snapshot]);

  if (!snapshot) {
    if (error) {
      return (
        <Centered>
          <div className="rounded-lg border border-danger/40 bg-panel p-6">
            <h1 className="text-sm font-semibold text-danger">Không tải được trạng thái</h1>
            <p className="mt-1.5 text-xs text-ink-dim">{error}</p>
            <Button className="mt-4" size="sm" variant="primary" onClick={() => void load()}>
              <RefreshCw size={13} /> Thử lại
            </Button>
          </div>
        </Centered>
      );
    }
    return <DashboardSkeleton />;
  }

  const defaultModel = snapshot.settings.defaults.model;
  const activeNav = NAV.find((item) => item.value === page);

  const sidebarContent = (isCompact: boolean) => (
    <div className="flex h-full flex-col bg-panel">
      <div className="flex h-14 items-center justify-between gap-2 border-b border-line px-3">
        <div className={cn('flex min-w-0 items-center gap-2.5', isCompact && 'lg:mx-auto')}>
          <span className="flex size-7 shrink-0 items-center justify-center rounded-md border border-accent/30 bg-accent/12 text-accent">
            <PlugZap size={15} />
          </span>
          {isCompact ? null : (
            <div className="min-w-0">
              <div className="truncate text-[13px] font-semibold tracking-tight text-ink">intec web</div>
              <div className="truncate text-[11px] text-ink-faint">{window.location.host}</div>
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={toggleSidebar}
          aria-label={isCompact ? 'Mở rộng thanh bên' : 'Thu gọn thanh bên'}
          title={isCompact ? 'Mở rộng thanh bên' : 'Thu gọn thanh bên'}
          className="hidden size-7 cursor-pointer items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-panel-2 hover:text-ink lg:inline-flex"
        >
          {isCompact ? <PanelLeftOpen size={14} /> : <PanelLeftClose size={14} />}
        </button>
        <button
          type="button"
          onClick={() => setMobileNavOpen(false)}
          aria-label="Đóng menu điều hướng"
          className="inline-flex size-9 cursor-pointer items-center justify-center rounded-md text-ink-dim hover:bg-panel-2 hover:text-ink lg:hidden"
        >
          <X size={16} />
        </button>
      </div>

      <nav aria-label="Điều hướng chính" className="flex-1 space-y-1 p-2">
        {NAV.map((item) => {
          const active = page === item.value;
          // One badge only: "Cần bạn xử lý" is the number of rows the overview lists as needing a person.
          const badgeCount = item.value === 'overview' ? counts.needsYou : 0;
          const needsModel = item.value === 'settings' && !defaultModel;
          const showLabel = !isCompact;
          const showBadge = showLabel && badgeCount > 0;
          const showModelDot = showLabel && needsModel;
          return (
            <button
              key={item.value}
              type="button"
              aria-current={active ? 'page' : undefined}
              title={isCompact ? item.label : undefined}
              onClick={() => navigate(item.value)}
              className={cn(
                'flex min-h-[38px] w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-[13px] font-medium transition-colors',
                active
                  ? 'bg-accent/14 text-ink ring-1 ring-accent/35'
                  : 'text-ink-dim hover:bg-panel-2 hover:text-ink',
                isCompact && 'lg:justify-center lg:px-0',
              )}
            >
              <item.icon size={16} className={cn('shrink-0', active ? 'text-accent' : 'text-ink-faint')} />
              {showLabel ? <span className="flex-1 truncate">{item.label}</span> : null}
              {showBadge ? (
                <Badge tone={item.value === 'overview' ? 'attention' : 'progress'} title={`${badgeCount} todo cần bạn xử lý`}>
                  {badgeCount}
                </Badge>
              ) : null}
              {showModelDot ? (
                <span
                  className="size-2 shrink-0 rounded-full bg-danger"
                  title="Chưa cấu hình model mặc định"
                />
              ) : null}
            </button>
          );
        })}
      </nav>

      <div className="border-t border-line p-3 text-[11px] text-ink-faint">
        {isCompact ? (
          <div className="flex flex-col items-center gap-2">
            <span
              className={cn('size-2.5 rounded-full', connected ? 'bg-accent' : 'bg-attention pulse-dot')}
              title={connected ? 'Realtime' : 'Đang kết nối lại'}
            />
            <span
              className={cn('size-2.5 rounded-full', defaultModel ? 'bg-accent/70' : 'bg-danger')}
              title={defaultModel ? `Model: ${defaultModel}` : 'Chưa cấu hình model'}
            />
          </div>
        ) : (
          <div className="space-y-2">
            <button
              type="button"
              onClick={() => navigate('settings')}
              className={cn(
                'flex w-full cursor-pointer items-center justify-between gap-2 rounded-md border px-2 py-1.5 text-left transition-colors',
                defaultModel
                  ? 'border-line bg-sunken hover:border-line-strong'
                  : 'border-danger/45 bg-danger/10 hover:bg-danger/15',
              )}
              title={defaultModel ?? 'Chưa cấu hình model mặc định'}
            >
              <span className="min-w-0">
                <span className="block text-[10px] uppercase tracking-wider text-ink-faint">Model mặc định</span>
                <span
                  className={cn(
                    'block truncate font-mono text-[11px] font-medium',
                    defaultModel ? 'text-accent' : 'text-danger',
                  )}
                >
                  {defaultModel ?? 'Chưa cấu hình'}
                </span>
              </span>
            </button>
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5">
                <span className={cn('size-2 rounded-full', connected ? 'bg-accent' : 'bg-attention pulse-dot')} />
                <span>{connected ? 'Realtime' : 'Kết nối lại'}</span>
              </span>
              <span className="num" title={`lần dữ liệu đổi cuối: ${snapshot.generatedAt}`}>
                {/* Khung SSE chỉ đến khi dữ liệu đổi, nên đây là lần đổi cuối, không phải nhịp poll. */}
                cập nhật {relative(snapshot.generatedAt, now)}
              </span>
            </div>
            <div className="flex items-center justify-between text-ink-faint">
              <span>Runner</span>
              <span className="font-mono text-ink-dim">{snapshot.settings.runner}</span>
            </div>
          </div>
        )}
      </div>
    </div>
  );

  return (
    <div
      className={cn(
        'app-shell grid grid-cols-1 overflow-hidden',
        collapsed ? 'lg:grid-cols-[64px_minmax(0,1fr)]' : 'lg:grid-cols-[240px_minmax(0,1fr)]',
      )}
    >
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-md focus:bg-accent focus:px-3 focus:py-2 focus:text-xs focus:font-semibold focus:text-on-accent"
      >
        Chuyển tới nội dung chính
      </a>

      <aside className="hidden h-full min-h-0 border-r border-line lg:block">
        {sidebarContent(collapsed)}
      </aside>

      {mobileNavOpen ? (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <button
            type="button"
            aria-label="Đóng menu điều hướng"
            className="fixed inset-0 cursor-default bg-canvas/75 backdrop-blur-xs"
            onClick={() => setMobileNavOpen(false)}
          />
          <aside className="relative z-10 h-full w-64 max-w-[82vw] safe-area-pad border-r border-line-strong bg-panel shadow-[var(--shadow-overlay)]">
            {sidebarContent(false)}
          </aside>
        </div>
      ) : null}

      <div className="flex min-h-0 min-w-0 flex-col">
        {sseSettled && !connected ? (
          <div className="flex items-center gap-2 border-b border-attention/40 bg-attention/10 px-4 py-2 text-xs text-attention">
            <WifiOff size={14} className="shrink-0" />
            <span className="min-w-0 flex-1">Mất kết nối realtime. Dashboard tự thử lại mỗi 2 giây.</span>
            <Button size="sm" variant="ghost" onClick={() => void load()}>
              <RefreshCw size={13} /> Tải lại
            </Button>
          </div>
        ) : null}

        {error ? (
          <div className="flex items-center justify-between gap-2 border-b border-danger/45 bg-danger/12 px-4 py-2 text-xs text-danger">
            <span>{error}</span>
            <Button size="sm" variant="ghost" onClick={() => void load()}>
              Thử lại
            </Button>
          </div>
        ) : null}

        <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-line bg-panel/60 px-4 lg:px-6">
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              type="button"
              aria-label="Mở menu điều hướng"
              onClick={() => setMobileNavOpen(true)}
              className="inline-flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-md border border-line bg-panel-2 text-ink lg:hidden"
            >
              <Menu size={16} />
            </button>
            <div className="min-w-0">
              <h1 className="truncate text-[15px] font-semibold tracking-tight text-ink">
                {activeNav?.label}
              </h1>
              <p className="truncate text-[11px] text-ink-faint num">
                {snapshot.todos.length} todo · {snapshot.projects.length} dự án · slots {counts.active}/
                {snapshot.settings.maxParallel}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <Button
              size="sm"
              variant="default"
              aria-label="Mở bảng lệnh (Ctrl+K)"
              onClick={() => setPaletteOpen(true)}
            >
              <Search size={13} />
              <span className="hidden sm:inline">Tìm nhanh</span>
              <kbd className="hidden rounded border border-line bg-sunken px-1 py-0.5 font-mono text-[10px] text-ink-faint md:inline">
                Ctrl K
              </kbd>
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-label="Sao chép snapshot Markdown"
              title="Sao chép snapshot Markdown cho AI hoặc báo cáo"
              onClick={() => void copyMarkdownSnapshot()}
            >
              <Copy size={13} />
              <span className="hidden md:inline">Chép MD</span>
            </Button>
            <Button size="sm" variant="ghost" aria-label="Làm mới dữ liệu" onClick={() => void load()}>
              <RefreshCw size={13} />
              <span className="hidden sm:inline">Làm mới</span>
            </Button>
          </div>
        </header>

        <PwaInstallBanner />

        {!defaultModel && page !== 'settings' ? (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-danger/35 bg-danger/10 px-4 py-2 text-xs lg:px-6">
            <div className="flex min-w-0 items-center gap-2 text-danger">
              <AlertTriangle size={14} className="shrink-0" />
              <span>
                Chưa cấu hình model mặc định. Mọi agent không có <code className="font-mono">--model</code> riêng sẽ bị chặn không chạy.
              </span>
            </div>
            <Button size="sm" variant="primary" onClick={() => navigate('settings')}>
              Cấu hình model
            </Button>
          </div>
        ) : null}

        <main id="main-content" className="min-h-0 flex-1 overflow-y-auto px-4 py-5 lg:px-6 lg:py-6">
          <div className="mx-auto max-w-[1280px]">
            {page === 'overview' ? (
              <OverviewPage
                snapshot={snapshot}
                counts={counts}
                onOpen={(todo) => selectTodo(todo.id)}
                onFilterTodos={(filter) => navigate('todos', { filter })}
                onRetryLoad={() => void load()}
              />
            ) : null}
            {page === 'todos' ? (
              <TodosPage
                snapshot={snapshot}
                mode={todoMode}
                filter={todoFilter}
                project={todoProject}
                query={todoQuery}
                sort={todoSort}
                dir={todoDir}
                counts={counts}
                todoSummaries={todoSummaries}
                queuePayload={queuePayload}
                onModeChange={(nextMode) => {
                  setTodoMode(nextMode);
                  writeUrlState({ view: 'todos', mode: nextMode }, true);
                }}
                onSortChange={(sort, dir) => {
                  setTodoSort(sort);
                  setTodoDir(dir);
                  writeUrlState({ sort, dir }, true);
                }}
                onFilterChange={(next) => {
                  setTodoFilter(next);
                  writeUrlState({ filter: next }, true);
                }}
                onProjectChange={(next) => {
                  setTodoProject(next);
                  writeUrlState({ project: next }, true);
                }}
                onQueryChange={(next) => {
                  setTodoQuery(next);
                  writeUrlState({ q: next }, true);
                }}
                onOpen={(todo) => selectTodo(todo.id)}
                onRefresh={() => void load()}
              />
            ) : null}
            {page === 'queue' ? (
              <QueuePanel
                queue={queuePayload}
                capacity={capacityPayload}
                todos={snapshot.todos}
                onRefresh={() => void load()}
                onOpenTodo={(todo) => selectTodo(todo.id)}
              />
            ) : null}
            {page === 'capacity' ? (
              <CapacityPanel
                capacity={capacityPayload}
                onRefresh={() => void loadAux()}
              />
            ) : null}
            {page === 'projects' ? (
              <ProjectsPage
                snapshot={snapshot}
                onAdd={(repoId) => {
                  setInitialRepoId(repoId ?? null);
                  setAddingProject(true);
                }}
                onChanged={() => void load()}
              />
            ) : null}
            {page === 'settings' ? <SettingsPage snapshot={snapshot} onSaved={load} /> : null}
          </div>
        </main>
      </div>

      <TodoDrawer
        todo={openTodo}
        todos={snapshot.todos}
        onClose={() => selectTodo(null)}
        onRefresh={() => void load()}
      />

      <AddProjectDialog
        open={addingProject}
        initialRepoId={initialRepoId}
        suggestions={snapshot.suggestions}
        taken={snapshot.projects.map((project) => project.name)}
        onClose={() => {
          setAddingProject(false);
          setInitialRepoId(null);
        }}
        onAdded={() => {
          navigate('projects');
          void load();
        }}
      />

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        snapshot={snapshot}
        onNavigate={(nextPage) => navigate(nextPage)}
        onOpenTodo={(id) => selectTodo(id)}
        onAddProject={() => {
          setInitialRepoId(null);
          setAddingProject(true);
        }}
        onRefresh={() => void load()}
        onCopyMarkdown={() => void copyMarkdownSnapshot()}
      />
    </div>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-full items-center justify-center px-6 text-center">
      <div className="w-full max-w-sm">{children}</div>
    </div>
  );
}
