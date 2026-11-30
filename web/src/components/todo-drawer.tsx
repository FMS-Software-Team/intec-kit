import { useEffect, useState } from 'react';
import { AlertTriangle, Check, CheckCircle2, CircleDashed, Loader2, ShieldAlert, X } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import { contextLabel, relative } from '../lib/format';
import { TONE_BG, TONE_CLASS, statusOf } from '../lib/status';
import type { RunState, TodoView } from '../lib/types';
import { cn } from '../lib/cn';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Dialog } from './ui/dialog';
import { MarkdownView } from './ui/markdown';

interface DrawerProps {
  todo: TodoView | null;
  /** The whole queue, so the approve dialog can name the todos this one unlocks. */
  todos: TodoView[];
  onClose: () => void;
  onRefresh: () => void;
}

const CHECK_ICON = {
  completed: <CheckCircle2 size={13} className="text-accent" />,
  in_progress: <Loader2 size={13} className="animate-spin text-progress" />,
  pending: <CircleDashed size={13} className="text-ink-faint" />,
} as const;

export function TodoDrawer({ todo, todos, onClose, onRefresh }: DrawerProps) {
  const [confirmApprove, setConfirmApprove] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unlocked, setUnlocked] = useState<{ id: number; name: string }[] | null>(null);

  useEffect(() => {
    if (!todo) {
      setConfirmApprove(false);
      setConfirmCancel(false);
      setError(null);
      setUnlocked(null);
    }
  }, [todo]);

  if (!todo) return null;
  const status = statusOf(todo);
  const run = todo.run;
  const tokens = contextLabel(run?.tokens ?? null);
  const dependents = todos.filter((item) => item.after.includes(todo.id));

  async function act(action: 'approve' | 'cancel' | 'retry'): Promise<void> {
    if (!todo) return;
    setBusy(true);
    setError(null);
    try {
      if (action === 'approve') {
        const result = await api.approve(todo.id);
        setUnlocked(result.unlocked);
        setConfirmApprove(false);
      } else if (action === 'cancel') {
        await api.cancel(todo.id);
        setConfirmCancel(false);
      } else {
        await api.retry(todo.id);
      }
      onRefresh();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Dialog
        open={Boolean(todo)}
        onClose={onClose}
        side="right"
        title={`#${todo.id} · ${todo.name}`}
        description={`${todo.projects.join(', ')}${todo.branch ? ` · ${todo.branch}` : ''}`}
        footer={
          <div className="flex w-full items-center justify-between gap-2">
            <div className="flex gap-2">
              {todo.state === 'done' ? (
                <Button variant="primary" size="sm" disabled={busy} onClick={() => setConfirmApprove(true)}>
                  <Check size={13} /> Duyệt
                </Button>
              ) : null}
              {todo.state === 'failed' ? (
                <Button variant="default" size="sm" disabled={busy} onClick={() => void act('retry')}>
                  Retry
                </Button>
              ) : null}
              {['ready', 'failed', 'blocked', 'done'].includes(todo.state) ? (
                <Button variant="danger" size="sm" disabled={busy} onClick={() => setConfirmCancel(true)}>
                  <X size={13} /> Huỷ
                </Button>
              ) : null}
            </div>
            <span className="text-[11px] text-ink-faint">Cập nhật {relative(run?.updatedAt ?? todo.createdAt)}</span>
          </div>
        }
      >
        <div className="space-y-4">
          <section className={cn('flex items-start gap-2 rounded-md border px-2.5 py-2', TONE_BG[status.tone])}>
            <status.Icon size={14} className={cn('mt-0.5', TONE_CLASS[status.tone])} />
            <div>
              <div className={cn('text-xs font-medium', TONE_CLASS[status.tone])}>{status.label}</div>
              {status.hint ? <div className="text-[11px] text-ink-faint">{status.hint}</div> : null}
              {todo.error ? <div className="mt-0.5 text-[11px] text-danger">{todo.error}</div> : null}
            </div>
          </section>

          {error ? <p className="rounded border border-danger/40 bg-danger/10 px-2 py-1.5 text-xs text-danger">{error}</p> : null}
          {unlocked && unlocked.length > 0 ? (
            <p className="rounded border border-accent/40 bg-accent/10 px-2 py-1.5 text-xs text-accent">
              Đã mở khoá: {unlocked.map((item) => `#${item.id} ${item.name}`).join(' · ')}
            </p>
          ) : null}

          <section className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
            <Field label="Model">
              {run?.model ?? todo.model ?? 'mặc định'}
              {todo.model && run?.model && todo.model !== run.model ? (
                <span className="ml-1 text-attention" title="pi có thể đổi sang model mặc định của nó khi khởi động">
                  (đặt {todo.model})
                </span>
              ) : null}
            </Field>
            <Field label="Effort">{todo.effort ?? run?.effort ?? 'mặc định'}</Field>
            <Field label="Runner">
              <Badge>{run?.runner ?? todo.agent}</Badge>
            </Field>
            <Field label="Orca session">{todo.orcaSessionId ?? '—'}</Field>
            <Field label="Token / context">{tokens ?? '—'}</Field>
            <Field label="Bắt đầu">{relative(run?.startedAt ?? todo.createdAt)}</Field>
            <Field label="Worktree">
              <span className="break-all font-mono text-[11px]">{todo.worktreePath ?? '—'}</span>
            </Field>
            <Field label="Worktree phụ">
              <span className="break-all font-mono text-[11px]">
                {todo.worktrees?.length ? todo.worktrees.join(', ') : '—'}
              </span>
            </Field>
          </section>

          {run?.lastActivity ? (
            <section>
              <SectionTitle>Hoạt động cuối</SectionTitle>
              <p className="text-xs text-ink-dim">
                <span className="font-mono text-[11px] text-ink-faint">{run.lastActivity.type}</span> · {run.lastActivity.label} ·{' '}
                {relative(run.lastActivity.at)}
              </p>
            </section>
          ) : null}

          {run && run.checklist.length > 0 ? (
            <section>
              <SectionTitle>Checklist của agent ({run.checklist.filter((item) => item.status === 'completed').length}/{run.checklist.length})</SectionTitle>
              <ul className="space-y-1">
                {run.checklist.map((item) => (
                  <li key={item.key} className="flex items-start gap-2 text-xs">
                    <span className="mt-0.5">{CHECK_ICON[item.status] ?? CHECK_ICON.pending}</span>
                    <span className={item.status === 'completed' ? 'text-ink-faint line-through' : 'text-ink-dim'}>{item.subject}</span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <section>
            <SectionTitle>Báo cáo kết thúc</SectionTitle>
            <ReportBlock run={run} />
          </section>

          {run && run.violations.length > 0 ? (
            <section>
              <SectionTitle>Guard đã chặn ({run.violations.length})</SectionTitle>
              <ul className="space-y-1">
                {run.violations.map((violation, index) => (
                  <li key={`${violation.at}-${index}`} className="rounded border border-danger/30 bg-danger/5 px-2 py-1 text-[11px]">
                    <span className="font-mono text-danger">{violation.tool}</span> · {violation.reason}
                    <div className="break-all font-mono text-ink-faint">{violation.path}</div>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <section>
            <SectionTitle>Brief</SectionTitle>
            <div className="rounded border border-line bg-canvas px-2.5 py-2">
              <MarkdownView text={todo.brief} />
            </div>
          </section>
        </div>
      </Dialog>

      <Dialog
        open={confirmApprove}
        onClose={() => setConfirmApprove(false)}
        title="Đã review và merge vào base?"
        description="Duyệt chỉ đánh dấu todo đã merge; worktree vẫn phải xoá bằng Orca."
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setConfirmApprove(false)}>
              Chưa
            </Button>
            <Button variant="primary" size="sm" disabled={busy} onClick={() => void act('approve')}>
              Đã merge, duyệt
            </Button>
          </>
        }
      >
        <p className="text-xs text-ink-dim">
          Duyệt #{todo.id} sẽ mở khoá các todo đang chờ nó:
        </p>
        <ul className="mt-2 space-y-1 text-xs">
          {dependents.length === 0 ? (
            <li className="text-ink-faint">Không có todo nào đang chờ #{todo.id}.</li>
          ) : (
            dependents.map((item) => (
              <li key={item.id} className="flex items-center gap-2">
                <Badge>#{item.id}</Badge>
                <span className="text-ink-dim">{item.name}</span>
              </li>
            ))
          )}
        </ul>
      </Dialog>

      <Dialog
        open={confirmCancel}
        onClose={() => setConfirmCancel(false)}
        title={`Huỷ todo #${todo.id}?`}
        description="Todo chuyển sang cancelled và các todo phụ thuộc sẽ bị chặn."
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setConfirmCancel(false)}>
              Giữ lại
            </Button>
            <Button variant="danger" size="sm" disabled={busy} onClick={() => void act('cancel')}>
              Huỷ todo
            </Button>
          </>
        }
      >
        <p className="text-xs text-ink-dim">{todo.name}</p>
      </Dialog>
    </>
  );
}

function ReportBlock({ run }: { run: RunState | null }) {
  if (!run?.report) {
    if (run?.reportMissing || run?.phase === 'unreported') {
      return (
        <p className="flex items-center gap-1.5 text-xs text-attention">
          <ShieldAlert size={13} /> Agent kết thúc mà không gọi intec_report.
        </p>
      );
    }
    return <p className="text-xs text-ink-faint">Chưa có báo cáo.</p>;
  }
  const { report } = run;
  return (
    <div className="space-y-2 rounded border border-line bg-canvas px-2.5 py-2">
      <div className="flex items-center gap-2 text-xs">
        {report.status === 'done' ? (
          <CheckCircle2 size={13} className="text-accent" />
        ) : (
          <AlertTriangle size={13} className="text-danger" />
        )}
        <span className={report.status === 'done' ? 'text-accent' : 'text-danger'}>
          {report.status === 'done' ? 'Hoàn thành' : 'Thất bại'}
        </span>
        <span className="text-ink-faint">· {relative(report.reportedAt)}</span>
      </div>
      {report.summary ? <MarkdownView text={report.summary} /> : null}
      {report.doneMeans.length > 0 ? (
        <ul className="space-y-0.5">
          {report.doneMeans.map((entry, index) => (
            <li key={`${entry.item}-${index}`} className="flex items-start gap-2 text-xs">
              {entry.ok ? <Check size={13} className="mt-0.5 text-accent" /> : <X size={13} className="mt-0.5 text-danger" />}
              <span className={entry.ok ? 'text-ink-dim' : 'text-danger'}>{entry.item}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return <h3 className="mb-1.5 text-[11px] uppercase tracking-wide text-ink-faint">{children}</h3>;
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="text-[11px] uppercase tracking-wide text-ink-faint">{label}</div>
      <div className="truncate text-xs text-ink-dim">{children}</div>
    </div>
  );
}