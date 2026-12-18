import { useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Check,
  Clock,
  Cpu,
  ExternalLink,
  RotateCcw,
  Send,
  ShieldAlert,
  X,
} from 'lucide-react';
import { api, ApiError } from '../lib/api';
import { relative } from '../lib/format';
import {
  formatBytesMb,
  formatPhaseDuration,
  KANBAN_COLUMNS,
  KANBAN_COLUMN_LABELS,
  kanbanColumnOf,
  projectTodoPreviewState,
  queueWaitBadge,
  stripUrlCredentials,
} from '../lib/kanban';
import { blockedReasonLabel, previewPhaseLabel } from '../lib/status';
import type {
  CapacityWarnLevel,
  KanbanColumn,
  PreviewState,
  QueueItem,
  QueuePayload,
  TodoSummaryItem,
  TodoView,
} from '../lib/types';
import { cn } from '../lib/cn';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Dialog } from './ui/dialog';
import { useToast } from './ui/toast';
import { ModelRef } from './model-ref';

interface KanbanBoardProps {
  todos: TodoView[];
  summaries?: TodoSummaryItem[];
  queuePayload?: QueuePayload | null;
  onOpen: (todo: TodoView) => void;
  onRefresh: () => void;
}

interface CardModel {
  todo: TodoView;
  summary: TodoSummaryItem | null;
  queueItem: QueueItem | null;
  lifecycleState: PreviewState;
  column: KanbanColumn;
  round: number;
  maxRounds: number;
  previewUrl: string | null;
  basicAuthUser: string | null;
  dbState: string | null;
}

type CardConfirmAction =
  | { kind: 'approve'; todo: TodoView }
  | { kind: 'cancel'; todo: TodoView }
  | { kind: 'retry'; todo: TodoView }
  | { kind: 'close'; todo: TodoView }
  | { kind: 'send'; todo: TodoView };

function closePathsOf(todo: TodoView): string[] {
  return [...new Set([todo.worktreePath, ...(todo.worktrees ?? []), ...(todo.orphanWorktrees ?? [])])]
    .filter((worktree): worktree is string => Boolean(worktree));
}

function warnBadgeTone(level: CapacityWarnLevel | undefined): string {
  if (level === 'warn90') return 'border-danger/50 bg-danger/15 text-danger';
  if (level === 'warn75') return 'border-attention/50 bg-attention/15 text-attention';
  return 'border-line bg-sunken text-ink-dim';
}

function columnToneClass(col: KanbanColumn): string {
  switch (col) {
    case 'Blocked':
      return 'border-danger/40 text-danger';
    case 'Ready':
      return 'border-accent/40 text-accent';
    case 'Fixing':
    case 'Queue':
      return 'border-attention/40 text-attention';
    default:
      return 'border-line text-ink-dim';
  }
}

export function KanbanBoard({
  todos,
  summaries = [],
  queuePayload,
  onOpen,
  onRefresh,
}: KanbanBoardProps) {
  const toast = useToast();
  const [confirm, setConfirm] = useState<CardConfirmAction | null>(null);
  const [sendText, setSendText] = useState('');
  // A close refused over local work asks once more, and only then offers the force pass.
  const [forceClose, setForceClose] = useState(false);
  const [busy, setBusy] = useState(false);

  const summaryMap = new Map<number, TodoSummaryItem>();
  for (const s of summaries) summaryMap.set(s.id, s);

  const queueMap = new Map<number, QueueItem>();
  for (const q of queuePayload?.queue ?? []) queueMap.set(q.id, q);

  const cards: CardModel[] = todos.map((todo) => {
    const summary = summaryMap.get(todo.id) ?? null;
    const lifecycleState = summary?.lifecycleState ?? projectTodoPreviewState(todo);
    const column = summary?.kanbanColumn ?? kanbanColumnOf(lifecycleState);
    const rawPreviewUrl = summary?.previewUrl ?? todo.preview?.previewUrl ?? todo.previewUrl ?? null;
    const previewUrl = stripUrlCredentials(rawPreviewUrl);
    const dbState = summary?.dbState ?? todo.dbState ?? null;
    return {
      todo,
      summary,
      queueItem: queueMap.get(todo.id) ?? null,
      lifecycleState,
      column,
      round: summary?.round ?? todo.preview?.round ?? 0,
      maxRounds: summary?.maxTestRounds ?? todo.preview?.maxRounds ?? 3,
      previewUrl,
      basicAuthUser: summary?.basicAuthUser ?? todo.basicAuthUser ?? null,
      dbState,
    };
  });

  async function runConfirmed(): Promise<void> {
    if (!confirm) return;
    setBusy(true);
    try {
      if (confirm.kind === 'approve') {
        const res = await api.approve(confirm.todo.id);
        toast.push(
          res.unlocked.length > 0
            ? `Đã duyệt #${confirm.todo.id}, mở khoá ${res.unlocked.length} todo`
            : `Đã duyệt #${confirm.todo.id}`,
          'success',
        );
      } else if (confirm.kind === 'cancel') {
        await api.cancel(confirm.todo.id);
        toast.push(`Đã huỷ #${confirm.todo.id}`, 'info');
      } else if (confirm.kind === 'retry') {
        await api.retry(confirm.todo.id);
        toast.push(`Đã đưa #${confirm.todo.id} vào hàng đợi retry`, 'success');
      } else if (confirm.kind === 'close') {
        const res = await api.close(confirm.todo.id, { force: forceClose });
        toast.push(
          res.unlocked.length > 0
            ? `Đã đóng #${confirm.todo.id}, xoá ${res.removed.length} worktree, mở khoá ${res.unlocked.length} todo`
            : `Đã đóng #${confirm.todo.id}, xoá ${res.removed.length} worktree`,
          'success',
        );
      } else if (confirm.kind === 'send') {
        const text = sendText.trim();
        if (!text) return;
        await api.send(confirm.todo.id, text);
        toast.push(`Đã gửi yêu cầu mới cho #${confirm.todo.id}`, 'success');
      }
      setConfirm(null);
      setSendText('');
      onRefresh();
    } catch (err) {
      const details = err instanceof ApiError ? err.details : undefined;
      // A partial close already removed some worktrees, so the card must redraw before the retry.
      if (Array.isArray(details?.removed) && details.removed.length > 0) onRefresh();
      if (confirm.kind === 'close' && details?.uncommitted === true && !forceClose) {
        setForceClose(true);
        return;
      }
      toast.push(err instanceof ApiError ? err.message : 'Thao tác thất bại', 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="w-full max-w-full">
      <div
        className="kanban-scroll flex w-full gap-3 overflow-x-auto pb-3 snap-x snap-mandatory"
        data-testid="kanban-board"
      >
        {KANBAN_COLUMNS.map((col) => {
          const colCards = cards.filter((c) => c.column === col);
          const empty = colCards.length === 0;
          return (
            <section
              key={col}
              aria-label={empty ? `Cột ${col} (trống)` : `Cột ${col}`}
              data-column={col}
              data-empty={empty ? 'true' : undefined}
              className={cn(
                'flex shrink-0 snap-start flex-col rounded-lg border border-line bg-panel p-2.5',
                // An empty column keeps its place in the lifecycle order as a narrow strip,
                // so the four columns with work get the width.
                empty ? 'w-[96px] min-w-[96px]' : 'min-w-[272px] max-w-[320px] flex-1',
              )}
            >
              <header
                className={cn(
                  'flex items-center justify-between gap-2 border-b border-line pb-2',
                  empty ? 'mb-0 flex-col' : 'mb-2.5',
                )}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className={cn('rounded border px-1.5 py-0.5 text-[11px] font-semibold', columnToneClass(col))}>
                      {col}
                    </span>
                    {empty ? null : <span className="truncate text-xs text-ink-dim">{KANBAN_COLUMN_LABELS[col]}</span>}
                  </div>
                </div>
                <span className="num rounded bg-sunken px-1.5 py-0.5 font-mono text-xs text-ink-faint" title={`${colCards.length} todo`}>
                  {colCards.length}
                </span>
              </header>

              <div className="flex flex-1 flex-col gap-2.5">
                {empty ? (
                  <p className="py-4 text-center text-[11px] text-ink-faint">trống</p>
                ) : (
                  colCards.map((card) => {
                    const { todo, summary, queueItem, lifecycleState } = card;
                    const waitBadge = queueWaitBadge(queueItem?.waitType);
                    const model = summary?.model ?? todo.run?.model ?? todo.runner?.model ?? todo.model;
                    const blockedReason = summary?.blockedReason ?? todo.preview?.blockedReason ?? null;
                    const blockedMessage = summary?.blockedMessage ?? todo.preview?.blockedMessage ?? todo.error ?? null;
                    const res = summary?.resources ?? null;
                    const phases = summary?.phaseDurations ?? {};
                    const phaseEntries = Object.entries(phases).filter(
                      (entry): entry is [string, number] => typeof entry[1] === 'number',
                    );
                    const canApprove = todo.state === 'done';
                    const canRetry = todo.state === 'failed';
                    const canCancel = todo.state !== 'approved' && todo.state !== 'cancelled';
                    const closePaths = closePathsOf(todo);
                    const canClose = ['done', 'approved', 'cancelled', 'failed', 'blocked'].includes(todo.state)
                      && closePaths.length > 0;
                    const canSend =
                      todo.state === 'done'
                      || todo.state === 'failed'
                      || (todo.state === 'work-done' && lifecycleState === 'fixing');

                    return (
                      <article
                        key={todo.id}
                        data-todo-id={todo.id}
                        className="flex flex-col gap-2 rounded-md border border-line bg-panel-2 p-2.5 transition-colors hover:border-line-strong"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <button
                            type="button"
                            onClick={() => onOpen(todo)}
                            className="min-w-0 flex-1 cursor-pointer text-left"
                          >
                            <div className="flex flex-wrap items-center gap-1.5 text-xs text-ink-faint">
                              <span className="num font-mono text-ink-dim">#{todo.id}</span>
                              {todo.projects.map((p) => (
                                <span key={p} className="rounded bg-sunken px-1.5 py-0.5 font-mono text-[11px] text-accent">
                                  {p}
                                </span>
                              ))}
                              {card.round > 0 || lifecycleState === 'testing' || lifecycleState === 'fixing' ? (
                                <span className="num rounded bg-sunken px-1.5 py-0.5 font-mono text-[11px] text-ink-dim">
                                  vòng {Math.min(card.round, card.maxRounds)}/{card.maxRounds}
                                </span>
                              ) : null}
                            </div>
                            <h3 className="mt-1 line-clamp-2 text-[13px] font-medium leading-snug text-ink">
                              {todo.name}
                            </h3>
                          </button>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5 text-xs text-ink-dim">
                          <Badge tone={lifecycleState === 'blocked' ? 'danger' : lifecycleState === 'ready' ? 'accent' : 'progress'}>
                            {previewPhaseLabel(lifecycleState, card.round, card.maxRounds)}
                          </Badge>
                          {waitBadge ? <Badge tone="attention">{waitBadge}</Badge> : null}
                          {card.dbState === 'shared' ? (
                            <Badge tone="attention" title="Preview dùng dữ liệu test dùng chung">
                              dữ liệu test, không phải môi trường thật
                            </Badge>
                          ) : null}
                        </div>

                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-xs text-ink-faint">
                          <span>{todo.agent}</span>
                          {model ? <ModelRef value={model} className="max-w-[160px] text-ink-dim" /> : null}
                          <span className="ml-auto inline-flex items-center gap-1 text-[11px]">
                            <Clock size={11} /> {relative(todo.run?.lastActivity?.at ?? todo.createdAt)}
                          </span>
                        </div>

                        {card.previewUrl ? (
                          <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-line bg-sunken px-2 py-1.5 text-xs">
                            <a
                              href={card.previewUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 font-medium text-accent hover:underline"
                            >
                              <ExternalLink size={11} /> Mở preview
                            </a>
                            {card.basicAuthUser ? (
                              <span className="font-mono text-xs text-ink-dim">
                                user: {card.basicAuthUser}
                              </span>
                            ) : null}
                          </div>
                        ) : null}

                        {phaseEntries.length > 0 ? (
                          <div className="flex flex-wrap gap-1 font-mono text-[11px] text-ink-faint">
                            {phaseEntries.map(([phase, ms]) => (
                              <span key={phase} className="rounded bg-sunken px-1.5 py-0.5 num">
                                {phase}: {formatPhaseDuration(ms)}
                              </span>
                            ))}
                          </div>
                        ) : null}

                        {res ? (
                          <div
                            className={cn(
                              'flex flex-wrap items-center gap-2 rounded border px-2 py-1 font-mono text-[11px] num',
                              warnBadgeTone(res.warnLevel),
                            )}
                          >
                            <Cpu size={11} />
                            {res.latest ? (
                              <>
                                <span>CPU {res.latest.cpuPct}%</span>
                                <span>RAM {formatBytesMb(res.latest.memoryBytes)}</span>
                                <span>Disk {formatBytesMb(res.latest.diskDeltaBytes)}</span>
                              </>
                            ) : (
                              <span>Container đã dừng{res.max10m ? ` · max10m ${formatBytesMb(res.max10m.memoryBytes)}` : ''}</span>
                            )}
                          </div>
                        ) : null}

                        {blockedReason || (col === 'Blocked' && blockedMessage) ? (
                          <div className="flex items-start gap-1.5 rounded border border-danger/30 bg-danger/10 px-2 py-1.5 text-xs text-danger">
                            <ShieldAlert size={13} className="mt-0.5 shrink-0" />
                            <div className="min-w-0">
                              <div className="font-medium">{blockedReasonLabel(blockedReason)}</div>
                              {blockedMessage ? <p className="line-clamp-2 text-xs text-ink-dim">{blockedMessage}</p> : null}
                            </div>
                          </div>
                        ) : null}

                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 border-t border-line/70 pt-2">
                          {canApprove ? (
                            <Button
                              size="sm"
                              variant="primary"
                              onClick={() => setConfirm({ kind: 'approve', todo })}
                            >
                              <Check size={12} /> Duyệt
                            </Button>
                          ) : null}
                          {canRetry ? (
                            <Button
                              size="sm"
                              variant="default"
                              onClick={() => setConfirm({ kind: 'retry', todo })}
                            >
                              <RotateCcw size={12} /> Retry
                            </Button>
                          ) : null}
                          {canSend ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => {
                                setSendText('');
                                setConfirm({ kind: 'send', todo });
                              }}
                            >
                              <Send size={12} /> Gửi
                            </Button>
                          ) : null}
                          {canClose ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => {
                                setForceClose(false);
                                setConfirm({ kind: 'close', todo });
                              }}
                            >
                              <Archive size={12} /> Đóng worktree
                            </Button>
                          ) : null}
                          {canCancel ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              className="ml-auto text-danger hover:text-danger"
                              onClick={() => setConfirm({ kind: 'cancel', todo })}
                            >
                              <X size={12} /> Huỷ
                            </Button>
                          ) : null}
                        </div>
                      </article>
                    );
                  })
                )}
              </div>
            </section>
          );
        })}
      </div>
      <p className="text-xs text-ink-faint">
        {KANBAN_COLUMNS.length} cột · kéo ngang hoặc dùng thanh cuộn để xem hết
      </p>

      <Dialog
        open={confirm !== null}
        onClose={() => !busy && setConfirm(null)}
        title={
          confirm?.kind === 'approve'
            ? `Duyệt todo #${confirm.todo.id}`
            : confirm?.kind === 'cancel'
              ? `Huỷ todo #${confirm.todo.id}`
              : confirm?.kind === 'retry'
                ? `Retry todo #${confirm.todo.id}`
                : confirm?.kind === 'close'
                  ? forceClose
                    ? `Vẫn xoá worktree của #${confirm.todo.id}?`
                    : `Đóng worktree của #${confirm.todo.id}`
                  : confirm?.kind === 'send'
                    ? `Gửi yêu cầu cho #${confirm.todo.id}`
                    : ''
        }
        description={
          confirm?.kind === 'approve'
            ? 'Đánh dấu todo đã hoàn tất và mở khoá các todo phụ thuộc.'
            : confirm?.kind === 'cancel'
              ? 'Todo sẽ chuyển sang cancelled và các todo phụ thuộc sẽ bị chặn.'
              : confirm?.kind === 'retry'
                ? 'Đưa todo về trạng thái ready để worker chạy lại.'
                : confirm?.kind === 'close'
                  ? forceClose
                    ? 'Xoá cưỡng bức bỏ toàn bộ thay đổi chưa commit trong worktree; không hoàn tác được.'
                    : 'Orca xoá worktree và nhánh local đã merge của todo này.'
                  : confirm?.kind === 'send'
                    ? 'Gửi hướng dẫn bổ sung trực tiếp vào worker đang xử lý todo.'
                    : undefined
        }
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => setConfirm(null)}>
              Đóng
            </Button>
            <Button
              variant={confirm?.kind === 'cancel' || (confirm?.kind === 'close' && forceClose) ? 'danger' : 'primary'}
              size="sm"
              disabled={busy || (confirm?.kind === 'send' && !sendText.trim())}
              onClick={() => void runConfirmed()}
            >
              {confirm?.kind === 'send' ? 'Gửi yêu cầu' : confirm?.kind === 'close' && forceClose ? 'Vẫn xoá' : 'Xác nhận'}
            </Button>
          </div>
        }
      >
        {confirm?.kind === 'send' ? (
          <textarea
            value={sendText}
            onChange={(e) => setSendText(e.target.value)}
            rows={4}
            placeholder="Nhập hướng dẫn hoặc yêu cầu sửa đổi..."
            className="w-full rounded-md border border-line-strong bg-sunken p-2.5 text-xs text-ink focus:border-accent focus:outline-none"
          />
        ) : confirm?.kind === 'close' ? (
          <div className="space-y-2 text-xs text-ink-dim">
            <div className="flex items-start gap-2 rounded border border-line bg-sunken p-3">
              <AlertTriangle size={15} className="mt-0.5 shrink-0 text-attention" />
              <span>{forceClose ? 'Phần việc chưa commit sẽ mất.' : 'Nhánh local chỉ bị xoá khi Orca chứng minh được nhánh đã merge.'}</span>
            </div>
            <ul className="space-y-1.5">
              {closePathsOf(confirm.todo).map((worktree) => (
                  <li key={worktree} className="break-all rounded border border-line bg-sunken px-2.5 py-1.5 font-mono text-ink-dim">
                    {worktree}
                  </li>
                ))}
            </ul>
          </div>
        ) : (
          <div className="flex items-start gap-2 rounded border border-line bg-sunken p-3 text-xs text-ink-dim">
            <AlertTriangle size={15} className="mt-0.5 shrink-0 text-attention" />
            <span>{confirm?.todo.name}</span>
          </div>
        )}
      </Dialog>
    </div>
  );
}
