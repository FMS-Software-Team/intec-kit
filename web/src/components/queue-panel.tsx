import { useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Layers,
  Pause,
  Play,
  RotateCcw,
  X,
} from 'lucide-react';
import { api, ApiError } from '../lib/api';
import { relative } from '../lib/format';
import { formatEtaDuration, queueWaitBadge } from '../lib/kanban';
import { projectPauseLabel } from '../lib/queue-labels';
import type { CapacityPayload, QueueItem, QueuePayload, TodoView } from '../lib/types';
import { cn } from '../lib/cn';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Dialog } from './ui/dialog';
import { useToast } from './ui/toast';

interface QueuePanelProps {
  queue: QueuePayload | null;
  capacity: CapacityPayload | null;
  todos: TodoView[];
  onRefresh: () => void;
  onOpenTodo: (todo: TodoView) => void;
}

type QueueConfirmAction =
  | { kind: 'cancel'; item: QueueItem }
  | { kind: 'retry'; item: QueueItem };

export function QueuePanel({
  queue,
  capacity,
  todos,
  onRefresh,
  onOpenTodo,
}: QueuePanelProps) {
  const toast = useToast();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<QueueConfirmAction | null>(null);
  // Resuming is harmless; pausing every project at once is not, so it asks first.
  const [globalPauseOpen, setGlobalPauseOpen] = useState(false);

  const todoById = new Map<number, TodoView>();
  for (const t of todos) todoById.set(t.id, t);

  const projects = Array.from(
    new Set([
      ...(queue?.paused.projects ?? []),
      ...todos.flatMap((t) => t.projects),
    ]),
  ).sort();

  async function toggleGlobalPause(paused: boolean): Promise<void> {
    setBusyKey('global');
    try {
      if (paused) await api.pauseQueue();
      else await api.resumeQueue();
      toast.push(paused ? 'Đã tạm dừng toàn bộ hàng đợi' : 'Đã tiếp tục hàng đợi', 'success');
      onRefresh();
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : 'Không đổi được trạng thái hàng đợi', 'error');
    } finally {
      setBusyKey(null);
    }
  }

  async function toggleProjectPause(project: string, paused: boolean): Promise<void> {
    setBusyKey(`project:${project}`);
    try {
      if (paused) await api.pauseQueue(project);
      else await api.resumeQueue(project);
      toast.push(paused ? `Đã tạm dừng hàng đợi ${project}` : `Đã tiếp tục ${project}`, 'success');
      onRefresh();
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : 'Thao tác thất bại', 'error');
    } finally {
      setBusyKey(null);
    }
  }

  async function adjustPriority(id: number, priority: number): Promise<void> {
    setBusyKey(`prio:${id}`);
    try {
      await api.setTodoPriority(id, priority);
      toast.push(`Đã đặt ưu tiên #${id} = ${priority}`, 'success');
      onRefresh();
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : 'Không đổi được độ ưu tiên', 'error');
    } finally {
      setBusyKey(null);
    }
  }

  async function runConfirmed(): Promise<void> {
    if (!confirm) return;
    setBusyKey(`${confirm.kind}:${confirm.item.id}`);
    try {
      if (confirm.kind === 'cancel') {
        await api.cancel(confirm.item.id);
        toast.push(`Đã huỷ #${confirm.item.id}`, 'info');
      } else {
        await api.retry(confirm.item.id);
        toast.push(`Đã retry #${confirm.item.id}`, 'success');
      }
      setConfirm(null);
      onRefresh();
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : 'Thao tác thất bại', 'error');
    } finally {
      setBusyKey(null);
    }
  }

  const globalPaused = queue?.paused.global ?? false;
  const slots = queue?.slots;

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold tracking-tight text-ink">
            <Layers size={16} className="text-accent" /> Điều phối slot
          </h2>
          <p className="mt-0.5 text-xs text-ink-dim">
            Theo dõi thứ tự FIFO, ETA p50 (hiện dấu gạch khi chưa đủ 5 mẫu build), tạm dừng và độ ưu tiên.
          </p>
        </div>

        <Button
          size="sm"
          variant={globalPaused ? 'primary' : 'danger'}
          disabled={busyKey !== null}
          onClick={() => {
            if (globalPaused) void toggleGlobalPause(false);
            else setGlobalPauseOpen(true);
          }}
        >
          {globalPaused ? <Play size={13} /> : <Pause size={13} />}
          {globalPaused ? 'Tiếp tục hàng đợi' : 'Tạm dừng hàng đợi'}
        </Button>
      </div>

      {globalPaused ? (
        <div className="rounded-lg border border-attention/50 bg-attention/10 px-3.5 py-2.5 text-xs text-attention">
          Hàng đợi toàn cục đang tạm dừng. Worker mới sẽ không nhận todo cho tới khi bạn bấm Tiếp tục.
        </div>
      ) : null}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="rounded-lg border border-line bg-panel p-3">
          <div className="text-xs text-ink-faint">Slot worker</div>
          <div className="mt-1 font-mono text-lg font-semibold text-ink num">
            {slots ? `${slots.workerUsed}/${slots.workerTotal}` : '0/0'}
          </div>
        </div>
        <div className="rounded-lg border border-line bg-panel p-3">
          <div className="text-xs text-ink-faint">Slot build preview</div>
          <div className="mt-1 font-mono text-lg font-semibold text-ink num">
            {slots ? `${slots.previewBuildUsed}/${slots.previewBuildTotal}` : '0/1'}
          </div>
        </div>
        <div className="rounded-lg border border-line bg-panel p-3">
          <div className="text-xs text-ink-faint">Ngân sách CPU</div>
          <div className="mt-1 font-mono text-lg font-semibold text-ink num">
            {slots ? `${slots.cpuBudgetUsed}/${slots.cpuBudgetTotal}` : '0/0'}
          </div>
        </div>
        <div className="rounded-lg border border-line bg-panel p-3">
          <div className="text-xs text-ink-faint">intec-preview.slice</div>
          <div className="mt-1 flex items-center gap-2">
            <Badge tone={capacity?.slice?.status === 'active' ? 'accent' : 'attention'}>
              {capacity?.slice?.status ?? 'none'}
            </Badge>
            <span className="font-mono text-xs text-ink-dim num">
              {slots ? `${slots.runningPreviewsUsed}/${slots.maxRunningPreviews} preview` : ''}
            </span>
          </div>
        </div>
      </div>

      {projects.length > 0 ? (
        <div className="rounded-lg border border-line bg-panel p-3">
          <div className="mb-2 text-xs font-medium text-ink-dim">Tạm dừng theo dự án</div>
          <div className="flex flex-wrap gap-2">
            {projects.map((project) => {
              const paused = queue?.paused.projects.includes(project) ?? false;
              return (
                <button
                  key={project}
                  type="button"
                  disabled={busyKey !== null}
                  onClick={() => void toggleProjectPause(project, !paused)}
                  className={cn(
                    'inline-flex min-h-[var(--control-h-sm)] cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 font-mono text-xs transition-colors',
                    paused
                      ? 'border-attention/60 bg-attention/15 text-attention'
                      : 'border-line bg-sunken text-ink-dim hover:text-ink',
                  )}
                >
                  {paused ? <Play size={11} /> : <Pause size={11} />}
                  <span>{project}</span>
                  <span>{projectPauseLabel(paused)}</span>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      <div className="overflow-x-auto rounded-lg border border-line bg-panel">
        {!queue || queue.queue.length === 0 ? (
          <div className="px-4 py-8 text-center text-xs text-ink-faint">
            Hiện không có todo nào đang chờ slot.
          </div>
        ) : (
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-line bg-sunken text-xs text-ink-faint">
                <th className="px-3 py-2 font-medium">Vị trí</th>
                <th className="px-3 py-2 font-medium">Todo</th>
                <th className="px-3 py-2 font-medium">Dự án</th>
                <th className="px-3 py-2 font-medium">Lý do chờ</th>
                <th className="px-3 py-2 font-medium">Ưu tiên</th>
                <th className="px-3 py-2 font-medium">ETA</th>
                <th className="px-3 py-2 font-medium">Chờ từ</th>
                <th className="px-3 py-2 font-medium text-right">Thao tác</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {queue.queue.map((entry) => {
                const todo = todoById.get(entry.id) ?? null;
                const title = entry.title ?? todo?.name ?? `Todo #${entry.id}`;
                const project = entry.project ?? todo?.projects[0] ?? '-';
                const waitText = queueWaitBadge(entry.waitType) ?? entry.waitType;
                return (
                  <tr key={`${entry.id}-${entry.waitType}`} className="hover:bg-panel-2/60">
                    <td className="px-3 py-2.5 font-mono text-ink-dim num">#{entry.position}</td>
                    <td className="px-3 py-2.5">
                      {todo ? (
                        <button
                          type="button"
                          onClick={() => onOpenTodo(todo)}
                          className="cursor-pointer text-left font-medium text-ink hover:text-accent"
                        >
                          <span className="mr-1.5 font-mono text-ink-faint num">#{entry.id}</span>
                          {title}
                        </button>
                      ) : (
                        <span className="font-medium text-ink">#{entry.id} {title}</span>
                      )}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-accent">{project}</td>
                    <td className="px-3 py-2.5">
                      <Badge tone="attention">{waitText}</Badge>
                    </td>
                    <td className="px-3 py-2.5">
                      <div className="inline-flex items-center gap-1 font-mono num">
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={`Giảm ưu tiên #${entry.id}`}
                          disabled={busyKey !== null}
                          onClick={() => void adjustPriority(entry.id, entry.priority - 1)}
                        >
                          <ArrowDown size={11} />
                        </Button>
                        <span className="min-w-[24px] text-center text-ink">{entry.priority}</span>
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={`Tăng ưu tiên #${entry.id}`}
                          disabled={busyKey !== null}
                          onClick={() => void adjustPriority(entry.id, entry.priority + 1)}
                        >
                          <ArrowUp size={11} />
                        </Button>
                      </div>
                    </td>
                    <td className="px-3 py-2.5 font-mono text-ink-dim num" data-testid={`queue-eta-${entry.id}`}>
                      {formatEtaDuration(entry.etaSec)}
                    </td>
                    <td className="px-3 py-2.5 text-ink-faint">{relative(entry.waitingSince)}</td>
                    <td className="px-3 py-2.5 text-right">
                      <div className="inline-flex items-center gap-1">
                        {todo?.state === 'failed' ? (
                          <Button
                            size="sm"
                            variant="default"
                            disabled={busyKey !== null}
                            onClick={() => setConfirm({ kind: 'retry', item: entry })}
                          >
                            <RotateCcw size={11} /> Retry
                          </Button>
                        ) : null}
                        <Button
                          size="sm"
                          variant="ghost"
                          className="text-danger hover:text-danger"
                          disabled={busyKey !== null}
                          onClick={() => setConfirm({ kind: 'cancel', item: entry })}
                        >
                          <X size={11} /> Huỷ
                        </Button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <Dialog
        open={globalPauseOpen}
        onClose={() => busyKey === null && setGlobalPauseOpen(false)}
        title="Tạm dừng hàng đợi?"
        description="Mọi dự án sẽ ngừng nhận todo mới cho tới khi tiếp tục."
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" disabled={busyKey !== null} onClick={() => setGlobalPauseOpen(false)}>
              Huỷ
            </Button>
            <Button
              variant="danger"
              size="sm"
              disabled={busyKey !== null}
              onClick={() => {
                setGlobalPauseOpen(false);
                void toggleGlobalPause(true);
              }}
            >
              Tạm dừng
            </Button>
          </div>
        }
      >
        <p className="text-xs text-ink-dim">
          Todo đang chạy vẫn tiếp tục tới khi xong; chỉ việc giao todo mới bị dừng. Bấm Tiếp tục hàng đợi để chạy lại.
        </p>
      </Dialog>

      <Dialog
        open={confirm !== null}
        onClose={() => busyKey === null && setConfirm(null)}
        title={
          confirm?.kind === 'cancel'
            ? `Huỷ todo #${confirm.item.id}`
            : confirm?.kind === 'retry'
              ? `Retry todo #${confirm.item.id}`
              : ''
        }
        description={
          confirm?.kind === 'cancel'
            ? 'Todo sẽ chuyển sang cancelled.'
            : 'Đưa todo về trạng thái ready để chạy lại.'
        }
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setConfirm(null)}>
              Đóng
            </Button>
            <Button
              variant={confirm?.kind === 'cancel' ? 'danger' : 'primary'}
              size="sm"
              disabled={busyKey !== null}
              onClick={() => void runConfirmed()}
            >
              Xác nhận
            </Button>
          </div>
        }
      >
        <p className="text-xs text-ink-dim">
          Todo #{confirm?.item.id}: {confirm?.item.title ?? ''}
        </p>
      </Dialog>
    </section>
  );
}
