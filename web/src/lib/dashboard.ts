/**
 * Pure dashboard derivations, shared by the sidebar badge, the overview stat cards, the
 * filter chips and the table. No React or icon imports, so the numbers and the rows can be
 * unit-tested without a DOM and can never drift apart.
 */
import type { RunState, TodoView } from './types';
import type { TodoFilter } from './url-state';

/** Why a row asks a person for something. Derived once, reused by statusOf() and counts. */
export type AttentionReason = 'approve' | 'waiting' | 'failed' | 'blocked' | 'report-missing' | 'stale';

/** The four disjoint buckets behind the status chips; every todo lands in exactly one. */
export type TodoBucket = 'approve' | 'problem' | 'running' | 'closed';

export type TodoSort = 'id' | 'updated' | 'status';
export type SortDir = 'asc' | 'desc';

export interface DashboardCounts {
  total: number;
  /** `done` and not approved yet. */
  approve: number;
  /** failed, blocked, or a run with a failed/missing report. */
  problem: number;
  /** ready, dispatching or running (queued work counts as in flight). */
  running: number;
  /** approved or cancelled. */
  closed: number;
  /** Rows the overview lists under "Cần bạn xử lý"; equals the attention section count. */
  needsYou: number;
  /** Rows with a live agent process, i.e. the ones that occupy a parallel slot. */
  active: number;
  /** Rows where the agent is waiting for a person (needsInput / Orca waiting). */
  needsInput: number;
}

/** True when the agent stopped and wants an answer, not when the queue merely waits. */
export function agentNeedsInput(todo: TodoView): boolean {
  if (todo.needsInput === true) return true;
  if (todo.agentState === 'waiting' || todo.agentState === 'blocked') return true;
  return todo.run?.phase === 'waiting';
}

/**
 * The single attention classifier. `statusOf()` turns the reason into an icon and a label;
 * the counts use the same function, so a row can never be "chờ duyệt" in one place and
 * something else in another.
 */
export function attentionReason(todo: TodoView): AttentionReason | null {
  if (todo.state === 'failed') return 'failed';
  if (todo.state === 'blocked') return 'blocked';
  if (todo.state === 'cancelled' || todo.state === 'approved' || todo.state === 'ready') return null;
  if (todo.run?.report?.status === 'failed') return 'failed';
  if (todo.state === 'done') return 'approve';
  if (todo.stale) return 'stale';
  if (todo.run?.reportMissing || todo.run?.phase === 'unreported') return 'report-missing';
  if (agentNeedsInput(todo)) return 'waiting';
  return null;
}

/** One bucket per todo, with problems winning over everything else. */
export function bucketOf(todo: TodoView): TodoBucket {
  const reason = attentionReason(todo);
  if (todo.state === 'failed' || todo.state === 'blocked') return 'problem';
  if (reason === 'failed' || reason === 'blocked' || reason === 'report-missing') return 'problem';
  if (todo.state === 'done') return 'approve';
  if (todo.state === 'approved' || todo.state === 'cancelled') return 'closed';
  return 'running';
}

export function isActiveRun(todo: TodoView): boolean {
  return todo.state === 'running' || todo.state === 'dispatching';
}

export function countTodos(todos: TodoView[]): DashboardCounts {
  const counts: DashboardCounts = {
    total: 0, approve: 0, problem: 0, running: 0, closed: 0,
    needsYou: 0, active: 0, needsInput: 0,
  };
  for (const todo of todos) {
    counts.total += 1;
    counts[bucketOf(todo)] += 1;
    if (attentionReason(todo) !== null) counts.needsYou += 1;
    if (isActiveRun(todo)) counts.active += 1;
    if (agentNeedsInput(todo)) counts.needsInput += 1;
  }
  return counts;
}

/** The alias the empty state should suggest; the URL project wins over the first project. */
export function emptyAlias(project: string, projects: { name: string }[]): string {
  return project.trim() || projects[0]?.name || 'intec-kit';
}

const BUCKET_RANK: Record<TodoBucket, number> = { problem: 0, approve: 1, running: 2, closed: 3 };

/** Filter, search and sort the rows; the server mirrors this in `src/dashboard/ax.ts`. */
export function selectTodos(
  todos: TodoView[],
  query: { filter?: TodoFilter; project?: string; q?: string; sort?: TodoSort; dir?: SortDir } = {},
): TodoView[] {
  const filter = query.filter ?? 'all';
  const project = (query.project ?? '').trim();
  const needle = (query.q ?? '').trim().toLowerCase();
  const rows = todos
    .filter((todo) => filter === 'all' || bucketOf(todo) === filter)
    .filter((todo) => !project || todo.projects.includes(project))
    .filter((todo) => {
      if (!needle) return true;
      const hay = `#${todo.id} ${todo.name} ${todo.projects.join(' ')} ${todo.branch ?? ''} ${todo.model ?? ''} ${todo.runner?.model ?? ''} ${todo.run?.model ?? ''}`;
      return hay.toLowerCase().includes(needle);
    });
  return sortTodos(rows, query.sort ?? 'id', query.dir ?? 'desc');
}

function sortValue(todo: TodoView, sort: TodoSort): number {
  if (sort === 'id') return todo.id;
  if (sort === 'status') return BUCKET_RANK[bucketOf(todo)];
  const stamp = todo.run?.lastActivity?.at ?? todo.run?.updatedAt ?? todo.createdAt;
  const at = Date.parse(stamp);
  return Number.isNaN(at) ? 0 : at;
}

/** Stable sort with the id as the tie-breaker, so rows never jump between renders. */
export function sortTodos(todos: TodoView[], sort: TodoSort, dir: SortDir): TodoView[] {
  const sign = dir === 'asc' ? 1 : -1;
  return [...todos].sort((a, b) => sign * (sortValue(a, sort) - sortValue(b, sort)) || b.id - a.id);
}

/** Drop the provider prefix so the dense table stays readable; the full ref stays in `title`. */
export function shortModel(ref: string | null | undefined): string {
  if (!ref) return '';
  const trimmed = ref.trim();
  const slash = trimmed.lastIndexOf('/');
  return slash === -1 ? trimmed : trimmed.slice(slash + 1);
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} giây`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} phút`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} giờ` : `${hours} giờ ${rest} phút`;
}

/** How long the run has been going: startedAt → lastActivity, or null before any activity. */
export function runDuration(run: RunState | null): string | null {
  if (!run?.lastActivity) return null;
  const start = Date.parse(run.startedAt);
  const end = Date.parse(run.lastActivity.at);
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return null;
  return formatDuration(end - start);
}

/** `IK-3` style key found in the todo name or branch, for the drawer's link block. */
export function jiraKey(todo: Pick<TodoView, 'name' | 'branch'>): string | null {
  const match = `${todo.name} ${todo.branch ?? ''}`.match(/\b[A-Z][A-Z0-9]+-\d+\b/);
  return match ? match[0] : null;
}

export interface ReviewMark {
  label: string;
  tone: 'accent' | 'danger' | 'progress';
  title: string;
}

/** Compact review verdict for the table; null when the todo never ran a review. */
export function reviewLabelOf(todo: Pick<TodoView, 'review'>): ReviewMark | null {
  const review = todo.review;
  if (!review) return null;
  if (review.state === 'agreed') {
    return { label: 'Đã chốt', tone: 'accent', title: `Review đồng ý sau ${review.round} lượt (attempt ${review.attempt})` };
  }
  if (review.state === 'blocked') {
    return { label: 'Chặn', tone: 'danger', title: review.error ?? `Review dừng sau ${review.round} lượt (attempt ${review.attempt})` };
  }
  if (review.state === 'queued') {
    return { label: 'Chờ review', tone: 'progress', title: `Đã xếp review attempt ${review.attempt}` };
  }
  if (review.state === 'running') {
    return { label: 'Đang review', tone: 'progress', title: `Vòng ${review.round} · attempt ${review.attempt}` };
  }
  return null;
}
