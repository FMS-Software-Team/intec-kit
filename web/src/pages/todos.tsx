import { useEffect, useMemo, useState } from 'react';
import { Search, X } from 'lucide-react';
import { emptyAlias, selectTodos, type DashboardCounts, type TodoBucket } from '../lib/dashboard';
import type { QueuePayload, Snapshot, TodoSummaryItem, TodoView } from '../lib/types';
import type { SortDir, TodoFilter, TodoMode, TodoSort } from '../lib/url-state';
import { cn } from '../lib/cn';
import { Button } from '../components/ui/button';
import { Segmented } from '../components/ui/segmented';
import { BulkActions } from '../components/bulk-actions';
import { KanbanBoard } from '../components/kanban-board';
import { TodoTable } from '../components/todo-table';
import { SectionHead } from './overview';

const FILTERS: { value: TodoFilter; label: string; hint: string }[] = [
  { value: 'all', label: 'Tất cả', hint: 'Mọi todo trong queue' },
  { value: 'running', label: 'Đang chạy', hint: 'ready, đang giao hoặc đang chạy' },
  { value: 'approve', label: 'Chờ duyệt', hint: 'todo done, chưa approve' },
  { value: 'problem', label: 'Lỗi / bị chặn', hint: 'failed, blocked hoặc thiếu báo cáo' },
  { value: 'closed', label: 'Đã đóng', hint: 'approved hoặc cancelled' },
];

function chipCount(counts: DashboardCounts, filter: TodoFilter): number {
  if (filter === 'all') return counts.total;
  return counts[filter as TodoBucket];
}

interface TodosPageProps {
  snapshot: Snapshot;
  mode: TodoMode;
  filter: TodoFilter;
  project: string;
  query: string;
  sort: TodoSort;
  dir: SortDir;
  /** Computed once in App from `countTodos`, so the chips and the rows cannot disagree. */
  counts: DashboardCounts;
  todoSummaries?: TodoSummaryItem[];
  queuePayload?: QueuePayload | null;
  onModeChange: (next: TodoMode) => void;
  onFilterChange: (next: TodoFilter) => void;
  onProjectChange: (next: string) => void;
  onQueryChange: (next: string) => void;
  onSortChange: (sort: TodoSort, dir: SortDir) => void;
  onOpen: (todo: TodoView) => void;
  onRefresh?: () => void;
}

export function TodosPage({
  snapshot,
  mode,
  filter,
  project,
  query,
  sort,
  dir,
  counts,
  todoSummaries = [],
  queuePayload,
  onModeChange,
  onFilterChange,
  onProjectChange,
  onQueryChange,
  onSortChange,
  onOpen,
  onRefresh,
}: TodosPageProps) {
  const [draftQuery, setDraftQuery] = useState(query);
  const [agentFilter, setAgentFilter] = useState('');
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());

  useEffect(() => {
    setDraftQuery(query);
  }, [query]);

  useEffect(() => {
    const t = setTimeout(() => {
      if (draftQuery !== query) onQueryChange(draftQuery);
    }, 150);
    return () => clearTimeout(t);
  }, [draftQuery, query, onQueryChange]);

  const agents = useMemo(
    () => Array.from(new Set(snapshot.todos.map((t) => t.agent).filter(Boolean))).sort(),
    [snapshot.todos],
  );

  const rows = useMemo(() => {
    const base = selectTodos(snapshot.todos, { filter, project, q: draftQuery, sort, dir });
    return agentFilter ? base.filter((t) => t.agent === agentFilter) : base;
  }, [snapshot.todos, filter, project, draftQuery, sort, dir, agentFilter]);

  // Selection only covers rows that are currently visible; a filter change drops the rest.
  useEffect(() => {
    setSelected((prev) => {
      if (prev.size === 0) return prev;
      const visible = new Set(rows.map((todo) => todo.id));
      const next = new Set([...prev].filter((id) => visible.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [rows]);

  const selectedTodos = useMemo(() => rows.filter((todo) => selected.has(todo.id)), [rows, selected]);
  const hasActiveFilter = filter !== 'all' || project !== '' || agentFilter !== '' || draftQuery.trim() !== '';

  function clearAll(): void {
    setDraftQuery('');
    setAgentFilter('');
    onFilterChange('all');
    onProjectChange('');
    onQueryChange('');
  }

  function toggleSelect(id: number): void {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleAll(): void {
    setSelected((prev) => (rows.every((todo) => prev.has(todo.id)) ? new Set() : new Set(rows.map((todo) => todo.id))));
  }

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SectionHead title="Tất cả Todos" count={rows.length} />
        <Segmented
          value={mode}
          ariaLabel="Chế độ hiển thị Todos"
          onChange={onModeChange}
          options={[
            { value: 'table', label: 'Bảng', hint: 'Xem dạng danh sách có chọn nhiều dòng' },
            { value: 'kanban', label: 'Kanban', hint: 'Xem bảng Kanban 7 cột theo vòng đời preview' },
          ]}
        />
      </div>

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
                  title={option.hint}
                  onClick={() => onFilterChange(option.value)}
                  className={cn(
                    'cursor-pointer rounded-[5px] px-2.5 py-1 text-xs font-medium transition-colors',
                    active ? 'bg-panel-2 text-ink ring-1 ring-line-strong' : 'text-ink-dim hover:text-ink',
                  )}
                >
                  {option.label}{' '}
                  <span className="ml-0.5 text-[11px] text-ink-faint num">{chipCount(counts, option.value)}</span>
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

          {agents.length > 1 ? (
            <div className="flex flex-wrap items-center gap-1 rounded-md border border-line bg-sunken p-1">
              <button
                type="button"
                aria-pressed={agentFilter === ''}
                onClick={() => setAgentFilter('')}
                className={cn(
                  'cursor-pointer rounded-[5px] px-2 py-1 text-xs transition-colors',
                  agentFilter === '' ? 'bg-panel-2 text-ink ring-1 ring-line-strong' : 'text-ink-dim hover:text-ink',
                )}
              >
                Mọi agent
              </button>
              {agents.map((ag) => (
                <button
                  key={ag}
                  type="button"
                  aria-pressed={agentFilter === ag}
                  onClick={() => setAgentFilter(agentFilter === ag ? '' : ag)}
                  className={cn(
                    'cursor-pointer rounded-[5px] px-2 py-1 font-mono text-[11px] transition-colors',
                    agentFilter === ag ? 'bg-panel-2 text-accent ring-1 ring-accent/40' : 'text-ink-dim hover:text-ink',
                  )}
                >
                  {ag}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </div>

      {mode === 'table' ? (
        <BulkActions selected={selectedTodos} onClear={() => setSelected(new Set())} onDone={() => undefined} />
      ) : null}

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
      ) : mode === 'kanban' ? (
        <KanbanBoard
          todos={rows}
          summaries={todoSummaries}
          queuePayload={queuePayload}
          onOpen={onOpen}
          onRefresh={onRefresh ?? (() => undefined)}
        />
      ) : (
        <TodoTable
          rows={rows}
          onOpen={onOpen}
          emptyAlias={emptyAlias(project, snapshot.projects)}
          sort={sort}
          dir={dir}
          onSortChange={onSortChange}
          selected={selected}
          onToggleSelect={toggleSelect}
          onToggleAll={toggleAll}
        />
      )}

      <p className="text-[11px] text-ink-faint">
        Web không tạo todo: dùng <code className="font-mono text-ink-dim">/advise-dispatch</code> trong pi, rồi duyệt, huỷ hoặc retry tại đây.
      </p>
    </section>
  );
}
