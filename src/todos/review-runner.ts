import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { memoryEstimator } from "../memory.js";
import { piSessionDir, piSessionFiles } from "../pi-session.js";
import { type OrcaRun } from "../projects.js";
import { capacityOf } from "../verify.js";
import {
  REVIEW_DEFAULT_MAX_PARALLEL, REVIEW_ERROR_MAX, REVIEW_QUEUED_TIMEOUT_MS, REVIEW_TURN_TIMEOUT_MS,
  type ReviewJob, type ReviewSpawnResult, type RunOptions, type TodoItem, type TodoQueue, type TodoReview,
} from "./types.js";
import {
  errorText, loadTodos, missingModelError, normalizeOptional, requireTodo, resolveReview,
  resolveReviewTimeoutMs, reviewEnabled, reviewHardCapMs, reviewLockPath, REVIEW_MODEL_KEYS,
  saveTodos, settleOpenReview, shorten, withLock,
} from "./store.js";
import {
  estimateForAgent, liveAgentMemoryMb, liveTerminals, registryFor, reviewerHandles,
} from "./orca.js";
import { flushReviewNotifications } from "./notify.js";
import {
  patchReviewRetry, reviewLockAlive, reviewLockHolder, reviewLogPath, reviewLogTail,
} from "./review-state.js";

/** How many reviews may run at once: `defaults.review.maxParallel`, else 2. */
export function maxParallelReviews(queue: Pick<TodoQueue, 'defaults'>): number {
  return queue.defaults?.review?.maxParallel ?? REVIEW_DEFAULT_MAX_PARALLEL;
}

function reviewsInFlight(queue: Pick<TodoQueue, 'items'>): number {
  return queue.items.filter((item) => item.state === 'done'
    && item.review
    && (item.review.state === 'queued' || item.review.state === 'running')).length;
}

/**
 * Automatic review starts for any `done` todo that has a worktree and review enabled but no
 * review yet — never only for the todo that finished in this tick, because a restart between the
 * worker finishing and the tick that follows must still start its review (R8).
 */
export function reviewsToStart(queue: TodoQueue): number[] {
  const slots = Math.max(0, maxParallelReviews(queue) - reviewsInFlight(queue));
  const out: number[] = [];
  if (slots === 0) return out;
  for (const item of queue.items) {
    if (out.length >= slots) break;
    if (!item.worktreePath) continue;
    if (item.state !== 'done') continue;
    if (!resolveReview(item, queue).enabled) continue;
    // A blocked review is terminal for its attempt; only `todo send` may reopen it, because the
    // follow-up is what the reviewer asked for. Everything else waits for that decision.
    if (item.review && !item.review.reopen) continue;
    out.push(item.id);
  }
  return out;
}


/**
 * The argv of one detached review child. Exported so a test can prove the child is told which
 * attempt to own and which ceiling to use, without spawning a real process.
 */
export function reviewChildArgs(
  cli: string,
  job: ReviewJob & { home: string },
  extra: { reviewTimeoutMs?: number } = {},
): string[] {
  const args = [cli, 'todo', 'review', String(job.id), '--attempt', String(job.attempt), '--wait'];
  // `--wait` is what keeps the child from claiming and spawning yet another child: the detached
  // process is the one that runs the conversation, with the review log as its stdout/stderr.
  // A one-run ceiling belongs to the run, so it travels to the child that actually reviews.
  if (extra.reviewTimeoutMs) args.push('--review-timeout', String(Math.round(extra.reviewTimeoutMs / 1000)));
  // The queue is per-machine, so a service for another home must name it explicitly.
  if (path.resolve(job.home) !== path.resolve(os.homedir())) args.push('--home', job.home);
  return args;
}

/** Starts `intec todo review <id> --attempt <n>` detached, with its output in the review log. */
export function defaultSpawnReview(job: ReviewJob & { home: string }, extra: { reviewTimeoutMs?: number } = {}): ReviewSpawnResult {
  fs.mkdirSync(path.dirname(job.logPath), { recursive: true });
  const fd = fs.openSync(job.logPath, 'a');
  try {
    const cli = process.argv[1];
    if (!cli) throw new Error('cannot locate the intec CLI to start a review child');
    const child = spawn(process.execPath, reviewChildArgs(cli, job, extra), {
      cwd: process.cwd(),
      detached: true,
      stdio: ['ignore', fd, fd],
      env: { ...process.env, INTEC_HOME: job.home },
    });
    child.unref();
    return { pid: child.pid ?? null };
  } finally {
    fs.closeSync(fd);
  }
}

/** Queue-lock claim of every review this pass may start; nothing is spawned while holding it. */
export function claimReviews(home: string, now: number, log: (line: string) => void): ReviewJob[] {
  // A pass with nothing to review must not touch the lock: another command may hold it while
  // recording a notification, and waiting there would only delay this pass for nothing.
  if (reviewsToStart(loadTodos(home)).length === 0) return [];
  return withLock(home, () => {
    const queue = loadTodos(home);
    const registry = registryFor(home, log).registry;
    const estimator = memoryEstimator(home);
    const budget = Math.round(capacityOf(registry ?? {}).agent_memory_budget_gb * 1024);
    // Reviews hold RAM like workers do, so the same budget decides whether this one may start.
    let inUse = liveAgentMemoryMb(queue, registry, estimator);
    const jobs: ReviewJob[] = [];
    for (const id of reviewsToStart(queue)) {
      const item = requireTodo(queue, id);
      const needMb = estimateForAgent(queue, item, registry, estimator, 'reviewer').mb;
      if (inUse + needMb > budget) {
        log(`todo #${id}: review chờ bộ nhớ (${inUse}MB + ${needMb}MB > ngân sách ${budget}MB)`);
        continue;
      }
      inUse += needMb;
      const attempt = (item.review?.attempt ?? 0) + 1;
      const logPath = reviewLogPath(home, id, attempt);
      item.review = {
        state: 'queued',
        round: 0,
        attempt,
        messages: [],
        startedAt: new Date(now).toISOString(),
        logPath,
      };
      jobs.push({ id, attempt, logPath });
      log(`todo #${id}: xếp review attempt ${attempt} (chạy nền, log ${logPath})`);
    }
    if (jobs.length) saveTodos(home, queue);
    return jobs;
  }, log);
}

/** Blocks a claim whose child never started; the next pass reports it exactly once. */
export function blockReviewJob(home: string, job: ReviewJob, reason: string, log: (line: string) => void): void {
  const message = shorten(reason, REVIEW_ERROR_MAX);
  patchReviewRetry(home, job.id, { state: 'blocked', error: message, attempt: job.attempt, pid: null }, log);
  log(`todo #${job.id}: review blocked — ${message}`);
}

/** Runs the claimed attempts outside the queue lock, so `todo run` returns in under two seconds. */
export function spawnReviews(home: string, jobs: ReviewJob[], options: RunOptions, log: (line: string) => void): void {
  if (jobs.length === 0) return;
  const spawnReview = options.spawnReview ?? defaultSpawnReview;
  for (const job of jobs) {
    let result: ReviewSpawnResult;
    try {
      result = spawnReview({ ...job, home });
    } catch (e) {
      result = { pid: null, error: errorText(e) };
    }
    if (!result.pid) {
      blockReviewJob(home, job, result.error ?? 'không spawn được tiến trình review', log);
      // The review never started, so nothing else will report it; say it now instead of starving.
      flushReviewNotifications(home, job.id, options, log);
      continue;
    }
    const pid = result.pid;
    withLock(home, () => {
      const queue = loadTodos(home);
      const item = queue.items.find((i) => i.id === job.id);
      if (!item?.review || item.review.attempt !== job.attempt) return;
      item.review.pid = pid;
      saveTodos(home, queue);
    }, log);
    log(`todo #${job.id}: review attempt ${job.attempt} chạy nền (pid ${pid})`);
  }
}

/** `process.kill(pid, 0)`: a reviewer child that no longer exists cannot finish its attempt. */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Why a claimed review can no longer finish, and the activity mark a live one just proved. A
 * `running` record without a pid has no child to wait for, so its review lock, its reviewer
 * terminal and its transcript are what decide; the lock alone was too weak a proof.
 */
interface ReviewLoss {
  reason: string | null;
  /** When the reviewer was last seen working; only set while the review stays alive. */
  lastSeenAt?: string;
}

/** What a probe of the machine can say about a `running` record that carries no pid. */
export interface ReviewLiveness {
  /** Live terminal handles in the todo's worktree; null when the list could not be read. */
  terminals: string[] | null;
  /** Newest write in the reviewer's transcript, in epoch ms; null when no transcript is known. */
  activityAt: number | null;
}

/** A probe of one todo's worktree, injected so a pass stays testable without a real Orca. */
export type ReviewLivenessProbe = (item: TodoItem) => ReviewLiveness;

const REVIEW_LOST_NO_PROOF = 'review đang chạy nhưng không còn tiến trình giữ lock review'
  + ' (bản ghi cũ hoặc child dừng trước khi ghi pid)';

/** A terminal list is best effort: a failing Orca says nothing about the reviewer's life. */
function quietTerminals(item: TodoItem, cmd: string, run: OrcaRun): string[] | null {
  try {
    return liveTerminals(item, cmd, run)
      .map((row) => (typeof row.handle === 'string' ? row.handle : ''))
      .filter(Boolean);
  } catch {
    return null;
  }
}

/**
 * The newest write among the transcripts that could be the reviewer's: the file the last accepted
 * reply came from, and the newest session of the worktree. Both are needed — a new attempt opens a
 * new session before it has mailed once, while `reviewChannel` still names the previous attempt's
 * file, and reading only that one would call a working reviewer silent.
 */
function reviewerActivityAt(home: string, item: TodoItem): number | null {
  const known = item.reviewChannel?.via === 'jsonl' ? item.reviewChannel.source : null;
  const dir = piSessionDir(home, item.worktreePath);
  const candidates = [known, dir ? piSessionFiles(dir)[0] ?? null : null];
  let activityAt: number | null = null;
  for (const file of candidates) {
    if (!file) continue;
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) continue;
      if (activityAt === null || stat.mtimeMs > activityAt) activityAt = stat.mtimeMs;
    } catch {
      // A vanished file proves nothing; the other candidate may still answer.
    }
  }
  return activityAt;
}

/** The default probe: Orca's live terminals plus the reviewer's transcript, both read-only. */
export function reviewLivenessProbe(home: string, cmd: string, run: OrcaRun): ReviewLivenessProbe {
  return (item) => ({ terminals: quietTerminals(item, cmd, run), activityAt: reviewerActivityAt(home, item) });
}

function reviewerLiveness(
  item: TodoItem,
  handles: readonly string[],
  probe: ReviewLivenessProbe,
  now: number,
  silenceMs: number,
): ReviewLoss {
  const { terminals, activityAt } = probe(item);
  const silentFor = activityAt === null ? null : now - activityAt;
  if (silentFor !== null && silentFor > silenceMs) {
    return {
      reason: `transcript reviewer im lặng ${Math.round(silentFor / 1000)}s (quá ${Math.round(silenceMs / 1000)}s)`,
    };
  }
  const live = handles.length === 0 || terminals === null
    ? null
    : handles.some((handle) => terminals.includes(handle));
  if (live === false) {
    const detail = activityAt === null ? ' và không có transcript hoạt động' : '';
    return { reason: `terminal reviewer đã đóng (${handles.join(', ')})${detail}` };
  }
  // Nothing names a reviewer terminal and no transcript moved: there is no proof of life left.
  if (live === null && activityAt === null) return { reason: REVIEW_LOST_NO_PROOF };
  return { reason: null, lastSeenAt: new Date(activityAt ?? now).toISOString() };
}

/**
 * Why a claimed review can no longer finish, with the activity mark a live one just proved. A
 * `running` record without a pid has no child to wait for: its review lock, its reviewer terminal
 * and its transcript are the proof of life, and a manual `intec todo review` holds that lock.
 */
function reviewLossReason(
  home: string,
  item: TodoItem,
  review: TodoReview,
  now: number,
  alive: (pid: number) => boolean,
  options: { probe?: ReviewLivenessProbe; silenceMs: number; hardCapMs: number },
): ReviewLoss {
  if (typeof review.pid === 'number') {
    return { reason: alive(review.pid) ? null : `tiến trình review (pid ${review.pid}) đã dừng trước khi kết luận` };
  }
  if (review.state === 'queued') {
    const startedAt = Date.parse(review.startedAt ?? '');
    return {
      reason: !Number.isFinite(startedAt) || now - startedAt > REVIEW_QUEUED_TIMEOUT_MS
        ? 'review đã xếp hàng nhưng không có tiến trình nào nhận'
        : null,
    };
  }
  // A record left by an older version (or a child that died before writing its pid) would hold a
  // review slot forever, so a lock nobody holds settles it as blocked.
  if (item.state !== 'done') return { reason: null };
  if (reviewLockAlive(home, item.id, alive)) return { reason: null };
  // The absolute ceiling: whatever the reviewer looks like, a claim this old must free its slot.
  const startedAt = Date.parse(review.startedAt ?? '');
  if (Number.isFinite(startedAt) && now - startedAt > options.hardCapMs) {
    return {
      reason: `review đang chạy không pid đã quá trần ${Math.round(options.hardCapMs / 1000)}s`
        + ` kể từ ${review.startedAt}`,
    };
  }
  // Without a probe nothing new can be checked, so the older verdict stays instead of a guess.
  if (!options.probe) return { reason: REVIEW_LOST_NO_PROOF };
  return reviewerLiveness(item, reviewerHandles(item), options.probe, now, options.silenceMs);
}

/**
 * A claimed review whose child died would stay `queued` forever, so every pass checks the pid:
 * a dead child, a queued claim that never got one, or a `running` record with no live lock ends at
 * `blocked` with its log tail, which frees its review slot for the next todo. A `running` record
 * whose lock is gone is only blocked once nothing else proves the reviewer alive: `probe` is what
 * turns a missing lock from a verdict into one clue among several.
 */
export function reconcileReviewChildren(
  queue: TodoQueue,
  now: number,
  log: (line: string) => void,
  alive: (pid: number) => boolean = pidAlive,
  home: string = os.homedir(),
  probe?: ReviewLivenessProbe,
): number[] {
  const blocked: number[] = [];
  for (const item of queue.items) {
    const review = item.review;
    if (!review || (review.state !== 'queued' && review.state !== 'running')) continue;
    // A person already settled the todo; the next `reviewTodo` exits quietly instead. A review
    // still marked open there is closed quietly: it is history, not a child that went missing, so
    // it must neither take a review slot, nor block a todo, nor send a message.
    if (item.state === 'approved' || item.state === 'cancelled') {
      const previous = settleOpenReview(item);
      if (previous) log(`todo #${item.id}: review ${previous} → idle (todo đã ${item.state})`);
      continue;
    }
    // Silence is judged on the turn's own idle window, never on a shorter one: a review allowed
    // 1800s per turn must not be declared dead after 600s of one long build.
    const timeoutMs = resolveReviewTimeoutMs(item, queue);
    const loss = reviewLossReason(home, item, review, now, alive, {
      probe,
      silenceMs: Math.max(REVIEW_TURN_TIMEOUT_MS, timeoutMs),
      hardCapMs: reviewHardCapMs(timeoutMs),
    });
    if (loss.lastSeenAt && loss.lastSeenAt !== review.lastSeenAt) review.lastSeenAt = loss.lastSeenAt;
    const reason = loss.reason;
    if (!reason) continue;
    const tail = reviewLogTail(review.logPath);
    review.state = 'blocked';
    review.error = shorten(tail ? `${reason} — log: ${tail}` : reason, REVIEW_ERROR_MAX);
    delete review.pid;
    delete review.lastSeenAt;
    blocked.push(item.id);
    log(`todo #${item.id}: review blocked — ${review.error}`);
  }
  return blocked;
}

/** How a pass stops a review child, injectable so a test never signals a real process. */
export interface ReviewChildControl {
  /** Whether a pid still runs this todo's review child. */
  matches?: (id: number, pid: number) => boolean;
  /** Stops one review child. */
  kill?: (pid: number) => void;
}

/**
 * Pids are reused, so a recorded pid alone must not prove that a stranger's process is the review
 * child about to be stopped: on Linux `/proc/<pid>/cmdline` has to name `todo review <id>`. A
 * platform without `/proc` (macOS) has no such proof to read, so its recorded pid is trusted.
 */
function defaultReviewChildMatches(id: number, pid: number): boolean {
  try {
    const parts = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf-8').split('\0').filter(Boolean);
    if (parts.length === 0) return false;
    const index = parts.indexOf('review');
    if (index <= 0) return false;
    // `<node> …/cli.js todo review <id> …`
    return parts[index - 1] === 'todo'
      && parts[index + 1] === String(id)
      && parts.some((part) => part.endsWith('cli.js'));
  } catch {
    return process.platform !== 'linux';
  }
}

/**
 * Stops the child of one review and clears its lock, so turning review off leaves nothing running
 * that could still report an `agreed`/`blocked` line afterwards.
 */
function stopReviewChild(
  home: string,
  id: number,
  review: TodoReview,
  log: (line: string) => void,
  control: ReviewChildControl = {},
): void {
  const matches = control.matches ?? defaultReviewChildMatches;
  const kill = control.kill ?? ((pid: number) => process.kill(pid, 'SIGTERM'));
  const candidates = new Set<number>();
  if (typeof review.pid === 'number' && review.pid > 0) candidates.add(review.pid);
  const holder = reviewLockHolder(home, id);
  if (holder !== null) candidates.add(holder);
  for (const pid of candidates) {
    if (pid === process.pid) continue;
    if (!matches(id, pid)) continue;
    try {
      kill(pid);
      log(`todo #${id}: đã dừng review child pid ${pid} (review đã tắt)`);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ESRCH') log(`todo #${id}: không dừng được review child pid ${pid}: ${errorText(e)}`);
    }
    if (reviewLockHolder(home, id) === pid) fs.rmSync(reviewLockPath(home, id), { force: true });
  }
}

/**
 * `defaults.review.enabled: false` means "stop reviewing". A review already queued or running for a
 * `done` todo is closed here, inside the pass lock, so the todo reports `done` instead of waiting for
 * a verdict nobody will produce, and the leftover attempt stops holding a review slot. The children
 * are stopped first, so nothing can conclude the review after it was settled.
 */
export function settleDisabledReviews(
  home: string,
  queue: TodoQueue,
  log: (line: string) => void,
  control: ReviewChildControl = {},
): number[] {
  const settled: number[] = [];
  for (const item of queue.items) {
    const review = item.review;
    if (!review || (review.state !== 'queued' && review.state !== 'running')) continue;
    if (reviewEnabled(item, queue)) continue;
    stopReviewChild(home, item.id, review, log, control);
    const previous = settleOpenReview(item);
    if (!previous) continue;
    settled.push(item.id);
    log(`todo #${item.id}: review ${previous} → idle (review đã tắt ở defaults.review.enabled)`);
  }
  return settled;
}

/**
 * A `done` todo with review enabled must end in `agreed` or `blocked`. When the review cannot even
 * start (no worktree, no model), it is marked `blocked` here — inside the pass lock, before
 * notifications are computed — so the chat gets one message instead of the todo sitting silent.
 */
export function blockUnstartableReviews(
  home: string,
  queue: TodoQueue,
  now: number,
  log: (line: string) => void,
): number[] {
  const registry = registryFor(home, log).registry;
  const blocked: number[] = [];
  for (const item of queue.items) {
    if (item.state !== 'done' || item.review) continue;
    const config = resolveReview(item, queue, registry);
    if (!config.enabled) continue;
    let reason: string | null = null;
    if (!normalizeOptional(item.worktreePath)) {
      reason = 'không có worktree để review; worker chưa tạo worktree';
    } else if (!config.model) {
      reason = missingModelError(item.projects[0], REVIEW_MODEL_KEYS);
    }
    if (reason === null) continue;
    item.review = {
      state: 'blocked',
      round: 0,
      attempt: 1,
      messages: [],
      error: shorten(reason, REVIEW_ERROR_MAX),
      startedAt: new Date(now).toISOString(),
    };
    blocked.push(item.id);
    log(`todo #${item.id}: review blocked — ${item.review.error}`);
  }
  return blocked;
}
