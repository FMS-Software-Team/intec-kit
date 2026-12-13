/**
 * Agent-facing (AX) projections of a dashboard snapshot: the bucket/filter rules behind
 * `?filter=`, the slim JSON views, and the per-todo Markdown document.
 *
 * The bucket rules mirror `web/src/lib/dashboard.ts` on purpose: the browser cannot import
 * this module (it lives under `src/`) and the server cannot import the web bundle, so the
 * two copies must change together. Every renderer here is pure except `handoffFiles()`,
 * which only lists a worktree directory.
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadEvidenceBundle, renderEvidenceBundleMarkdown } from '../evidence-bundle.js';
import { KANBAN_COLUMNS, kanbanColumnOf, stripUrlCredentials } from '../preview-view.js';
import type { Snapshot, TodoView } from './snapshot.js';

export { KANBAN_COLUMNS, kanbanColumnOf };

/** Why a row asks a person for something; the four buckets below are disjoint. */
export type AttentionReason = 'approve' | 'waiting' | 'failed' | 'blocked' | 'report-missing' | 'stale';

export type TodoBucket = 'approve' | 'problem' | 'running' | 'closed';
export type TodoFilter = 'all' | TodoBucket;
export type TodoSort = 'id' | 'updated' | 'status';
export type SortDir = 'asc' | 'desc';

export const TODO_FILTERS: readonly TodoFilter[] = ['all', 'running', 'approve', 'problem', 'closed'];
export const TODO_SORTS: readonly TodoSort[] = ['id', 'updated', 'status'];
export const SORT_DIRS: readonly SortDir[] = ['asc', 'desc'];

/** Top-level `/api/state` fields an agent may ask for; `runner` is a shortcut for `settings.runner`. */
export const STATE_FIELDS = [
  'schemaVersion', 'generatedAt', 'settings', 'projects', 'suggestions', 'todos', 'brokenRuns', 'errors', 'runner',
] as const;

export type StateField = typeof STATE_FIELDS[number];

const BUCKET_RANK: Record<TodoBucket, number> = { problem: 0, approve: 1, running: 2, closed: 3 };

/** True when the agent stopped and wants an answer, not when the queue merely waits. */
export function agentNeedsInput(todo: TodoView): boolean {
  if (todo.needsInput === true) return true;
  if (todo.agentState === 'waiting' || todo.agentState === 'blocked') return true;
  return todo.run?.phase === 'waiting';
}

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

export function bucketOf(todo: TodoView): TodoBucket {
  const reason = attentionReason(todo);
  if (todo.state === 'failed' || todo.state === 'blocked') return 'problem';
  if (reason === 'failed' || reason === 'blocked' || reason === 'report-missing') return 'problem';
  if (todo.state === 'done') return 'approve';
  if (todo.state === 'approved' || todo.state === 'cancelled') return 'closed';
  return 'running';
}

export function matchesFilter(todo: TodoView, filter: TodoFilter): boolean {
  return filter === 'all' || bucketOf(todo) === filter;
}

export interface TodoQuery {
  filter?: TodoFilter;
  project?: string;
  q?: string;
  sort?: TodoSort;
  dir?: SortDir;
}

export interface ResolvedTodoQuery extends Required<TodoQuery> {}

/**
 * Read `filter`/`project`/`q`/`sort`/`dir` from a query string with the same validity rules
 * as `web/src/lib/url-state.ts`: an unknown value falls back to the default, never throws.
 */
export function readTodoQuery(params: URLSearchParams): ResolvedTodoQuery {
  const rawFilter = params.get('filter') as TodoFilter | null;
  const rawSort = params.get('sort') as TodoSort | null;
  const rawDir = params.get('dir') as SortDir | null;
  return {
    filter: rawFilter && TODO_FILTERS.includes(rawFilter) ? rawFilter : 'all',
    project: (params.get('project') ?? '').trim(),
    q: (params.get('q') ?? '').trim(),
    sort: rawSort && TODO_SORTS.includes(rawSort) ? rawSort : 'id',
    dir: rawDir && SORT_DIRS.includes(rawDir) ? rawDir : 'desc',
  };
}

/** The last thing that happened to a todo; used by `sort=updated` and the slim `updatedAt`. */
export function updatedAt(todo: TodoView): string {
  return todo.run?.lastActivity?.at ?? todo.run?.updatedAt ?? todo.createdAt;
}

function sortValue(todo: TodoView, sort: TodoSort): number {
  if (sort === 'id') return todo.id;
  if (sort === 'status') return BUCKET_RANK[bucketOf(todo)];
  const at = Date.parse(updatedAt(todo));
  return Number.isNaN(at) ? 0 : at;
}

/** Stable sort with the id as the tie-breaker, so rows never jump between renders. */
export function sortTodos(todos: TodoView[], sort: TodoSort = 'id', dir: SortDir = 'desc'): TodoView[] {
  const sign = dir === 'asc' ? 1 : -1;
  return [...todos].sort((a, b) => sign * (sortValue(a, sort) - sortValue(b, sort)) || b.id - a.id);
}

/** Filter, search and sort in one place, so Markdown and JSON always agree on the rows. */
export function selectTodos(todos: TodoView[], query: TodoQuery = {}): TodoView[] {
  const filter = query.filter ?? 'all';
  const project = (query.project ?? '').trim();
  const needle = (query.q ?? '').trim().toLowerCase();
  const rows = todos
    .filter((todo) => matchesFilter(todo, filter))
    .filter((todo) => !project || todo.projects.includes(project))
    .filter((todo) => {
      if (!needle) return true;
      const hay = `#${todo.id} ${todo.name} ${todo.projects.join(' ')} ${todo.branch ?? ''} ${todo.model ?? ''} ${todo.runner?.model ?? ''} ${todo.run?.model ?? ''}`;
      return hay.toLowerCase().includes(needle);
    });
  return sortTodos(rows, query.sort, query.dir);
}

export interface SlimTodo {
  id: number;
  name: string;
  projects: string[];
  state: TodoView['state'];
  attention: AttentionReason | null;
  review: { state: string };
  notify: { error: string | null };
  updatedAt: string;
}

/** The one-todo shape behind `?view=todos` and `?format=json`: enough to triage, no briefs. */
export function slimTodo(todo: TodoView): SlimTodo {
  return {
    id: todo.id,
    name: todo.name,
    projects: todo.projects,
    state: todo.state,
    attention: attentionReason(todo),
    review: { state: todo.review?.state ?? 'idle' },
    notify: { error: todo.notifyError ?? null },
    updatedAt: updatedAt(todo),
  };
}

export function parseFields(raw: string | null): StateField[] {
  if (!raw) return [];
  const wanted = new Set<StateField>();
  for (const part of raw.split(',')) {
    const name = part.trim();
    if ((STATE_FIELDS as readonly string[]).includes(name)) wanted.add(name as StateField);
  }
  // Keep the snapshot's own order so two equivalent `fields=` lists read the same.
  return STATE_FIELDS.filter((field) => wanted.has(field));
}

/** Keep only the requested top-level fields; an unknown name is dropped, an empty list is `{}`. */
export function pickStateFields(snap: Snapshot, fields: StateField[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (field === 'runner') out.runner = snap.settings.runner;
    else out[field] = snap[field];
  }
  return out;
}

/** Clip a long single field (an error, a mail body) without cutting a surrogate pair. */
export function clip(text: string, limit = 500): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}… (đã cắt, còn ${text.length - limit} ký tự)`;
}

/** A Markdown table cell: a literal pipe would split the row, so escape it. */
export function mdCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/** A fence longer than any backtick run inside `text`, so pasted content cannot close it early. */
export function fenceFor(text: string): string {
  const longest = (text.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0);
  return '`'.repeat(Math.max(3, longest + 1));
}

/** Handoff reports already written into a todo worktree, newest name last. */
export function handoffFiles(worktreePath: string | null): string[] {
  if (!worktreePath) return [];
  const dir = path.join(worktreePath, 'plans', 'reports');
  try {
    return fs.readdirSync(dir)
      .filter((name) => name.startsWith('handoff-') && name.endsWith('.md'))
      .sort()
      .map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

function indented(text: string, prefix = '  > '): string[] {
  return text.split(/\r?\n/).map((line) => `${prefix}${line}`);
}

/**
 * One todo as Markdown, for an agent that has the id and nothing else. Only queue/run
 * fields are printed: no cookie, no password and no environment ever reaches this text.
 */
export function renderTodoMarkdown(todo: TodoView, home?: string): string {
  const lines: string[] = [`# #${todo.id} ${todo.name}`, ''];

  lines.push(`- Dự án: ${todo.projects.join(', ') || '-'}`);
  lines.push(`- Trạng thái: ${todo.state}`);
  const reason = attentionReason(todo);
  if (reason) lines.push(`- Cần chú ý: ${reason}`);
  lines.push(`- Nhánh: ${todo.branch ?? '-'}`);
  lines.push(`- Worktree: ${todo.worktreePath ?? '-'}`);
  const run = todo.run;
  lines.push(`- Agent: ${todo.agent}`);
  lines.push(`- Model: ${run?.model ?? todo.runner?.model ?? todo.model ?? 'chưa cấu hình'}`);
  lines.push(`- Effort: ${run?.effort ?? todo.runner?.effort ?? todo.effort ?? 'mặc định'}`);
  lines.push(`- Tạo: ${todo.createdAt}`);
  if (run) {
    lines.push(`- Bắt đầu: ${run.startedAt}`);
    const finished = run.report?.reportedAt
      ?? (['done', 'approved', 'failed', 'cancelled', 'blocked'].includes(todo.state) ? run.updatedAt : null);
    if (finished) lines.push(`- Kết thúc: ${finished}`);
    lines.push(`- Pha chạy: ${run.phase}`);
  }

  const handoffs = handoffFiles(todo.worktreePath);
  if (handoffs.length > 0) lines.push(`- Handoff: ${handoffs.join(', ')}`);

  if (todo.notifyThread || todo.notifyError || todo.notifyGaveUp) {
    lines.push('', '## Notify', '');
    if (todo.notifyThread) lines.push(`- Thread: ${todo.notifyThread}`);
    if (todo.notifyError) lines.push(`- Lỗi lần cuối: ${clip(todo.notifyError)}`);
    if (todo.notifyAttempts) lines.push(`- Số lần lỗi liên tiếp: ${todo.notifyAttempts}`);
    if (todo.notifyGaveUp) lines.push(`- Đã bỏ báo chat: ${todo.notifyGaveUp} (hết lượt thử, cần người xem)`);
    if (todo.lastNotifyAt) lines.push(`- Lần gửi cuối: ${todo.lastNotifyAt}`);
  }

  if (todo.review) {
    const review = todo.review;
    lines.push('', '## Review', '', `- Trạng thái: ${review.state} · vòng ${review.round}`);
    if (review.error) lines.push(`- Lỗi review: ${clip(review.error)}`);
    if (review.messages.length === 0) {
      lines.push('- Chưa có mail nào.');
    } else {
      lines.push('', 'Mail:');
      for (const mail of review.messages) {
        const blocking = mail.blocking ? ` (chặn ${mail.blocking})` : '';
        lines.push('', `- \`${mail.at}\` **${mail.from}** · ${mail.kind}${blocking}`);
        lines.push(...indented(mail.text));
      }
    }
  }

  if (todo.preview) {
    const p = todo.preview;
    const safeUrl = stripUrlCredentials(p.previewUrl);
    lines.push('', '## Preview', '');
    lines.push(`- Pha preview: ${p.phase ?? '-'}`);
    lines.push(`- Vòng test: ${p.round}${p.maxRounds ? `/${p.maxRounds}` : ''}`);
    if (safeUrl) lines.push(`- URL: ${safeUrl}`);
    if (p.prNumber) lines.push(`- PR: #${p.prNumber}${p.prUrl ? ` (${p.prUrl})` : ''}`);
    if (p.blockedReason) lines.push(`- Chặn (${p.blockedReason}): ${clip(p.blockedMessage ?? '')}`);
    if (p.lastTest) lines.push(`- Kết quả test cuối: ${p.lastTest.verdict}${p.lastTest.reason ? ` — ${clip(p.lastTest.reason)}` : ''}`);
  }

  if (todo.error) {
    const error = clip(todo.error);
    const fence = fenceFor(error);
    lines.push('', '## Lỗi', '', fence, error, fence);
  }

  const bundle = home ? loadEvidenceBundle(home, todo.id) : null;
  if (bundle) {
    lines.push('', renderEvidenceBundleMarkdown(bundle).trimEnd());
  }

  return `${lines.join('\n')}\n`;
}
