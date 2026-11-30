import { AlertTriangle, Hand, Loader2, ThumbsUp } from 'lucide-react';
import { attentionSort, isRunning, statusOf } from '../lib/status';
import type { Snapshot, TodoView } from '../lib/types';
import type { TodoFilter } from '../lib/url-state';
import { cn } from '../lib/cn';
import { Button } from '../components/ui/button';
import { TodoTable } from '../components/todo-table';

interface OverviewProps {
  snapshot: Snapshot;
  onOpen: (todo: TodoView) => void;
  onFilterTodos?: (filter: TodoFilter) => void;
  onRetryLoad?: () => void;
}

/** The landing page answers one question first: what needs a human right now. */
export function OverviewPage({ snapshot, onOpen, onFilterTodos, onRetryLoad }: OverviewProps) {
  const attention = snapshot.todos
    .filter((todo) => statusOf(todo).attention !== null)
    .sort(attentionSort);
  const running = snapshot.todos
    .filter((todo) => statusOf(todo).attention === null && (isRunning(todo) || todo.state === 'ready'))
    .sort((a, b) => a.id - b.id);
  const counts = {
    approve: attention.filter((todo) => statusOf(todo).attention === 'approve').length,
    waiting: attention.filter((todo) => ['waiting', 'report-missing', 'stale'].includes(statusOf(todo).attention ?? '')).length,
    failed: attention.filter((todo) => ['failed', 'blocked'].includes(statusOf(todo).attention ?? '')).length,
    running: running.filter(isRunning).length,
  };
  const firstAlias = snapshot.projects[0]?.name;

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat
          icon={<ThumbsUp size={14} />}
          label="Chờ duyệt"
          value={counts.approve}
          tone="text-attention"
          onClick={() => onFilterTodos?.('approve')}
        />
        <Stat
          icon={<Hand size={14} />}
          label="Agent chờ bạn"
          value={counts.waiting}
          tone="text-attention"
          onClick={() => onFilterTodos?.('all')}
        />
        <Stat
          icon={<AlertTriangle size={14} />}
          label="Lỗi / bị chặn"
          value={counts.failed}
          tone="text-danger"
          onClick={() => onFilterTodos?.('problem')}
        />
        <Stat
          icon={<Loader2 size={14} />}
          label="Đang chạy"
          value={counts.running}
          tone="text-progress"
          onClick={() => onFilterTodos?.('running')}
        />
      </div>

      <section>
        <SectionHead title="Cần bạn xử lý" count={attention.length} />
        <TodoTable rows={attention} onOpen={onOpen} emptyAlias={firstAlias} />
      </section>

      <section>
        <SectionHead title="Đang chạy & chờ slot" count={running.length} />
        <TodoTable rows={running} onOpen={onOpen} emptyAlias={firstAlias} />
      </section>

      {snapshot.errors.orca ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-danger/40 bg-danger/10 px-3 py-2.5 text-xs text-danger">
          <span>Orca: {snapshot.errors.orca}</span>
          {onRetryLoad ? (
            <Button size="sm" variant="ghost" onClick={onRetryLoad}>
              Thử lại
            </Button>
          ) : null}
        </div>
      ) : null}
      {snapshot.errors.queue ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-danger/40 bg-danger/10 px-3 py-2.5 text-xs text-danger">
          <span>todos.yaml: {snapshot.errors.queue}</span>
          {onRetryLoad ? (
            <Button size="sm" variant="ghost" onClick={onRetryLoad}>
              Thử lại
            </Button>
          ) : null}
        </div>
      ) : null}
      {snapshot.brokenRuns.length > 0 ? (
        <p className="rounded-lg border border-attention/40 bg-attention/10 px-3 py-2.5 text-xs text-attention">
          {snapshot.brokenRuns.length} file trạng thái không đọc được ({snapshot.brokenRuns[0].file})
        </p>
      ) : null}
    </div>
  );
}

function Stat({
  icon,
  label,
  value,
  tone,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  value: number;
  tone: string;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'w-full cursor-pointer rounded-lg border border-line bg-panel px-3.5 py-3 text-left transition-[border-color,background-color] duration-150',
        'hover:border-line-strong hover:bg-panel-2/70',
      )}
    >
      <div className={`flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider ${tone}`}>
        {icon} <span className="truncate">{label}</span>
      </div>
      <div className="mt-1 text-2xl font-semibold tracking-tight text-ink num">{value}</div>
    </button>
  );
}

export function SectionHead({ title, count, action }: { title: string; count?: number; action?: React.ReactNode }) {
  return (
    <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
      <h2 className="flex items-center gap-2 text-sm font-semibold tracking-tight text-ink">
        {title}
        {count === undefined ? null : (
          <span className="rounded bg-panel-2 px-1.5 py-0.5 text-[11px] font-medium text-ink-dim num">
            {count}
          </span>
        )}
      </h2>
      {action}
    </div>
  );
}
