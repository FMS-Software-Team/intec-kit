import {
  AlertTriangle, Ban, CheckCircle2, Clock, CircleDashed, Loader2, PauseCircle, ShieldAlert, ThumbsUp,
} from 'lucide-react';
import { attentionReason, type AttentionReason } from './dashboard';
import type { TodoView } from './types';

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

/**
 * One row has many signals (queue state, run phase, agent state, staleness). The reason
 * comes from `attentionReason()` in dashboard.ts so the badge, the cards and the chips all
 * count the same rows; this function only picks the icon, label and wording.
 */
/** The substate labels the queue and the notify texts share (R14). */
export function previewStatusLabel(preview: NonNullable<TodoView['preview']>): string {
  const round = Math.min(preview.round + 1, preview.maxRounds);
  switch (preview.phase) {
    case 'pr-draft': return 'Chuẩn bị PR';
    case 'preview-building': return 'Đang build preview';
    case 'ai-testing': return `AI test ${round}/${preview.maxRounds}`;
    case 'fixing': return `Worker sửa ${Math.min(preview.round, preview.maxRounds)}/${preview.maxRounds}`;
    case 'reviewing': return 'Đang review';
    case 'pr-ready': return 'PR sẵn sàng';
    default: return 'Preview';
  }
}

export function statusOf(todo: TodoView): UiStatus {
  const run = todo.run;
  const attention = attentionReason(todo);
  if (todo.state === 'failed') {
    return { attention, key: 'failed', label: 'Thất bại', tone: 'danger', Icon: ICONS.failed };
  }
  if (todo.state === 'blocked') {
    return { attention, key: 'blocked', label: 'Bị chặn', tone: 'danger', Icon: ICONS.blocked, hint: todo.error ?? undefined };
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
  // A Coolify todo waits in work-done while its preview is built and tested.
  if (todo.preview) {
    const label = previewStatusLabel(todo.preview);
    return {
      attention,
      key: `preview-${todo.preview.phase}`,
      label,
      tone: 'progress',
      Icon: ICONS.done,
      hint: todo.preview.previewUrl ?? undefined,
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
