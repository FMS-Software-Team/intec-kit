import { AlertTriangle, Hand, Loader2, ThumbsUp } from 'lucide-react';
import { attentionSort, isRunning, statusOf } from '../lib/status';
import type { Snapshot, TodoView } from '../lib/types';
import { TodoTable } from '../components/todo-table';

interface OverviewProps {
  snapshot: Snapshot;
  onOpen: (todo: TodoView) => void;
}

/** The landing page answers one question first: what needs a human right now. */
export function OverviewPage({ snapshot, onOpen }: OverviewProps) {
  const attention = snapshot.todos
    .filter((todo) => statusOf(todo).attention !== null)
    .sort(attentionSort);
  const running = snapshot.todos
    .filter((todo) => statusOf(todo).attention === null && (isRunning(todo) || todo.state === 'ready'))
    .sort((a, b) => a.id - b.id);
  const counts = {
    approve: attention.filter((todo) => statusOf(todo).attention === 'approve').length,
    waiting: attention.filter((todo) => ['waiting', 'report-missing'].includes(statusOf(todo).attention ?? '')).length,
    failed: attention.filter((todo) => ['failed', 'blocked'].includes(statusOf(todo).attention ?? '')).length,
    running: running.filter(isRunning).length,
  };
  const firstAlias = snapshot.projects[0]?.name;

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Stat icon={<ThumbsUp size={13} />} label="Chờ duyệt" value={counts.approve} tone="text-attention" />
        <Stat icon={<Hand size={13} />} label="Agent chờ bạn" value={counts.waiting} tone="text-attention" />
        <Stat icon={<AlertTriangle size={13} />} label="Lỗi / bị chặn" value={counts.failed} tone="text-danger" />
        <Stat icon={<Loader2 size={13} />} label="Đang chạy" value={counts.running} tone="text-progress" />
      </div>

      <section>
        <SectionHead title="Cần bạn xử lý" count={attention.length} />
        <TodoTable rows={attention} onOpen={onOpen} emptyAlias={firstAlias} />
      </section>

      <section>
        <SectionHead title="Đang chạy" count={running.length} />
        <TodoTable rows={running} onOpen={onOpen} emptyAlias={firstAlias} />
      </section>

      {snapshot.errors.orca ? (
        <p className="rounded border border-danger/40 bg-danger/10 px-2.5 py-2 text-xs text-danger">
          Orca: {snapshot.errors.orca}
        </p>
      ) : null}
      {snapshot.errors.queue ? (
        <p className="rounded border border-danger/40 bg-danger/10 px-2.5 py-2 text-xs text-danger">
          todos.yaml: {snapshot.errors.queue}
        </p>
      ) : null}
      {snapshot.brokenRuns.length > 0 ? (
        <p className="rounded border border-attention/40 bg-attention/10 px-2.5 py-2 text-xs text-attention">
          {snapshot.brokenRuns.length} file trạng thái không đọc được ({snapshot.brokenRuns[0].file})
        </p>
      ) : null}
    </div>
  );
}

function Stat({ icon, label, value, tone }: { icon: React.ReactNode; label: string; value: number; tone: string }) {
  return (
    <div className="rounded-md border border-line bg-panel px-3 py-2">
      <div className={`flex items-center gap-1.5 text-[11px] uppercase tracking-wide ${tone}`}>
        {icon} {label}
      </div>
      <div className="mt-0.5 text-xl font-semibold tabular-nums">{value}</div>
    </div>
  );
}

export function SectionHead({ title, count, action }: { title: string; count?: number; action?: React.ReactNode }) {
  return (
    <div className="mb-2 flex items-center justify-between gap-2">
      <h2 className="flex items-center gap-2 text-[13px] font-semibold tracking-tight text-ink">
        {title}
        {count === undefined ? null : <span className="text-xs font-normal text-ink-faint">{count}</span>}
      </h2>
      {action}
    </div>
  );
}