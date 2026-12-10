import { expandHome } from "../paths.js";
import { loadRegistry, registryPath, resolveProjects } from "../projects.js";
import {
  ALLOWED_RUNNERS, DEFAULT_AGENT, DEFAULT_DEFAULTS, DEFAULT_MAX_PARALLEL,
  REVIEW_MAX_ROUNDS, REVIEW_MIN_ROUNDS,
  type ReviewConfig, type TimerPatch, type TodoDefaults, type TodoItem, type TodoQueue, type TodoTimer,
} from "./types.js";
import {
  assertDependencies, clearVerifyResult, isEligible, loadTodos, normalizeNotifyPrompt,
  normalizeOptional, parseMaxParallelReviews, parseReviewRounds, parseTimerInterval,
  parseTimerWindow, parseTurnTimeoutSeconds, requireTodo, saveTodos, settleOpenReview, withLock,
} from "./store.js";

export function nextId(items: TodoItem[]): number {
  return items.reduce((max, i) => Math.max(max, i.id), 0) + 1;
}

export function slugify(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
}

/**
 * A brief often opens with a ticket link, so a name taken from the first line reads like
 * `https-vtxsolution-atlassian-net-browse-cb-46`. These shapes carry no intent.
 */
const JUNK_LINE_PATTERNS: readonly RegExp[] = [
  // A bare URL, optionally wrapped in angle brackets or a markdown autolink.
  /^<?https?:\/\/\S+>?$/i,
  // A markdown link or image whose whole line is the link.
  /^!?\[[^\]]*\]\([^)]*\)$/,
  // `Label: <url>` such as `Jira: https://…`.
  /^[^:]{1,40}:\s*<?https?:\/\/\S+>?$/i,
  // A list bullet that only holds a URL.
  /^[-*+]\s+<?https?:\/\/\S+>?$/i,
];

function isJunkLine(line: string): boolean {
  return JUNK_LINE_PATTERNS.some((pattern) => pattern.test(line));
}

/** Strips heading decoration such as `/ak-cook —`, a leading dash or a trailing colon. */
function headingText(line: string): string {
  return line
    .replace(/^#{1,6}\s+/, '')
    .replace(/^\/[\w-]+\s*[—–-]\s*/, '')
    .replace(/^[—–-]+\s*/, '')
    .replace(/\s*[—–-]+$/, '')
    .replace(/\s*:\s*$/, '')
    .trim();
}

/**
 * Prefer the brief's `Objective:` line, then its first markdown heading, then its first line that
 * is not a bare link. `Objective:` stays first so existing habits keep producing the same name.
 */
export function defaultName(brief: string, id: number): string {
  const lines = brief.split('\n').map((l) => l.trim()).filter(Boolean);
  const objective = lines.find((l) => /^objective\s*:/i.test(l));
  const heading = lines.find((l) => /^#{1,6}\s+\S/.test(l));
  const candidate = objective?.replace(/^objective\s*:/i, '')
    ?? (heading ? headingText(heading) : undefined)
    ?? lines.find((l) => !l.startsWith('/') && !isJunkLine(l));
  return slugify(candidate ?? '') || `todo-${id}`;
}

export interface AddTodoInput {
  projects: string[];
  brief: string;
  /** Only `pi` runs todo work; absent falls back to the queue defaults. */
  agent?: string;
  /**
   * Legacy: accepted but never stored. A model is chosen from `projects.yaml` and the queue
   * defaults at run time, so an old caller cannot freeze one onto a new todo.
   */
  model?: string | null;
  effort?: string | null;
  name?: string | null;
  after?: number[];
  /** Chat thread to report this todo to; empty text is rejected instead of silently dropped. */
  notifyThread?: string | null;
  /** Review flags from `intec todo add`; only the keys the caller names are stored. */
  review?: ReviewConfig | null;
}

/** Keeps only the values a caller passed, and rejects a round count outside 1..10. */
function buildReviewConfig(input: ReviewConfig | null | undefined): ReviewConfig | null {
  if (!input) return null;
  const out: ReviewConfig = {};
  if (input.enabled !== undefined) out.enabled = input.enabled;
  if (input.rounds !== undefined) out.rounds = parseReviewRounds(input.rounds, '--review-rounds');
  const agent = normalizeOptional(input.agent);
  if (agent) out.agent = agent;
  const model = normalizeOptional(input.model);
  if (model) out.model = model;
  const effort = normalizeOptional(input.effort);
  if (effort) out.effort = effort;
  return Object.keys(out).length ? out : null;
}

/** Settings the web UI edits; every field is optional so a partial update keeps the rest. */
export interface QueueSettings {
  maxParallel?: number;
  /** `review: null` removes the review block from the defaults. */
  defaults?: Partial<Pick<TodoDefaults, 'agent' | 'model' | 'effort' | 'notifyThread' | 'notifyPrompt'>> & { review?: ReviewConfig | null };
  /** `timer: null` removes the block; a field set to `null` clears just that field. */
  timer?: TimerPatch | null;
}

/** Validates a timer patch and keeps every field the patch does not name. */
function mergeTimer(current: TodoTimer | undefined, patch: TimerPatch | null): TodoTimer | undefined {
  if (patch === null) return undefined;
  const next: TodoTimer = { ...(current ?? {}) };
  if ('intervalSeconds' in patch) {
    if (patch.intervalSeconds === null || patch.intervalSeconds === undefined) delete next.intervalSeconds;
    else next.intervalSeconds = parseTimerInterval(patch.intervalSeconds, 'timer.intervalSeconds');
  }
  if ('window' in patch) {
    if (patch.window === null) delete next.window;
    else {
      const window = parseTimerWindow(patch.window, 'timer.window');
      if (window) next.window = window;
      else delete next.window;
    }
  }
  return Object.keys(next).length ? next : undefined;
}

/** Only the keys a settings patch actually names survive, so a partial save keeps the rest. */
function mergeReviewConfig(current: ReviewConfig | undefined, patch: ReviewConfig | null): ReviewConfig | undefined {
  if (patch === null) return undefined;
  const next: ReviewConfig = { ...(current ?? {}) };
  if ('enabled' in patch) {
    if (typeof patch.enabled !== 'boolean') throw new Error('review.enabled must be true or false');
    next.enabled = patch.enabled;
  }
  if ('rounds' in patch && patch.rounds !== undefined) {
    next.rounds = parseReviewRounds(patch.rounds, 'review.rounds');
  }
  if ('agent' in patch) {
    const agent = normalizeOptional(patch.agent);
    if (agent) next.agent = agent;
    else delete next.agent;
  }
  if ('model' in patch) {
    const model = normalizeOptional(patch.model);
    if (model) next.model = model;
    else delete next.model;
  }
  if ('effort' in patch) {
    const effort = normalizeOptional(patch.effort);
    if (effort) next.effort = effort;
    else delete next.effort;
  }
  if ('turnTimeoutSeconds' in patch && patch.turnTimeoutSeconds !== undefined) {
    next.turnTimeoutSeconds = parseTurnTimeoutSeconds(patch.turnTimeoutSeconds, 'review.turnTimeoutSeconds');
  }
  if ('maxParallel' in patch && patch.maxParallel !== undefined) {
    next.maxParallel = parseMaxParallelReviews(patch.maxParallel, 'review.maxParallel');
  }
  return Object.keys(next).length ? next : undefined;
}

export function updateQueueSettings(home: string, patch: QueueSettings): TodoQueue {
  return withLock(home, () => {
    const queue = loadTodos(home);
    if (patch.maxParallel !== undefined) {
      if (!Number.isInteger(patch.maxParallel) || patch.maxParallel < 1) {
        throw new Error('maxParallel must be a positive integer');
      }
      queue.maxParallel = patch.maxParallel;
    }
    if (patch.defaults) {
      const current = queue.defaults ?? DEFAULT_DEFAULTS;
      const next: TodoDefaults = { ...current };
      if ('agent' in patch.defaults && patch.defaults.agent !== undefined) {
        next.agent = patch.defaults.agent;
      }
      if ('model' in patch.defaults) {
        next.model = normalizeOptional(patch.defaults.model);
      }
      if ('effort' in patch.defaults) {
        next.effort = normalizeOptional(patch.defaults.effort);
      }
      if ('notifyThread' in patch.defaults) {
        const thread = normalizeOptional(patch.defaults.notifyThread);
        if (thread) next.notifyThread = thread;
        else delete next.notifyThread;
      }
      if ('notifyPrompt' in patch.defaults) {
        const prompt = patch.defaults.notifyPrompt;
        if (typeof prompt === 'string') {
          const normalized = normalizeNotifyPrompt(prompt);
          if (normalized) next.notifyPrompt = normalized;
          else delete next.notifyPrompt;
        } else if (prompt === null || prompt === undefined) delete next.notifyPrompt;
        else throw new Error('defaults.notifyPrompt must be a string');
      }
      if ('review' in patch.defaults) {
        const review = mergeReviewConfig(current.review, patch.defaults.review ?? null);
        if (review) next.review = review;
        else delete next.review;
      }
      if (!ALLOWED_RUNNERS.includes(next.agent)) {
        throw new Error(`runner "${next.agent}" is not supported (expected: ${ALLOWED_RUNNERS.join(', ')})`);
      }
      queue.defaults = next;
    }
    if ('timer' in patch) {
      const timer = mergeTimer(queue.timer, patch.timer ?? null);
      if (timer) queue.timer = timer;
      else delete queue.timer;
    }
    saveTodos(home, queue);
    return queue;
  });
}

/** Absent stays absent; a blank value is a mistake worth reporting, not a silent no-op. */
function requireNotifyThread(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  if (!trimmed) throw new Error('--notify-thread needs a chat thread id');
  return trimmed;
}

export function addTodo(home: string, input: AddTodoInput): TodoItem {
  return withLock(home, () => {
    const brief = input.brief.trim();
    if (!brief) throw new Error('--brief-file is empty');
    const projects = [...new Set(input.projects.map((p) => p.trim()).filter(Boolean))];
    if (projects.length === 0) throw new Error('at least one --project alias is required');
    const reg = loadRegistry(home);
    if (!reg) {
      throw new Error(`no project registry at ${registryPath(home)} — add one with: intec project add <name> --cwd <path>`);
    }
    const known = new Set(reg.sessions.map((s) => s.name));
    const unknown = projects.filter((p) => !known.has(p));
    if (unknown.length) {
      throw new Error(`unknown project alias(es): ${unknown.join(', ')} (known: ${[...known].join(', ') || 'none'})`);
    }
    const queue = loadTodos(home);
    const defaults = queue.defaults ?? DEFAULT_DEFAULTS;
    const agent = input.agent?.trim() || defaults.agent;
    if (!ALLOWED_RUNNERS.includes(agent)) {
      throw new Error(`runner "${agent}" is not supported (expected: ${ALLOWED_RUNNERS.join(', ')})`);
    }
    const notifyThread = input.notifyThread === undefined
      ? normalizeOptional(defaults.notifyThread)
      : requireNotifyThread(input.notifyThread);
    const id = nextId(queue.items);
    // The effective agent/model/effort is resolved at dispatch time from projects.yaml and
    // defaults; nothing is frozen onto the todo, so editing either file changes the next run.
    const reviewConfig = buildReviewConfig(input.review);
    const item: TodoItem = {
      id,
      projects,
      agent,
      model: null,
      effort: null,
      name: input.name?.trim() || defaultName(brief, id),
      brief,
      after: input.after ?? [],
      state: 'ready',
      createdAt: new Date().toISOString(),
      worktreePath: null,
      worktrees: [],
      orcaSessionId: null,
      operationId: null,
      branch: null,
      error: null,
      ...(notifyThread ? { notifyThread } : {}),
      ...(reviewConfig ? { reviewConfig } : {}),
    };
    const items = [...queue.items, item];
    assertDependencies(items);
    saveTodos(home, { ...queue, items });
    return item;
  });
}


export function approveTodo(home: string, id: number): { item: TodoItem; unlocked: TodoItem[] } {
  return withLock(home, () => {
    const queue = loadTodos(home);
    const item = requireTodo(queue, id);
    if (item.state !== 'done') {
      throw new Error(`todo #${id} is ${item.state}; only a done todo can be approved (the agent must finish first)`);
    }
    item.state = 'approved';
    item.error = null;
    // The approval is the newer decision; a request typed before it must not revive the todo.
    item.pendingSend = undefined;
    // A review still marked open is history now, not a conversation anybody is waiting for.
    settleOpenReview(item);
    const unlocked = queue.items.filter((i) => i.state === 'ready' && i.after.includes(id) && isEligible(i, queue.items));
    saveTodos(home, queue);
    return { item, unlocked };
  });
}

export function cancelTodo(home: string, id: number): TodoItem {
  return withLock(home, () => {
    const queue = loadTodos(home);
    const item = requireTodo(queue, id);
    if (!['ready', 'failed', 'blocked', 'done'].includes(item.state)) {
      throw new Error(`todo #${id} is ${item.state}; stop the agent in Orca before cancelling a running todo`);
    }
    item.state = 'cancelled';
    // A request typed before the cancellation must never be sent afterwards.
    item.pendingSend = undefined;
    settleOpenReview(item);
    saveTodos(home, queue);
    return item;
  });
}

/** A retry starts a fresh launch, so the previous worktree pointers are dropped. */
export function retryTodo(home: string, id: number): TodoItem {
  return withLock(home, () => {
    const queue = loadTodos(home);
    const item = requireTodo(queue, id);
    if (item.state !== 'failed') throw new Error(`todo #${id} is ${item.state}; only a failed todo can be retried`);
    item.state = 'ready';
    item.error = null;
    item.worktreePath = null;
    item.worktrees = [];
    item.orcaSessionId = null;
    item.operationId = null;
    item.branch = null;
    // A fresh attempt starts from the brief, and the old worktree a queued request needs is gone.
    item.pendingSend = undefined;
    // The old session belongs to the old worktree; a resume must never reopen it for this attempt.
    item.session = undefined;
    item.stoppedAt = undefined;
    item.stopEligibleAt = undefined;
    clearVerifyResult(item);
    // A new attempt gets a fresh notify budget; otherwise a gave-up item never reports again.
    item.notifyGaveUp = undefined;
    item.notifyAttempts = undefined;
    item.notifyError = undefined;
    saveTodos(home, queue);
    return item;
  });
}

export function unblockTodo(home: string, id: number): TodoItem {
  return withLock(home, () => {
    const queue = loadTodos(home);
    const item = requireTodo(queue, id);
    if (item.state !== 'blocked') throw new Error(`todo #${id} is ${item.state}; only a blocked todo can be unblocked`);
    item.state = 'ready';
    item.error = null;
    clearVerifyResult(item);
    saveTodos(home, queue);
    return item;
  });
}
