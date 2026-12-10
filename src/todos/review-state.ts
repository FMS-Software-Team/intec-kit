import fs from "node:fs";
import path from "node:path";
import { type VerifyConfig } from "../verify.js";
import {
  REVIEW_ERROR_MAX, REVIEW_LOG_TAIL_LINES, type ReviewState, type ReviewVia,
  type TodoItem, type TodoMail, type TodoReview,
} from "./types.js";
import {
  errorText, loadTodos, requireTodo, reviewLockPath, saveTodos, shorten, withLock, withLockRetry,
} from "./store.js";

/** Where a detached review child writes its stdout/stderr, so a crash explains itself. */
export function reviewLogPath(home: string, id: number, attempt: number): string {
  return path.join(home, '.local', 'state', 'intec', 'logs', `review-${id}-${attempt}.log`);
}

/** The last lines the child wrote, quoted so `blocked` says why instead of only "it died". */
export function reviewLogTail(logPath: string | undefined): string {
  if (!logPath) return '';
  try {
    const lines = fs.readFileSync(logPath, 'utf-8')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    return lines.slice(-REVIEW_LOG_TAIL_LINES).join(' / ');
  } catch {
    return '';
  }
}

/**
 * The pid named by a review lock file, or null when there is none to read. The lock file exists for
 * the whole run, so it is the only proof that a `running` record with no pid still has a child.
 */
export function reviewLockHolder(home: string, id: number): number | null {
  try {
    const pid = Number(fs.readFileSync(reviewLockPath(home, id), 'utf-8').trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Whether a live `intec todo review` still holds this todo's review lock. The lock file names the
 * holder pid and exists for the whole run, so it is the only proof that a `running` record with no
 * pid still has a child behind it.
 */
export function reviewLockAlive(home: string, id: number, alive: (pid: number) => boolean): boolean {
  const pid = reviewLockHolder(home, id);
  return pid !== null && alive(pid);
}

export interface ReviewPatch {
  state?: ReviewState;
  round?: number;
  attempt?: number;
  /** Empty string clears the last error. */
  error?: string | null;
  mainTerminal?: string;
  reviewerTerminal?: string;
  /** The full list of reviewer terminals, replacing whatever the record had. */
  reviewerTerminals?: string[];
  reviewerSessionId?: string | null;
  pid?: number | null;
  startedAt?: string | null;
  /** Empty string clears the last activity mark, like `error`. */
  lastSeenAt?: string | null;
  logPath?: string;
}


/** An empty review record; `attempt` 0 means no run has claimed it yet. */
export function blankReview(state: ReviewState = 'idle'): TodoReview {
  return { state, round: 0, attempt: 0, messages: [] };
}

/** `agreed`/`blocked` are terminal for their attempt; only a new attempt may move them. */
export function isTerminalReview(review: Pick<TodoReview, 'state'>): boolean {
  return review.state === 'agreed' || review.state === 'blocked';
}

/** The patch itself, applied while the caller already holds the queue lock. */
function applyReviewPatch(home: string, id: number, patch: ReviewPatch): TodoReview {
  const queue = loadTodos(home);
  const item = requireTodo(queue, id);
  const review: TodoReview = item.review ?? blankReview();
  const sameAttempt = patch.attempt === undefined || patch.attempt === review.attempt;
  // A terminal attempt must never reopen as `running`; moving between terminal states
  // (`blocked` → `agreed` after a manual re-run) is a real conclusion, not a downgrade.
  const downgrade = sameAttempt && isTerminalReview(review) && patch.state === 'running';
  if (patch.state && !downgrade) review.state = patch.state;
  // A concluded attempt has no live child left, so its pid would only name a stranger's process later.
  if (patch.state === 'agreed' || patch.state === 'blocked') delete review.pid;
  if (patch.round !== undefined) review.round = patch.round;
  if (patch.attempt !== undefined) review.attempt = patch.attempt;
  if (patch.error !== undefined) {
    if (patch.error) review.error = patch.error;
    else delete review.error;
  }
  if (patch.mainTerminal) review.mainTerminal = patch.mainTerminal;
  if (patch.reviewerTerminal) review.reviewerTerminal = patch.reviewerTerminal;
  if (patch.reviewerTerminals) {
    const handles = [...new Set(patch.reviewerTerminals.filter(Boolean))];
    if (handles.length) review.reviewerTerminals = handles;
    else delete review.reviewerTerminals;
  }
  if (patch.reviewerSessionId !== undefined) {
    if (patch.reviewerSessionId) item.reviewOrcaSessionId = patch.reviewerSessionId;
    else delete item.reviewOrcaSessionId;
  }
  if (patch.pid !== undefined) {
    if (patch.pid === null) delete review.pid;
    else review.pid = patch.pid;
  }
  if (patch.startedAt !== undefined) {
    if (patch.startedAt === null) delete review.startedAt;
    else review.startedAt = patch.startedAt;
  }
  if (patch.lastSeenAt !== undefined) {
    if (patch.lastSeenAt === null) delete review.lastSeenAt;
    else review.lastSeenAt = patch.lastSeenAt;
  }
  if (patch.logPath) review.logPath = patch.logPath;
  item.review = review;
  saveTodos(home, queue);
  return review;
}

/** One short lock per queue change, never around an Orca call. */
export function patchReview(home: string, id: number, patch: ReviewPatch): TodoReview {
  return withLock(home, () => applyReviewPatch(home, id, patch));
}

/**
 * A conclusion (`agreed`, `blocked`) is the only record of how an attempt ended, so a queue lock
 * another command holds for a moment must not lose it: wait briefly, then give up loudly.
 */
export function patchReviewRetry(home: string, id: number, patch: ReviewPatch, log?: (line: string) => void): TodoReview {
  return withLockRetry(home, () => applyReviewPatch(home, id, patch), log);
}

/**
 * Appends one mail and moves the review state in the same lock, so a tree is never half-written.
 * Mail from another attempt, or arriving after this attempt reached `agreed`/`blocked`, is dropped:
 * a late reply must never reopen a review that already concluded.
 */
export function appendReviewMail(
  home: string,
  id: number,
  mail: TodoMail,
  round: number,
  attempt: number,
  read?: { via: ReviewVia; source: string | null },
): TodoReview {
  return withLock(home, () => {
    const queue = loadTodos(home);
    const item = requireTodo(queue, id);
    const review: TodoReview = item.review ?? blankReview('running');
    if (review.attempt !== attempt || isTerminalReview(review)) return review;
    review.messages = [...review.messages, mail];
    review.round = round;
    review.state = 'running';
    delete review.error;
    if (read) item.reviewChannel = { via: read.via, source: read.source };
    item.review = review;
    saveTodos(home, queue);
    return review;
  });
}

/**
 * Records the stop reason and still throws, so `todo run` can move on to the next item. The real
 * failure is kept even when the queue is momentarily busy: a lock that wins only costs one line.
 */
export function failReview(home: string, id: number, raw: unknown, log: (line: string) => void, attempt?: number): never {
  const message = shorten(errorText(raw), REVIEW_ERROR_MAX);
  try {
    // A conclusion is not a live claim: the activity mark of the pass that saw it must go.
    patchReviewRetry(home, id, { state: 'blocked', error: message, attempt, lastSeenAt: null }, log);
  } catch (e) {
    // The retry window ran out and another command still holds the queue. Say that on its own
    // line; the error below is still the failure that ended the review, never the lock.
    log(`todo #${id}: could not record the review conclusion after retrying the queue lock: ${errorText(e)}`);
  }
  log(`todo #${id}: review blocked — ${message}`);
  throw new Error(`todo #${id}: review blocked — ${message}`);
}

/**
 * Verify runs before review (R12): a project that declares `verify:` must have a passed run, so a
 * reviewer never argues about behaviour nothing has exercised yet.
 */
export function assertReviewable(item: TodoItem, verify: VerifyConfig | null): void {
  if (item.state === 'running' || item.state === 'dispatching') {
    throw new Error(`todo #${item.id} is ${item.state}; review starts after the worker ends (done)`);
  }
  if (item.state === 'work-done' || (item.state === 'verify-queued' && item.worktreePath)) {
    throw new Error(`todo #${item.id} is ${item.state}; chạy verify trước: intec todo verify ${item.id}`);
  }
  if (item.state === 'verify-queued') {
    throw new Error(`todo #${item.id} is verify-queued: chưa được giao việc, chờ slot rồi chạy intec todo run`);
  }
  if (item.state !== 'done' && item.state !== 'approved') {
    throw new Error(`todo #${item.id} is ${item.state}; only a done todo can be reviewed`);
  }
  if (verify && item.verify?.state !== 'passed') {
    throw new Error(`todo #${item.id} chưa qua verify (verify.state=${item.verify?.state ?? 'chưa chạy'}); chạy intec todo verify ${item.id} trước khi review`);
  }
}
