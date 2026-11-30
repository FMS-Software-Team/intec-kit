import { useEffect, useMemo, useState } from 'react';
import { Search, X } from 'lucide-react';
import { statusOf, isRunning } from '../lib/status';
import type { Snapshot, TodoView } from '../lib/types';
import type { TodoFilter } from '../lib/url-state';
import { cn } from '../lib/cn';
import { Button } from '../components/ui/button';
import { TodoTable } from '../components/todo-table';
import { SectionHead } from './overview';

const FILTERS: { value: TodoFilter; label: string }[] = [
  { value: 'all', label: 'Tất cả' },
  { value: 'running', label: 'Đang chạy' },
  { value: 'approve', label: 'Chờ duyệt' },
  { value: 'problem', label: 'Lỗi / bị chặn' },
  { value: 'closed', label: 'Đã đóng' },
];

function matchesFilter(todo: TodoView, filter: TodoFilter): boolean {
  const attention = statusOf(todo).attention;
  if (filter === 'all') return true;
  if (filter === 'running') return isRunning(todo) || todo.state === 'ready';
  if (filter === 'approve') return attention === 'approve' || todo.state === 'approved';
  if (filter === 'problem') return attention === 'failed' || attention === 'blocked' || attention === 'report-missing';
  return todo.state === 'approved' || todo.state === 'cancelled' || (todo.state === 'done' && attention === null);
}

interface TodosPageProps {
  snapshot: Snapshot;
  filter: TodoFilter;
  project: string;
  query: string;
  onFilterChange: (next: TodoFilter) => void;
  onProjectChange: (next: string) => void;
  onQueryChange: (next: string) => void;
  onOpen: (todo: TodoView) => void;
}

export function TodosPage({
  snapshot,
  filter,
  project,
  query,
  onFilterChange,
  onProjectChange,
  onQueryChange,
  onOpen,
}: TodosPageProps) {
  const [draftQuery, setDraftQuery] = useState(query);

  useEffect(() => {
    setDraftQuery(query);
  }, [query]);

  useEffect(() => {
    const t = setTimeout(() => {
      if (draftQuery !== query) onQueryChange(draftQuery);
    }, 150);
    return () => clearTimeout(t);
  }, [draftQuery, query, onQueryChange]);

  const filterCounts = useMemo(() => {
    const out: Record<TodoFilter, number> = { all: 0, running: 0, approve: 0, problem: 0, closed: 0 };
    for (const todo of snapshot.todos) {
      for (const item of FILTERS) {
        if (matchesFilter(todo, item.value)) out[item.value]++;
      }
    }
    return out;
  }, [snapshot.todos]);

  const rows = useMemo(() => {
    const needle = draftQuery.trim().toLowerCase();
    return snapshot.todos
      .filter((todo) => matchesFilter(todo, filter))
      .filter((todo) => !project || todo.projects.includes(project))
      .filter((todo) => {
        if (!needle) return true;
        const hay = `#${todo.id} ${todo.name} ${todo.projects.join(' ')} ${todo.branch ?? ''} ${todo.model ?? ''} ${todo.run?.model ?? ''}`.toLowerCase();
        return hay.includes(needle);
      })
      .sort((a, b) => b.id - a.id);
  }, [snapshot.todos, filter, project, draftQuery]);

  const hasActiveFilter = filter !== 'all' || project !== '' || draftQuery.trim() !== '';

  function clearAll(): void {
    setDraftQuery('');
    onFilterChange('all');
    onProjectChange('');
    onQueryChange('');
  }

  return (
    <section className="space-y-4">
      <SectionHead title="Tất cả Todos" count={rows.length} />

      <div className="flex flex-col gap-3 rounded-lg border border-line bg-panel p-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[220px] flex-1">
            <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-faint" />
            <input
              value={draftQuery}
              onChange={(event) => setDraftQuery(event.target.value)}
              placeholder="Tìm theo #id, tên todo, nhánh, dự án hoặc model..."
              aria-label="Tìm todos"
              className="h-[var(--control-h)] w-full rounded-md border border-line-strong bg-sunken pl-9 pr-8 text-[13px] text-ink placeholder:text-ink-faint focus:border-accent focus:outline-none focus:ring-3 focus:ring-accent/20"
            />
            {draftQuery ? (
              <button
                type="button"
                aria-label="Xoá từ khoá tìm kiếm"
                onClick={() => {
                  setDraftQuery('');
                  onQueryChange('');
                }}
                className="absolute right-2 top-1/2 -translate-y-1/2 cursor-pointer rounded p-1 text-ink-faint hover:text-ink"
              >
                <X size={13} />
              </button>
            ) : null}
          </div>

          {hasActiveFilter ? (
            <Button size="sm" variant="ghost" onClick={clearAll}>
              <X size={13} /> Xoá bộ lọc
            </Button>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap gap-1 rounded-md border border-line bg-sunken p-1">
            {FILTERS.map((option) => {
              const active = filter === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onFilterChange(option.value)}
                  className={cn(
                    'cursor-pointer rounded-[5px] px-2.5 py-1 text-xs font-medium transition-colors',
                    active ? 'bg-panel-2 text-ink ring-1 ring-line-strong' : 'text-ink-dim hover:text-ink',
                  )}
                >
                  {option.label}{' '}
                  <span className="ml-0.5 text-[11px] text-ink-faint num">{filterCounts[option.value]}</span>
                </button>
              );
            })}
          </div>

          {snapshot.projects.length > 1 ? (
            <div className="flex flex-wrap items-center gap-1 rounded-md border border-line bg-sunken p-1">
              <button
                type="button"
                aria-pressed={project === ''}
                onClick={() => onProjectChange('')}
                className={cn(
                  'cursor-pointer rounded-[5px] px-2 py-1 text-xs transition-colors',
                  project === '' ? 'bg-panel-2 text-ink ring-1 ring-line-strong' : 'text-ink-dim hover:text-ink',
                )}
              >
                Mọi dự án
              </button>
              {snapshot.projects.map((p) => (
                <button
                  key={p.name}
                  type="button"
                  aria-pressed={project === p.name}
                  onClick={() => onProjectChange(project === p.name ? '' : p.name)}
                  className={cn(
                    'cursor-pointer rounded-[5px] px-2 py-1 font-mono text-[11px] transition-colors',
                    project === p.name ? 'bg-panel-2 text-accent ring-1 ring-accent/40' : 'text-ink-dim hover:text-ink',
                  )}
                >
                  {p.name}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </div>

      {rows.length === 0 && snapshot.todos.length > 0 && hasActiveFilter ? (
        <div className="rounded-lg border border-dashed border-line bg-panel/60 px-4 py-8 text-center">
          <p className="text-[13px] font-medium text-ink">
            Không có todo nào khớp{draftQuery.trim() ? ` với "${draftQuery.trim()}"` : ''}.
          </p>
          <p className="mt-1 text-xs text-ink-faint">Thử xoá từ khoá hoặc đặt lại bộ lọc trạng thái.</p>
          <Button size="sm" variant="default" className="mt-4" onClick={clearAll}>
            <X size={13} /> Xoá bộ lọc
          </Button>
        </div>
      ) : (
        <TodoTable rows={rows} onOpen={onOpen} emptyAlias={snapshot.projects[0]?.name} />
      )}

      <p className="text-[11px] text-ink-faint">
        Web không tạo todo: dùng <code className="font-mono text-ink-dim">/advise-dispatch</code> trong pi, rồi duyệt, huỷ hoặc retry tại đây.
      </p>
    </section>
  );
}
