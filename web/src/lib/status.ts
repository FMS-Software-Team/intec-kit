import {
  AlertTriangle, Ban, CheckCircle2, CircleDashed, type Clock, Loader2, PauseCircle, ShieldAlert, ThumbsUp,
} from 'lucide-react';
import { attentionReason, type AttentionReason } from './dashboard';
import type { BlockedReason, PreviewData, PreviewPhase, PreviewState, TodoView } from './types';

export type Tone = 'attention' | 'progress' | 'ok' | 'danger' | 'muted';

export interface UiStatus {
  /** Why the row appears under "Cần bạn xử lý", or null when it does not. */
  attention: AttentionReason | null;
  key: string;
  label: string;
  tone: Tone;
  Icon: typeof Clock;
  /** Extra qualifier shown next to the label, e.g. "có thể treo". */
  hint?: string;
}

const ICONS = {
  approve: ThumbsUp,
  waiting: PauseCircle,
  failed: AlertTriangle,
  blocked: Ban,
  reportMissing: ShieldAlert,
  working: Loader2,
  stale: AlertTriangle,
  ready: CircleDashed,
  done: CheckCircle2,
  cancelled: Ban,
  approved: CheckCircle2,
} as const;

export const PREVIEW_PHASE_LABELS: Record<PreviewState, string> = {
  queued: 'Chờ slot',
  running: 'Đang chạy',
  linting: 'Đang lint',
  fixing: 'Worker đang sửa',
  building: 'Đang build preview',
  starting: 'Đang khởi động',
  testing: 'Đang AI test',
  reviewing: 'Đang review',
  pr_open: 'PR đang mở',
  ready: 'Sẵn sàng',
  blocked: 'Bị chặn',
  merged: 'Đã merge',
  cancelled: 'Đã huỷ',
};

export const BLOCKED_REASON_LABELS: Record<BlockedReason, string> = {
  'preview-config': 'Lỗi cấu hình preview',
  infrastructure: 'Lỗi hạ tầng Docker',
  proxy: 'Lỗi Caddy proxy',
  lint: 'Lỗi lint/typecheck',
  push: 'Lỗi git push',
  rebase: 'Xung đột rebase',
  ci: 'CI thất bại',
  'test-fail': 'AI test thất bại',
  review: 'Review chưa thống nhất',
  'pr-closed': 'PR đã đóng',
  'pr-in-use': 'PR đang gắn preview khác',
  'pr-foreign': 'PR có sẵn thuộc repo khác',
  'pr-base-mismatch': 'PR có sẵn sai nhánh base',
  capacity: 'Quá giới hạn tài nguyên',
  disk: 'Thiếu dung lượng ổ đĩa',
  'verify-spec': 'Thiếu hoặc sai khối verify',
  reconcile: 'Sai lệch container preview',
};

export function blockedReasonLabel(reason: BlockedReason | string | null | undefined): string {
  if (!reason) return 'Bị chặn';
  return (BLOCKED_REASON_LABELS as Record<string, string>)[reason] ?? reason;
}

export function previewPhaseTone(phase: PreviewState | PreviewPhase | string): Tone {
  switch (phase) {
    case 'ready':
    case 'merged':
    case 'pr-ready':
      return 'ok';
    case 'blocked':
      return 'danger';
    case 'queued':
    case 'fixing':
    case 'pr_open':
      return 'attention';
    case 'cancelled':
      return 'muted';
    default:
      return 'progress';
  }
}

export function previewPhaseLabel(
  phase: PreviewState | PreviewPhase | string,
  round?: number,
  maxRounds?: number,
): string {
  const max = maxRounds && maxRounds > 0 ? maxRounds : 3;
  const currentRound = round !== undefined ? Math.min(round + 1, max) : undefined;
  switch (phase) {
    case 'queued':
      return PREVIEW_PHASE_LABELS.queued;
    case 'running':
      return PREVIEW_PHASE_LABELS.running;
    case 'linting':
      return PREVIEW_PHASE_LABELS.linting;
    case 'building':
    case 'pr-draft':
    case 'preview-building':
      return PREVIEW_PHASE_LABELS.building;
    case 'starting':
      return PREVIEW_PHASE_LABELS.starting;
    case 'testing':
    case 'ai-testing':
      return currentRound !== undefined ? `AI test ${currentRound}/${max}` : PREVIEW_PHASE_LABELS.testing;
    case 'fixing':
      return round !== undefined ? `Worker sửa ${Math.min(round, max)}/${max}` : PREVIEW_PHASE_LABELS.fixing;
    case 'reviewing':
      return PREVIEW_PHASE_LABELS.reviewing;
    case 'pr_open':
      return PREVIEW_PHASE_LABELS.pr_open;
    case 'ready':
    case 'pr-ready':
      return PREVIEW_PHASE_LABELS.ready;
    case 'merged':
      return PREVIEW_PHASE_LABELS.merged;
    case 'blocked':
      return PREVIEW_PHASE_LABELS.blocked;
    case 'cancelled':
      return PREVIEW_PHASE_LABELS.cancelled;
    default:
      return 'Preview';
  }
}

/** Human-readable Vietnamese label for a todo's Docker preview substate. */
export function previewStatusLabel(preview: PreviewData): string {
  return previewPhaseLabel(preview.phase, preview.round, preview.maxRounds);
}

/**
 * One row has many signals (queue state, run phase, agent state, staleness). The reason
 * comes from `attentionReason()` in dashboard.ts so the badge, the cards and the chips all
 * count the same rows; this function only picks the icon, label and wording.
 */
export function statusOf(todo: TodoView): UiStatus {
  const run = todo.run;
  const attention = attentionReason(todo);
  if (todo.state === 'failed') {
    return { attention, key: 'failed', label: 'Thất bại', tone: 'danger', Icon: ICONS.failed };
  }
  if (todo.state === 'blocked') {
    const reasonText = todo.preview?.blockedReason ? blockedReasonLabel(todo.preview.blockedReason) : null;
    const message = todo.preview?.blockedMessage ?? todo.error ?? null;
    const hint = reasonText && message ? `${reasonText} · ${message}` : reasonText ?? message ?? undefined;
    return { attention, key: 'blocked', label: 'Bị chặn', tone: 'danger', Icon: ICONS.blocked, hint };
  }
  if (todo.state === 'cancelled') {
    return { attention, key: 'cancelled', label: 'Đã huỷ', tone: 'muted', Icon: ICONS.cancelled };
  }
  if (todo.state === 'approved') {
    return { attention, key: 'approved', label: 'Đã duyệt', tone: 'ok', Icon: ICONS.approved };
  }
  if (todo.state === 'ready') {
    return {
      attention,
      key: 'ready',
      label: 'Chờ slot',
      tone: 'muted',
      Icon: ICONS.ready,
      hint: todo.after.length ? `sau ${todo.after.map((id) => `#${id}`).join(', ')}` : undefined,
    };
  }
  if (todo.preview) {
    const label = previewStatusLabel(todo.preview);
    const tone = previewPhaseTone(todo.preview.phase);
    const activePhase =
      todo.preview.phase === 'linting'
      || todo.preview.phase === 'building'
      || todo.preview.phase === 'starting'
      || todo.preview.phase === 'testing'
      || todo.preview.phase === 'fixing'
      || todo.preview.phase === 'reviewing';
    const icon = todo.preview.phase === 'queued' ? ICONS.ready : activePhase ? ICONS.working : ICONS.done;
    return {
      attention,
      key: `preview-${todo.preview.phase}`,
      label,
      tone,
      Icon: icon,
      hint: todo.preview.previewUrl ?? todo.previewUrl ?? undefined,
    };
  }
  // The agent stopped; the project's own verify commands have not concluded yet.
  if (todo.state === 'work-done') {
    return {
      attention: null,
      key: 'work-done',
      label: 'Chờ verify',
      tone: 'progress',
      Icon: ICONS.done,
      hint: `intec todo verify ${todo.id}`,
    };
  }
  if (todo.state === 'verify-queued') {
    return {
      attention: null,
      key: 'verify-queued',
      label: 'Chờ tài nguyên',
      tone: 'muted',
      Icon: ICONS.ready,
      hint: todo.error ?? undefined,
    };
  }
  if (attention === 'failed') {
    return { attention, key: 'report-failed', label: 'Báo cáo: thất bại', tone: 'danger', Icon: ICONS.failed };
  }
  // A done todo still needs a human: the agent finished, the merge is the user's call.
  if (attention === 'approve') {
    return { attention, key: 'needs-approve', label: 'Chờ duyệt', tone: 'attention', Icon: ICONS.approve };
  }
  if (attention === 'stale') {
    return {
      attention,
      key: 'stale',
      label: 'Đang chạy',
      tone: 'attention',
      Icon: ICONS.stale,
      hint: `có thể treo · ${todo.staleMinutes ?? '?'} phút im lặng`,
    };
  }
  if (attention === 'report-missing') {
    return { attention, key: 'report-missing', label: 'Thiếu báo cáo', tone: 'attention', Icon: ICONS.reportMissing };
  }
  if (attention === 'waiting') {
    return { attention, key: 'agent-waiting', label: 'Agent chờ bạn', tone: 'attention', Icon: ICONS.waiting };
  }
  // The agent finished, but the queue is only reconciled by `intec todo run`, so the todo
  // cannot be approved yet. Say that instead of promising an approval that would be refused.
  if (run?.phase === 'done') {
    return {
      attention: null,
      key: 'run-done',
      label: 'Xong, chờ đồng bộ',
      tone: 'progress',
      Icon: ICONS.done,
      hint: 'intec todo run',
    };
  }
  return {
    attention: null,
    key: 'working',
    label: todo.state === 'dispatching' ? 'Đang giao' : 'Đang chạy',
    tone: 'progress',
    Icon: ICONS.working,
    hint: run?.phase === 'starting' ? 'khởi động' : undefined,
  };
}

export const TONE_CLASS: Record<Tone, string> = {
  attention: 'text-attention',
  progress: 'text-progress',
  ok: 'text-accent',
  danger: 'text-danger',
  muted: 'text-ink-faint',
};

export const TONE_BG: Record<Tone, string> = {
  attention: 'bg-attention/12 border-attention/35',
  progress: 'bg-progress/12 border-progress/35',
  ok: 'bg-accent/12 border-accent/35',
  danger: 'bg-danger/12 border-danger/35',
  muted: 'bg-panel-2 border-line',
};

/** The reasons the overview page groups under "Cần bạn xử lý", in display order. */
export const ATTENTION_ORDER: AttentionReason[] = [
  'waiting', 'approve', 'failed', 'blocked', 'report-missing', 'stale',
];

export function attentionSort(a: TodoView, b: TodoView): number {
  const rank = (todo: TodoView): number => {
    const key = attentionReason(todo);
    const at = key ? ATTENTION_ORDER.indexOf(key) : ATTENTION_ORDER.length;
    return at === -1 ? ATTENTION_ORDER.length : at;
  };
  return rank(a) - rank(b) || b.id - a.id;
}

export function isRunning(todo: TodoView): boolean {
  return todo.state === 'running' || todo.state === 'dispatching';
}
