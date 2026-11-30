import { useState } from 'react';
import { statusOf, isRunning } from '../lib/status';
import type { Snapshot, TodoView } from '../lib/types';
import { cn } from '../lib/cn';
import { TodoTable } from '../components/todo-table';
import { SectionHead } from './overview';

type Filter = 'all' | 'running' | 'approve' | 'problem' | 'closed';

const FILTERS: { value: Filter; label: string }[] = [
  { value: 'all', label: 'Tất cả' },
  { value: 'running', label: 'Đang chạy' },
  { value: 'approve', label: 'Chờ duyệt' },
  { value: 'problem', label: 'Lỗi / bị chặn' },
  { value: 'closed', label: 'Đã đóng' },
];

function matches(todo: TodoView, filter: Filter): boolean {
  const attention = statusOf(todo).attention;
  if (filter === 'all') return true;
  if (filter === 'running') return isRunning(todo) || todo.state === 'ready';
  if (filter === 'approve') return attention === 'approve' || todo.state === 'approved';
  if (filter === 'problem') return attention === 'failed' || attention === 'blocked' || attention === 'report-missing';
  return todo.state === 'approved' || todo.state === 'cancelled' || (todo.state === 'done' && attention === null);
}

export function TodosPage({ snapshot, onOpen }: { snapshot: Snapshot; onOpen: (todo: TodoView) => void }) {
  const [filter, setFilter] = useState<Filter>('all');
  const rows = snapshot.todos.filter((todo) => matches(todo, filter)).sort((a, b) => b.id - a.id);
  return (
    <section>
      <SectionHead
        title="Todos"
        count={rows.length}
        action={
          <div className="flex gap-1 rounded-md border border-line bg-canvas p-0.5">
            {FILTERS.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={filter === option.value}
                onClick={() => setFilter(option.value)}
                className={cn(
                  'rounded px-2 py-1 text-[11px] transition-colors',
                  filter === option.value ? 'bg-panel-2 text-ink ring-1 ring-line-strong' : 'text-ink-dim hover:text-ink',
                )}
              >
                {option.label}
              </button>
            ))}
          </div>
        }
      />
      <TodoTable rows={rows} onOpen={onOpen} emptyAlias={snapshot.projects[0]?.name} />
      <p className="mt-2 text-[11px] text-ink-faint">
        Web không tạo todo: dùng <code className="font-mono">/advise-dispatch</code> trong pi, rồi duyệt / huỷ / retry ở đây.
      </p>
    </section>
  );
}