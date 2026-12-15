import { useState } from 'react';
import { AlertTriangle, Check, Loader2, RotateCcw, X } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import type { TodoView } from '../lib/types';
import { Button } from './ui/button';
import { Dialog } from './ui/dialog';
import { useToast } from './ui/toast';

export type BulkAction = 'approve' | 'cancel' | 'retry';

const LABEL: Record<BulkAction, string> = { approve: 'Duyệt', cancel: 'Huỷ', retry: 'Retry' };
const DONE_LABEL: Record<BulkAction, string> = { approve: 'duyệt', cancel: 'huỷ', retry: 'retry' };
const TONE: Record<BulkAction, 'primary' | 'danger' | 'default'> = {
  approve: 'primary',
  cancel: 'danger',
  retry: 'default',
};

/** The server refuses these anyway; filtering first keeps the counts honest. */
export function eligibleFor(todo: TodoView, action: BulkAction): boolean {
  if (action === 'approve') return todo.state === 'done';
  if (action === 'retry') return todo.state === 'failed';
  return todo.state === 'ready' || todo.state === 'failed' || todo.state === 'blocked' || todo.state === 'done';
}

interface BulkActionsProps {
  selected: TodoView[];
  onClear: () => void;
  onDone: () => void;
}

function describe(action: BulkAction | null): string {
  if (action === 'approve') return 'Duyệt chỉ đánh dấu todo đã xong và đã merge; worktree vẫn xoá bằng Orca.';
  if (action === 'cancel') return 'Các todo này chuyển sang cancelled; todo phụ thuộc sẽ bị chặn.';
  return 'Todo thất bại được đưa về hàng đợi để chạy lại.';
}

/** Actions on the checked rows: one confirm dialog, then calls run one todo at a time. */
export function BulkActions({ selected, onClear, onDone }: BulkActionsProps) {
  const toast = useToast();
  const [pending, setPending] = useState<BulkAction | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);

  const targets = pending ? selected.filter((todo) => eligibleFor(todo, pending)) : [];

  async function run(): Promise<void> {
    if (!pending) return;
    const action = pending;
    const todoList = targets;
    setBusy(true);
    setProgress(0);
    const failed: string[] = [];
    for (const todo of todoList) {
      try {
        if (action === 'approve') await api.approve(todo.id);
        else if (action === 'cancel') await api.cancel(todo.id);
        else await api.retry(todo.id);
        toast.push(`Đã ${DONE_LABEL[action]} #${todo.id}`, 'success');
      } catch (e) {
        const message = e instanceof ApiError ? e.message : String(e);
        failed.push(`#${todo.id}: ${message}`);
        toast.push(`Không ${DONE_LABEL[action]} được #${todo.id}: ${message}`, 'error');
      }
      setProgress((done) => done + 1);
    }
    setBusy(false);
    setPending(null);
    setProgress(0);
    if (todoList.length > 0) {
      toast.push(
        failed.length === 0
          ? `Đã ${DONE_LABEL[action]} ${todoList.length} todo`
          : `${todoList.length - failed.length}/${todoList.length} todo ${DONE_LABEL[action]} xong; ${failed.length} lỗi`,
        failed.length === 0 ? 'success' : 'error',
      );
    }
    onClear();
    onDone();
  }

  if (selected.length === 0) return null;

  const approveCount = selected.filter((todo) => eligibleFor(todo, 'approve')).length;
  const cancelCount = selected.filter((todo) => eligibleFor(todo, 'cancel')).length;
  const retryCount = selected.filter((todo) => eligibleFor(todo, 'retry')).length;

  return (
    <>
      <div className="sticky top-0 z-20 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-accent/35 bg-panel px-3 py-2 shadow-[var(--shadow-overlay)]">
        <span className="text-xs text-ink-dim">
          Đã chọn <span className="font-semibold text-ink num">{selected.length}</span> todo
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="primary" disabled={approveCount === 0} onClick={() => setPending('approve')}>
            <Check size={13} /> Duyệt ({approveCount})
          </Button>
          <Button size="sm" variant="danger" disabled={cancelCount === 0} onClick={() => setPending('cancel')}>
            <X size={13} /> Huỷ ({cancelCount})
          </Button>
          <Button size="sm" variant="default" disabled={retryCount === 0} onClick={() => setPending('retry')}>
            <RotateCcw size={13} /> Retry ({retryCount})
          </Button>
          <Button size="sm" variant="ghost" onClick={onClear}>
            Bỏ chọn
          </Button>
        </div>
      </div>

      <Dialog
        open={pending !== null}
        onClose={() => {
          if (!busy) setPending(null);
        }}
        title={pending ? `${LABEL[pending]} ${targets.length} todo?` : ''}
        description={describe(pending)}
        footer={
          <>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => setPending(null)}>
              Chưa
            </Button>
            <Button variant={pending ? TONE[pending] : 'primary'} size="sm" disabled={busy || targets.length === 0} onClick={() => void run()}>
              {busy ? <Loader2 size={13} className="animate-spin" /> : null}
              {busy ? `Đang chạy ${progress}/${targets.length}…` : `Xác nhận ${LABEL[pending ?? 'approve'].toLowerCase()}`}
            </Button>
          </>
        }
      >
        <ul className="space-y-1.5 text-xs">
          {targets.map((todo) => (
            <li key={todo.id} className="flex items-start gap-2">
              <span className="font-mono text-ink-faint num">#{todo.id}</span>
              <span className="min-w-0 flex-1 truncate text-ink-dim">{todo.name}</span>
            </li>
          ))}
        </ul>
        {selected.length === targets.length ? null : (
          <p className="mt-2 flex items-start gap-1.5 text-xs text-attention">
            <AlertTriangle size={12} className="mt-0.5 shrink-0" />
            {selected.length - targets.length} todo đã chọn không hợp lệ cho thao tác này nên được bỏ qua.
          </p>
        )}
      </Dialog>
    </>
  );
}
