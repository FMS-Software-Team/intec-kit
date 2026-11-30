import {
  AlertTriangle, Ban, CheckCircle2, Clock, CircleDashed, Loader2, PauseCircle, ShieldAlert, ThumbsUp,
} from 'lucide-react';
import type { TodoView } from './types';

export type Tone = 'attention' | 'progress' | 'ok' | 'danger' | 'muted';

export interface UiStatus {
  /** Why the row appears under "Cần bạn xử lý", or null when it does not. */
  attention: 'approve' | 'waiting' | 'failed' | 'blocked' | 'report-missing' | 'stale' | null;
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
 * One row has many signals (queue state, run phase, agent state, staleness). The
 * dashboard always shows the most urgent one with an icon and a word, never colour alone.
 */
export function statusOf(todo: TodoView): UiStatus {
  const run = todo.run;
  if (todo.state === 'failed') {
    return { attention: 'failed', key: 'failed', label: 'Thất bại', tone: 'danger', Icon: ICONS.failed };
  }
  if (todo.state === 'blocked') {
    return { attention: 'blocked', key: 'blocked', label: 'Bị chặn', tone: 'danger', Icon: ICONS.blocked, hint: todo.error ?? undefined };
  }
  if (todo.state === 'cancelled') {
    return { attention: null, key: 'cancelled', label: 'Đã huỷ', tone: 'muted', Icon: ICONS.cancelled };
  }
  if (todo.state === 'approved') {
    return { attention: null, key: 'approved', label: 'Đã duyệt', tone: 'ok', Icon: ICONS.approved };
  }
  if (todo.state === 'ready') {
    return {
      attention: null,
      key: 'ready',
      label: 'Chờ slot',
      tone: 'muted',
      Icon: ICONS.ready,
      hint: todo.after.length ? `sau ${todo.after.map((id) => `#${id}`).join(', ')}` : undefined,
    };
  }
  if (run?.report && run.report.status === 'failed') {
    return { attention: 'failed', key: 'report-failed', label: 'Báo cáo: thất bại', tone: 'danger', Icon: ICONS.failed };
  }
  // A done todo still needs a human: the agent finished, the merge is the user's call.
  if (todo.state === 'done') {
    return { attention: 'approve', key: 'needs-approve', label: 'Chờ duyệt', tone: 'attention', Icon: ICONS.approve };
  }
  if (todo.stale) {
    return {
      attention: 'stale',
      key: 'stale',
      label: 'Đang chạy',
      tone: 'attention',
      Icon: ICONS.stale,
      hint: `có thể treo · ${todo.staleMinutes ?? '?'} phút im lặng`,
    };
  }
  if (run?.reportMissing) {
    return { attention: 'report-missing', key: 'report-missing', label: 'Thiếu báo cáo', tone: 'attention', Icon: ICONS.reportMissing };
  }
  if (run?.phase === 'unreported') {
    return { attention: 'report-missing', key: 'unreported', label: 'Thiếu báo cáo', tone: 'attention', Icon: ICONS.reportMissing };
  }
  const agentWaiting = todo.agentState === 'waiting' || todo.agentState === 'blocked' || run?.phase === 'waiting';
  if (agentWaiting) {
    return { attention: 'waiting', key: 'agent-waiting', label: 'Agent chờ bạn', tone: 'attention', Icon: ICONS.waiting };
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
export const ATTENTION_ORDER: NonNullable<UiStatus['attention']>[] = [
  'waiting', 'approve', 'failed', 'blocked', 'report-missing', 'stale',
];

export function attentionSort(a: TodoView, b: TodoView): number {
  const rank = (todo: TodoView): number => {
    const key = statusOf(todo).attention;
    const at = key ? ATTENTION_ORDER.indexOf(key) : ATTENTION_ORDER.length;
    return at === -1 ? ATTENTION_ORDER.length : at;
  };
  return rank(a) - rank(b) || b.id - a.id;
}

export function isRunning(todo: TodoView): boolean {
  return todo.state === 'running' || todo.state === 'dispatching';
}