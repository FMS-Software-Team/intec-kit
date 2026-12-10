import type {
  CapacityWarnLevel,
  KanbanColumn,
  PreviewState,
  QueueWaitType,
  TodoView,
} from './types';

export const KANBAN_COLUMNS = [
  'Queue',
  'Running',
  'Build/Test',
  'Fixing',
  'Review',
  'Ready',
  'Blocked',
] as const satisfies readonly KanbanColumn[];

export const KANBAN_COLUMN_LABELS: Record<KanbanColumn, string> = {
  Queue: 'Hàng đợi',
  Running: 'Đang chạy',
  'Build/Test': 'Build / AI Test',
  Fixing: 'Đang sửa',
  Review: 'Review / PR',
  Ready: 'Sẵn sàng',
  Blocked: 'Bị chặn',
  Archived: 'Đã lưu trữ',
};

/** Maps the 13-state PreviewState projection to the 7 active Kanban columns (mirrors `src/preview-view.ts`). */
export function kanbanColumnOf(state: PreviewState): KanbanColumn {
  switch (state) {
    case 'queued':
      return 'Queue';
    case 'running':
    case 'linting':
      return 'Running';
    case 'building':
    case 'starting':
    case 'testing':
      return 'Build/Test';
    case 'fixing':
      return 'Fixing';
    case 'reviewing':
    case 'pr_open':
      return 'Review';
    case 'ready':
      return 'Ready';
    case 'blocked':
      return 'Blocked';
    case 'merged':
    case 'cancelled':
      return 'Archived';
  }
}

/** Fallback projection from a raw snapshot `TodoView` when `/api/todos` summary has not loaded yet. */
export function projectTodoPreviewState(todo: TodoView): PreviewState {
  if (todo.state === 'cancelled') return 'cancelled';
  if (todo.state === 'approved') return 'merged';
  if (todo.state === 'blocked' || todo.state === 'failed') return 'blocked';
  const phase: string | undefined = todo.preview?.phase;
  if (phase) {
    switch (phase) {
      case 'queued':
      case 'running':
      case 'linting':
      case 'fixing':
      case 'building':
      case 'starting':
      case 'testing':
      case 'reviewing':
      case 'pr_open':
      case 'ready':
      case 'blocked':
      case 'merged':
      case 'cancelled':
        return phase;
      case 'preview-building':
      case 'pr-draft':
        return 'building';
      case 'ai-testing':
        return 'testing';
      case 'pr-ready':
        return 'ready';
    }
  }
  if (todo.review?.state === 'running' || todo.review?.state === 'queued') return 'reviewing';
  if (todo.state === 'done') return 'ready';
  if (todo.state === 'running' || todo.state === 'dispatching') return 'running';
  return 'queued';
}

export function stripUrlCredentials(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    parsed.username = '';
    parsed.password = '';
    return parsed.toString().replace(/\/$/, '');
  } catch {
    return raw.replace(/(https?:\/\/)[^:@/\s]+:[^@/\s]+@/gi, '$1');
  }
}

export function queueWaitBadge(waitType: QueueWaitType | null | undefined): string | null {
  switch (waitType) {
    case 'worker-slot':
      return 'chờ worker slot';
    case 'build-slot':
      return 'chờ build slot';
    case 'tester-slot':
      return 'chờ tester slot';
    case 'backend-after':
      return 'chờ backend';
    default:
      return null;
  }
}

export function resourceWarningLevel(ratio: number): CapacityWarnLevel {
  if (!Number.isFinite(ratio) || ratio < 0.75) return 'ok';
  if (ratio >= 0.9) return 'warn90';
  return 'warn75';
}

export function formatPhaseDuration(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return 'n/a';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return sec === 0 ? `${min}m` : `${min}m ${sec}s`;
}

export function formatEtaDuration(etaSec: number | null | undefined): string {
  if (typeof etaSec !== 'number' || !Number.isFinite(etaSec) || etaSec < 0) return '—';
  if (etaSec < 60) return `${Math.round(etaSec)}s`;
  const min = Math.floor(etaSec / 60);
  const sec = Math.round(etaSec % 60);
  return sec === 0 ? `${min}p` : `${min}p ${sec}s`;
}

export function formatBytesMb(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return 'n/a';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.round(mb)} MB`;
}
