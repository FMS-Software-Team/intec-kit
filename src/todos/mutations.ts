
import fs from "node:fs";
import path from "node:path";
import {
  appendJournalEntry, defaultPreviewCounters, projectPreviewState, transitionPreviewState,
  type PreviewActor, type TodoItemWithPreview, type TodoQueueWithPreview,
} from "../preview-lifecycle.js";
import { removeProxyRoute } from "../preview-proxy.js";
import { cleanupPreviewResources, killPreviewWorker } from "../preview-runner.js";
import type { DockerPreviewRunner } from "../docker-preview.js";
import { execOrca, loadRegistry, orcaCommand, registryPath, type OrcaRun } from "../projects.js";
import { removeWorktree, worktreeRemovalArgs } from "./orca.js";
import { parseOptionalSkillSpec, parseSkillSpec } from "./skill-spec.js";
import {
  ALLOWED_RUNNERS, DEFAULT_DEFAULTS, 
  type TimerPatch, type TodoClosedWorktree, type TodoDefaults, type TodoItem,
  type TodoQueue, type TodoState, type TodoTimer,
} from "./types.js";
import {
  assertDependencies, clearVerifyResult, isEligible, loadTodos, normalizeNotifyPrompt,
  normalizeOptional, parseTimerInterval,
  parseTimerWindow, requireTodo, saveTodos, shorten, withLock,
} from "./store.js";
import { attachPrFields, ciGateBlocksOf, parsePrUrl, remoteHostOf } from "./ci.js";
import { expandHome } from "../paths.js";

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
 * `https-example-atlassian-net-browse-cb-46`. These shapes carry no intent.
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
  /** Skill pinned on this todo (`<name> [--arg …]`); absent resolves from the project and defaults. */
  skill?: string | null;
}

/** Settings the web UI edits; every field is optional so a partial update keeps the rest. */
export interface QueueSettings {
  maxParallel?: number;
  defaults?: Partial<Pick<TodoDefaults, 'agent' | 'model' | 'effort' | 'notifyThread' | 'notifyPrompt' | 'skill'>>;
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
      if ('skill' in patch.defaults) {
        // Blank or null clears it, so the built-in default applies again.
        const skill = parseOptionalSkillSpec(patch.defaults.skill, 'defaults.skill');
        if (skill) next.skill = skill;
        else delete next.skill;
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
    const skill = input.skill === undefined || input.skill === null
      ? undefined
      : parseSkillSpec(input.skill, '--skill').text;
    const id = nextId(queue.items);
    // The effective agent/model/effort is resolved at dispatch time from projects.yaml and
    // defaults; nothing is frozen onto the todo, so editing either file changes the next run.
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
      ...(skill ? { skill } : {}),
    };
    const items = [...queue.items, item];
    assertDependencies(items);
    saveTodos(home, { ...queue, items });
    return item;
  });
}


export interface ApproveTodoOptions {
  /** Approve even though the CI gate is not satisfied; `reason` is recorded on the todo. */
  force?: boolean;
  reason?: string;
}

export function approveTodo(home: string, id: number, opts: ApproveTodoOptions = {}): { item: TodoItem; unlocked: TodoItem[] } {
  return withLock(home, () => {
    const queue = loadTodos(home);
    const item = requireTodo(queue, id);
    if (item.state !== 'done') {
      throw new Error(`todo #${id} is ${item.state}; only a done todo can be approved (the agent must finish first)`);
    }
    // A PR attached and no green CI yet: approval is a person's decision, never an accident.
    if (ciGateBlocksOf(home, item)) {
      const why = item.ci?.state ? `CI ${item.ci.state}` : 'CI chưa được đọc';
      const reason = normalizeOptional(opts.reason);
      if (!opts.force) {
        throw new Error(`todo #${id} is done nhưng ${why}; chỉ approve khi CI xanh`
          + ` (hoặc --force --reason "<lý do>" để bỏ qua CI)`);
      }
      if (!reason) {
        throw new Error(`intec todo approve ${id} --force cần --reason "<lý do bỏ qua CI>"`);
      }
      item.ciForceApprovedBy = 'cli';
      item.ciForceReason = reason;
    }
    item.state = 'approved';
    item.error = null;
    // The approval is the newer decision; a request typed before it must not revive the todo.
    item.pendingSend = undefined;
    const unlocked = queue.items.filter((i) => i.state === 'ready' && i.after.includes(id) && isEligible(i, queue.items));
    saveTodos(home, queue);
    return { item, unlocked };
  });
}

/** A close only accepts a todo whose work is settled; anything else must be stopped in Orca first. */
const CLOSABLE_STATES: readonly TodoState[] = ['done', 'approved', 'cancelled', 'failed', 'blocked'];

/** The worktrees the todo currently owns (not the orphans a retry or unblock detached). */
function ownedWorktreePathsOf(item: TodoItem): string[] {
  return [...new Set(
    [item.worktreePath, ...(item.worktrees ?? [])]
      .filter((p): p is string => typeof p === 'string' && p.length > 0),
  )];
}

/** Keeps the detached worktree paths on the todo so the next close removes them too. */
function detachWorktrees(item: TodoItem): void {
  const own = ownedWorktreePathsOf(item);
  if (!own.length) return;
  item.orphanWorktrees = [...new Set([...(item.orphanWorktrees ?? []), ...own])];
}

export interface CloseTodoOptions {
  /** Discard uncommitted and untracked work; Orca refuses those removals without it. */
  force?: boolean;
  /** Keep the local branch even when Orca can prove it was merged. */
  keepBranch?: boolean;
  /** Print the commands instead of running them, and save nothing. */
  dryRun?: boolean;
  /** Test seam: the Orca CLI instead of the real binary. */
  run?: OrcaRun;
  cmd?: string;
  docker?: DockerPreviewRunner;
  actor?: PreviewActor;
}

/** One worktree Orca refused, kept so a second `close` retries exactly that path. */
export interface CloseFailure {
  path: string;
  error: string;
  /** Orca refused because the checkout still has local work; only `--force` gets past it. */
  uncommitted: boolean;
}

export interface CloseTodoResult {
  item: TodoItem;
  /** Dependants this close unlocked, exactly as `approveTodo` returns them. */
  unlocked: TodoItem[];
  removed: string[];
  failed: CloseFailure[];
  closed: TodoClosedWorktree[];
  dryRun: boolean;
  /** The argv of every removal, whether it ran or a dry run only planned it. */
  commands: string[][];
}

/**
 * Closes a finished todo: removes its worktrees through Orca, records what Orca did with each
 * branch, then marks it closed. A removal that fails leaves that path on the todo so a second
 * close retries only it; every other worktree is still attempted.
 */
export function closeTodo(home: string, id: number, opts: CloseTodoOptions = {}): CloseTodoResult {
  const cmd = opts.cmd ?? orcaCommand();
  const run = opts.run ?? execOrca;
  return withLock(home, () => {
    const queue = loadTodos(home);
    const item = requireTodo(queue, id) as TodoItemWithPreview;
    if (!CLOSABLE_STATES.includes(item.state)) {
      throw new Error(`todo #${id} is ${item.state}; only a settled todo (done, approved, cancelled, failed or blocked) can be closed (stop the agent in Orca first)`);
    }
    const targets = [...new Set([...ownedWorktreePathsOf(item), ...(item.orphanWorktrees ?? [])])];
    const commands = targets.map((p) => worktreeRemovalArgs(p, { force: opts.force, keepBranch: opts.keepBranch }));
    if (opts.dryRun === true) {
      return { item, unlocked: [], removed: [], failed: [], closed: [], dryRun: true, commands };
    }
    const hadPreview = Boolean(item.preview);
    const previewPhase = hadPreview ? projectPreviewState(item, queue) : null;
    const previewRound = item.preview?.round ?? 0;
    // The gate is read before the worktrees go away: a done todo that still owes a PR (or whose CI is
    // not green) must not look approved just because the close cleared its worktree pointer.
    const gateBlocked = ciGateBlocksOf(home, item);
    const removed: string[] = [];
    const failed: CloseFailure[] = [];
    const closed: TodoClosedWorktree[] = [];
    for (const target of targets) {
      const removal = removeWorktree(cmd, run, target, { force: opts.force, keepBranch: opts.keepBranch });
      if (removal.ok) {
        removed.push(target);
        closed.push({ path: target, branchDeleteOutcome: removal.branchDeleteOutcome });
      } else {
        failed.push({ path: target, error: removal.error ?? 'Orca từ chối xoá worktree', uncommitted: removal.uncommitted });
      }
    }
    if (removed.length) {
      const gone = new Set(removed);
      if (item.worktreePath && gone.has(item.worktreePath)) item.worktreePath = null;
      item.worktrees = (item.worktrees ?? []).filter((p) => !gone.has(p));
      const orphans = (item.orphanWorktrees ?? []).filter((p) => !gone.has(p));
      item.orphanWorktrees = orphans.length ? orphans : undefined;
      // Every close keeps its own verdicts, so a retried partial close still explains both paths.
      const byPath = new Map((item.closed ?? []).map((entry) => [entry.path, entry]));
      for (const entry of closed) byPath.set(entry.path, entry);
      item.closed = [...byPath.values()];
    }
    const wasDone = item.state === 'done';
    // failed/blocked keep their state and original error: closing only removed the worktrees.
    const keepsState = item.state === 'failed' || item.state === 'blocked';
    if (failed.length === 0) {
      // A red or unread CI keeps `done`: a close cleans up, it never approves work CI rejected.
      if (wasDone && !gateBlocked) item.state = 'approved';
      if (!keepsState) item.error = null;
      // The close is the newer decision; a request typed before it must not revive the todo.
      item.pendingSend = undefined;
      // `closedAt` marks when the worktrees went away; re-closing an already clean todo keeps it.
      item.closedAt ??= new Date().toISOString();
      item.worktreePath = null;
      item.worktrees = [];
      item.orphanWorktrees = undefined;
      // The preview stack belongs to the worktree, so it goes only once every removal succeeded.
      if (item.preview) {
        killPreviewWorker(home, item, opts.docker);
        cleanupPreviewResources(home, item, opts.docker, undefined, (o) => removeProxyRoute(o));
        item.preview = undefined;
      }
    } else if (!keepsState) {
      item.error = `close: ${failed.length}/${targets.length} worktree chưa xoá — ${failed.map((f) => `${f.path}: ${f.error}`).join('; ')}`;
    }
    const unlocked = wasDone && item.state === 'approved'
      ? queue.items.filter((i) => i.state === 'ready' && i.after.includes(id) && isEligible(i, queue.items))
      : [];
    saveTodos(home, queue);
    // A preview todo keeps its phase, but the close is still a decision worth naming in the journal.
    if (hadPreview && previewPhase && opts.actor) {
      appendJournalEntry(home, {
        todo: item.id,
        from: previewPhase,
        to: previewPhase,
        actor: opts.actor,
        reason: failed.length ? 'close:failed' : 'close',
        round: previewRound,
      });
    }
    return { item, unlocked, removed, failed, closed, dryRun: false, commands };
  });
}

export function cancelTodo(
  home: string,
  id: number,
  opts: { actor?: PreviewActor; docker?: DockerPreviewRunner } = {},
): TodoItem {
  return withLock(home, () => {
    const queue = loadTodos(home);
    const item = requireTodo(queue, id) as TodoItemWithPreview;
    if (!item.preview) {
      if (!['ready', 'failed', 'blocked', 'done'].includes(item.state)) {
        throw new Error(`todo #${id} is ${item.state}; stop the agent in Orca before cancelling a running todo`);
      }
      item.state = 'cancelled';
      item.pendingSend = undefined;
      saveTodos(home, queue);
      return item;
    }
    if (item.state === 'approved' || item.preview.phase === 'merged') {
      throw new Error(`todo #${id} is already merged/approved and cannot be cancelled`);
    }
    killPreviewWorker(home, item, opts.docker);
    cleanupPreviewResources(home, item, opts.docker, undefined, (o) => removeProxyRoute(o));
    transitionPreviewState({
      home,
      item,
      to: 'cancelled',
      actor: opts.actor ?? 'cli',
      reason: 'cancel',
    });
    item.pendingSend = undefined;
    saveTodos(home, queue);
    return item;
  });
}

function requeueBlockedPreviewTodo(
  home: string,
  queue: TodoQueue,
  item: TodoItemWithPreview,
  actor: PreviewActor,
  docker?: DockerPreviewRunner,
): TodoItem {
  const from = projectPreviewState(item, queue);
  transitionPreviewState({
    home,
    item,
    from,
    to: 'queued',
    actor,
    reason: 'manual-retry',
    manualRetry: true,
  });
  if (item.preview) {
    item.preview.counters = defaultPreviewCounters();
    delete item.preview.blockedReason;
    delete item.preview.blockedMessage;
    delete item.preview.keepUntil;
    delete item.preview.workerPid;
    if (!item.worktreePath) {
      // A partial close may have removed the worktree while a failed one kept the preview;
      // dropping the preview now would strand its worker and containers.
      killPreviewWorker(home, item, docker);
      cleanupPreviewResources(home, item, docker, undefined, (o) => removeProxyRoute(o));
      item.preview = undefined;
    }
  }
  item.state = item.worktreePath ? 'work-done' : 'ready';
  item.error = null;
  item.notifyGaveUp = undefined;
  item.notifyAttempts = undefined;
  item.notifyError = undefined;
  saveTodos(home, queue);
  return item;
}

/** A retry starts a fresh launch, so the previous worktree pointers are dropped (except preview blocked). */
export function retryTodo(home: string, id: number, opts: { actor?: PreviewActor; docker?: DockerPreviewRunner } = {}): TodoItem {
  return withLock(home, () => {
    const queue = loadTodos(home);
    const item = requireTodo(queue, id) as TodoItemWithPreview;
    if (item.preview && item.state === 'blocked') {
      return requeueBlockedPreviewTodo(home, queue, item, opts.actor ?? 'cli', opts.docker);
    }
    if (item.state !== 'failed') throw new Error(`todo #${id} is ${item.state}; only a failed todo can be retried`);
    detachWorktrees(item);
    item.state = 'ready';
    item.error = null;
    item.closedAt = undefined;
    item.worktreePath = null;
    item.worktrees = [];
    item.orcaSessionId = null;
    item.operationId = null;
    item.branch = null;
    item.pendingSend = undefined;
    item.session = undefined;
    item.stoppedAt = undefined;
    item.stopEligibleAt = undefined;
    // A fresh launch owes nothing to the previous PR requests.
    item.prRequests = undefined;
    item.prRequestSending = undefined;
    clearVerifyResult(item);
    item.notifyGaveUp = undefined;
    item.notifyAttempts = undefined;
    item.notifyError = undefined;
    saveTodos(home, queue);
    return item;
  });
}

export function unblockTodo(home: string, id: number, opts: { actor?: PreviewActor; docker?: DockerPreviewRunner } = {}): TodoItem {
  return withLock(home, () => {
    const queue = loadTodos(home);
    const item = requireTodo(queue, id) as TodoItemWithPreview;
    if (item.state !== 'blocked') throw new Error(`todo #${id} is ${item.state}; only a blocked todo can be unblocked`);
    if (item.preview) {
      return requeueBlockedPreviewTodo(home, queue, item, opts.actor ?? 'cli', opts.docker);
    }
    // The next dispatch creates a new worktree, so the old one becomes an orphan for close.
    detachWorktrees(item);
    item.state = 'ready';
    item.error = null;
    item.closedAt = undefined;
    item.worktreePath = null;
    item.worktrees = [];
    item.branch = null;
    item.orcaSessionId = null;
    item.operationId = null;
    item.session = undefined;
    item.stoppedAt = undefined;
    item.stopEligibleAt = undefined;
    // A person who unblocks starts the fix budget over instead of blocking on the next red.
    item.ciFixRounds = 0;
    item.lastFixSha = undefined;
    item.prRequests = undefined;
    item.prRequestSending = undefined;
    clearVerifyResult(item);
    saveTodos(home, queue);
    return item;
  });
}

/**
 * Attaches the PR/MR whose CI gates this todo. The URL is the only input: its provider and host
 * decide which CLI is asked, and a host that disagrees with the project remote is refused so a
 * pasted URL never points the poll at someone else's repository.
 */
export function attachTodoPr(home: string, id: number, rawUrl: string): TodoItem {
  const pr = parsePrUrl(rawUrl);
  if (!pr) {
    throw new Error(`không đọc được PR/MR từ "${shorten(rawUrl, 120)}" — cần `
      + 'https://github.com/<owner>/<repo>/pull/<n> hoặc <host>/<group>/<repo>/-/merge_requests/<iid>');
  }
  return withLock(home, () => {
    const queue = loadTodos(home);
    const item = requireTodo(queue, id);
    const entry = readRegistryQuietly(home)?.sessions.find((session) => session.name === item.projects[0]);
    const cwd = entry ? path.resolve(expandHome(entry.cwd, home)) : null;
    const remote = cwd && fs.existsSync(cwd) ? remoteHostOf(cwd) : null;
    if (remote && remote !== pr.host) {
      throw new Error(`PR/MR ở ${pr.host} không khớp remote của dự án "${item.projects[0]}" (${remote})`);
    }
    const clash = queue.items.find((other) => other.id !== item.id && other.pr?.url === pr.url
      && other.state !== 'approved' && other.state !== 'cancelled');
    if (clash) throw new Error(`${pr.url} đã gắn vào todo #${clash.id} (${clash.state}); đóng todo đó trước`);
    // The same field reset discovery uses, so a discovered and a pasted PR behave identically.
    attachPrFields(item, pr);
    saveTodos(home, queue);
    return item;
  });
}

function readRegistryQuietly(home: string): { sessions: { name: string; cwd: string }[] } | null {
  try {
    return loadRegistry(home);
  } catch {
    return null;
  }
}

export function setQueuePaused(
  home: string,
  opts: { global?: boolean; project?: string; paused: boolean; actor?: PreviewActor },
): TodoQueueWithPreview {
  return withLock(home, () => {
    const queue = loadTodos(home) as TodoQueueWithPreview;
    const current = queue.paused ?? {};
    const projects = new Set(current.projects ?? []);
    let global = current.global === true;

    if (opts.project) {
      if (opts.paused) projects.add(opts.project);
      else projects.delete(opts.project);
    } else if (opts.global !== false) {
      global = opts.paused;
    }

    const next = {
      ...(global ? { global: true } : {}),
      ...(projects.size > 0 ? { projects: [...projects].sort() } : {}),
    };
    if (next.global || next.projects?.length) queue.paused = next;
    else delete queue.paused;

    saveTodos(home, queue);

    const actor = opts.actor ?? 'cli';
    const action = opts.paused ? 'pause' : 'resume';
    const targetTodos = queue.items.filter((i) => i.preview && (!opts.project || i.projects.includes(opts.project)));
    if (targetTodos.length > 0) {
      for (const it of targetTodos) {
        const st = projectPreviewState(it, queue);
        appendJournalEntry(home, {
          todo: it.id,
          from: st,
          to: st,
          actor,
          reason: opts.project ? `${action}:${opts.project}` : `${action}:global`,
          round: it.preview?.round ?? 0,
        });
      }
    } else {
      appendJournalEntry(home, {
        todo: 0,
        from: 'queued',
        to: 'queued',
        actor,
        reason: opts.project ? `${action}:${opts.project}` : `${action}:global`,
        round: 0,
      });
    }
    return queue;
  });
}

export function setTodoPriority(
  home: string,
  id: number,
  priority: number,
  actor: PreviewActor = 'cli',
): TodoItemWithPreview {
  if (!Number.isFinite(priority)) {
    throw new Error(`priority must be a finite number, got ${String(priority)}`);
  }
  return withLock(home, () => {
    const queue = loadTodos(home);
    const item = requireTodo(queue, id) as TodoItemWithPreview;
    item.priority = priority;
    saveTodos(home, queue);
    const st = projectPreviewState(item, queue);
    appendJournalEntry(home, {
      todo: item.id,
      from: st,
      to: st,
      actor,
      reason: `priority=${priority}`,
      round: item.preview?.round ?? 0,
    });
    return item;
  });
}
