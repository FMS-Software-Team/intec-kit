import { randomBytes } from "node:crypto";
import { patchReviewerRun, writeReviewerRun } from "../dashboard/runs.js";
import { tryPersistEvidenceBundle } from "../evidence-bundle.js";
import { acquireFileLock } from "../flock.js";
import { execOrca, orcaCommand, type OrcaRun } from "../projects.js";
import {
  REVIEW_HARD_CAP_MS, REVIEW_POLL_MS, REVIEW_TURN_TIMEOUT_MS,
  type ReviewVia, type RunOptions, type TodoItem, type TodoReview,
} from "./types.js";
import {
  REVIEW_MODEL_KEYS, errorText, loadTodos, missingModelError, normalizeOptional, requireTodo,
  resolveReview, resolveReviewTimeoutMs, reviewHardCapMs, reviewLockPath, saveTodos,
  settleOpenReview, sleepSync, warnLegacyModelFields, withLock, withLockRetry, type ResolvedReview,
} from "./store.js";
import {
  launchWithReplay, registryFor, requireDelivered, reviewerHandles, typeInto, verifyConfigOf,
  type WorktreeLaunch,
} from "./orca.js";
import { flushReviewNotifications } from "./notify.js";
import {
  appendReviewMail, assertReviewable, blankReview, failReview, isTerminalReview, patchReview,
  patchReviewRetry, reviewLogPath,
} from "./review-state.js";
import {
  awaitReviewMail, buildReviewPrompt, buildReviewRequest, buildWorkerAck, buildWorkerRequest,
  closeReviewerTerminals, liveHandles, noteTyped, partyTerminal, verdictPassed,
  type ReviewTarget, type ReviewTurn,
} from "./review-mail.js";
import { blockReviewJob, defaultSpawnReview } from "./review-runner.js";

/** One launch for the whole conversation: same worktree, terminal surface, read-only brief. */
function launchReviewer(item: TodoItem, config: ResolvedReview, cmd: string, run: OrcaRun, prompt: string): WorktreeLaunch {
  // Never launch with an empty `--model`: an unset model is a config error, not a default run.
  if (!config.model) throw new Error(missingModelError(item.projects[0], REVIEW_MODEL_KEYS));
  const args = [
    'agent', 'launch',
    '--agent', config.agent,
    '--worktree', `path:${item.worktreePath}`,
    '--surface', 'terminal',
    '--model', config.model,
  ];
  if (config.effort) args.push('--effort', config.effort);
  args.push('--prompt', prompt, '--json');
  const launched = launchWithReplay({ cmd, run }, args, 'agent launch');
  requireDelivered(launched, 'Orca started the reviewer but the review brief');
  if (!launched.agentHandle) {
    throw new Error('the reviewer started without a terminal handle; set review.agent to an agent that opens a terminal');
  }
  return launched;
}

export interface ReviewOptions extends RunOptions {
  /** Attempt a detached child was spawned for; absent opens the next attempt (manual review). */
  attempt?: number;
}

/** One nonce per review run; the marker typed before each request carries it too. */
function reviewNonce(): string {
  return randomBytes(8).toString('hex');
}

/**
 * Claims (or resumes) one attempt under the queue lock. `null` means another attempt already owns
 * this todo, so a late child does nothing instead of reopening a concluded review.
 */
function claimReviewAttempt(
  home: string,
  id: number,
  requested: number | undefined,
  now: number,
  log?: (line: string) => void,
): { item: TodoItem; attempt: number; reuse: boolean } | null {
  // A spawned child can arrive while the queue pass that started it still holds the lock; waiting a
  // moment keeps that race from killing a review the queue had just queued (an empty log, a child
  // that never claimed its attempt, and a `blocked` line nobody asked for).
  return withLockRetry(home, () => {
    const queue = loadTodos(home);
    const item = requireTodo(queue, id);
    const previous = item.review;
    if (requested !== undefined && previous && previous.attempt !== requested) return null;
    // A child that arrives after its attempt already concluded must not reopen it.
    if (requested !== undefined && previous && previous.attempt === requested && isTerminalReview(previous)) {
      return null;
    }
    const attempt = requested ?? (previous?.attempt ?? 0) + 1;
    const review: TodoReview = previous ?? blankReview();
    // A reviewer stranded by a blocked (or agreed) attempt is never reused: the new attempt gets a
    // clean session instead of typing into a terminal nobody listens to. Its handle is kept so it
    // can still be excluded from the worker's terminal candidates. Only a `running` attempt was
    // interrupted rather than concluded, so only its open conversation may be continued; a `queued`
    // claim still has no conversation of its own.
    const reuse = previous?.state === 'running';
    review.attempt = attempt;
    review.round = 0;
    review.startedAt = new Date(now).toISOString();
    // Every attempt writes its own log, so a blocked attempt never quotes the first one's tail.
    review.logPath = reviewLogPath(home, id, attempt);
    // The previous attempt's activity says nothing about this one.
    delete review.lastSeenAt;
    // A new attempt is running by definition, even when the previous attempt ended blocked/agreed.
    review.state = 'running';
    delete review.error;
    // The process that owns the attempt names itself, so a `running` record always has a pid to
    // reap: the spawner writes one too, but this overwrites it with the process actually running.
    review.pid = process.pid;
    item.review = review;
    // A new attempt gets a fresh notify budget, so a gave-up event can report its new ending.
    item.notifyGaveUp = undefined;
    item.notifyGaveUpKey = undefined;
    item.notifyAttempts = undefined;
    item.notifyError = undefined;
    saveTodos(home, queue);
    return { item, attempt, reuse };
  }, log);
}

/** Marks the attempt `idle` when a person already approved or cancelled the todo. */
function settleSkippedReview(home: string, id: number, log: (line: string) => void): TodoItem {
  const item = withLock(home, () => {
    const queue = loadTodos(home);
    const current = requireTodo(queue, id);
    if (settleOpenReview(current)) saveTodos(home, queue);
    return current;
  });
  log(`todo #${id}: review bỏ qua — todo đã ${item.state}`);
  return item;
}

/**
 * Runs one review conversation for a done todo: the reviewer is launched once, then the two
 * sessions exchange mail until the reviewer passes and the worker confirms, or the round limit
 * is reached. Every failure ends at `review.state = blocked` with one short line, and never
 * touches the todo's own state. Returns quietly when a person already settled the todo or when
 * another attempt (or another process) owns the review.
 */
export function reviewTodo(home: string, id: number, options: ReviewOptions = {}): TodoItem {
  const log = options.log ?? (() => {});
  const cmd = options.cmd ?? orcaCommand();
  const run = options.run ?? execOrca;
  const now = options.now ?? Date.now;
  const turn: ReviewTurn = {
    pollMs: Math.max(1, options.reviewPollMs ?? REVIEW_POLL_MS),
    timeoutMs: Math.max(1, options.reviewTimeoutMs ?? REVIEW_TURN_TIMEOUT_MS),
    hardCapMs: REVIEW_HARD_CAP_MS,
    sleep: options.reviewSleep ?? sleepSync,
    now,
    nonce: reviewNonce(),
  };
  let release: () => void;
  try {
    release = acquireFileLock(reviewLockPath(home, id), {
      label: `intec todo review #${id}`,
      hint: 'delete the file only if that review crashed',
      stealIfDead: true,
    });
  } catch (e) {
    // A second review of the same todo is expected (manual re-run beside a child): report it and
    // leave the queue untouched instead of throwing out of a detached child.
    const current = loadTodos(home).items.find((i) => i.id === id) ?? null;
    if (current && e instanceof Error && e.message.startsWith('another ')) {
      log(`todo #${id}: review đang chạy ở tiến trình khác — bỏ qua lần này`);
      return current;
    }
    throw e;
  }
  try {
    const queue = loadTodos(home);
    const item = requireTodo(queue, id);
    if (item.state === 'approved' || item.state === 'cancelled') return settleSkippedReview(home, id, log);
    assertReviewable(item, verifyConfigOf(registryFor(home, log).registry, item));
    const config = resolveReview(item, queue, registryFor(home, log).registry);
    // The queue is read on every start, so an edited ceiling applies to the next review run.
    turn.timeoutMs = resolveReviewTimeoutMs(item, queue, options.reviewTimeoutMs);
    turn.hardCapMs = reviewHardCapMs(turn.timeoutMs);
    const claimed = claimReviewAttempt(home, id, options.attempt, now(), log);
    if (!claimed) {
      log(`todo #${id}: attempt ${options.attempt} đã bị thay bằng attempt khác — bỏ qua`);
      return item;
    }
    // The review log must say it started: an empty log cannot tell a working reviewer from a hung one.
    log(`todo #${id}: review attempt ${claimed.attempt} bắt đầu (pid ${process.pid},`
      + ` reviewer ${config.agent}${config.model ? `/${config.model}` : ''})`);
    // Only the review side belongs in a review log, and only once per attempt: a resume must not
    // repeat a warning about fields this run never reads.
    if (claimed.attempt === 1) warnLegacyModelFields(home, claimed.item, log, 'review');
    try {
      if (!claimed.item.worktreePath) throw new Error('no worktree to review; the worker never created one');
      if (!config.model) throw new Error(missingModelError(claimed.item.projects[0], REVIEW_MODEL_KEYS));
      return runReview(home, claimed.item, config, turn, cmd, run, now, claimed.attempt, claimed.reuse, log);
    } catch (e) {
      failReview(home, id, e, log, claimed.attempt);
    }
  } finally {
    release();
    // `agreed` and `blocked` both report immediately; a failed send stays queued for the next pass.
    flushReviewNotifications(home, id, options, log);
  }
}

/** Result of opening one review attempt as a detached child. */
export interface StartedReview {
  item: TodoItem;
  attempt: number;
  /** Pid of the detached child; null when it could not start (the attempt is then blocked). */
  pid: number | null;
  logPath: string;
}

/**
 * Opens one review attempt as a detached child, exactly as a queue pass does, so closing the
 * terminal that asked for the review no longer kills it. The attempt is claimed under the queue
 * lock before the spawn, so the queue shows `queued` with the pid while the child owns it. A child
 * that cannot start ends that attempt at `blocked` with the real reason, never at `queued`.
 */
export function startReviewAttempt(home: string, id: number, options: ReviewOptions = {}): StartedReview {
  const log = options.log ?? (() => {});
  const spawnReview = options.spawnReview ?? defaultSpawnReview;
  const now = (options.now ?? Date.now)();
  // Fail in front of the person who asked: a todo that cannot be reviewed never reaches a spawn.
  const before = requireTodo(loadTodos(home), id);
  const registry = registryFor(home, log).registry;
  assertReviewable(before, verifyConfigOf(registry, before));
  if (!normalizeOptional(before.worktreePath)) {
    throw new Error(`todo #${id} has no worktree to review; the worker never created one`);
  }
  if (!resolveReview(before, loadTodos(home), registry).model) {
    throw new Error(missingModelError(before.projects[0], REVIEW_MODEL_KEYS));
  }
  const claim = withLock(home, () => {
    const queue = loadTodos(home);
    const item = requireTodo(queue, id);
    const previous = item.review;
    if (previous && (previous.state === 'queued' || previous.state === 'running')) {
      // Re-claiming the same attempt is how a lost child is replaced; a different one would race it.
      if (options.attempt !== previous.attempt) {
        throw new Error(`todo #${id}: review attempt ${previous.attempt} đang ${previous.state}; chờ nó kết luận rồi review lại`);
      }
    }
    const attempt = options.attempt ?? (previous?.attempt ?? 0) + 1;
    const logPath = reviewLogPath(home, id, attempt);
    const review: TodoReview = previous ?? blankReview();
    // The mail stays as history for the reviewer prompt; round/pid belong to this attempt alone.
    review.state = 'queued';
    review.round = 0;
    review.attempt = attempt;
    review.startedAt = new Date(now).toISOString();
    review.logPath = logPath;
    delete review.pid;
    delete review.error;
    delete review.reopen;
    item.review = review;
    saveTodos(home, queue);
    return { attempt, logPath };
  }, log);

  const job = { id, attempt: claim.attempt, logPath: claim.logPath, home };
  let pid: number | null = null;
  let reason = 'không spawn được tiến trình review';
  try {
    const spawned = spawnReview(job, {
      ...(options.reviewTimeoutMs === undefined ? {} : { reviewTimeoutMs: options.reviewTimeoutMs }),
    });
    pid = spawned.pid;
    if (!pid && spawned.error) reason = spawned.error;
  } catch (e) {
    reason = errorText(e);
  }
  if (!pid) {
    blockReviewJob(home, job, reason, log);
    flushReviewNotifications(home, id, options, log);
    return { item: requireTodo(loadTodos(home), id), attempt: claim.attempt, pid: null, logPath: claim.logPath };
  }
  // Record the pid only while this attempt still owns the review, as a queue pass does.
  withLock(home, () => {
    const queue = loadTodos(home);
    const item = queue.items.find((entry) => entry.id === id);
    if (!item?.review || item.review.attempt !== claim.attempt) return;
    item.review.pid = pid;
    saveTodos(home, queue);
  }, log);
  log(`todo #${id}: review attempt ${claim.attempt} chạy nền (pid ${pid}, log ${claim.logPath})`);
  return { item: requireTodo(loadTodos(home), id), attempt: claim.attempt, pid, logPath: claim.logPath };
}

/**
 * The reviewer's own run record, written before the launch so the reviewer session can find its
 * role, configured model and workspace without parsing the project registry.
 */
function writeReviewerClaim(home: string, item: TodoItem, config: ResolvedReview, attempt: number, nonce: string): void {
  try {
    writeReviewerRun(home, {
      todoId: item.id,
      attempt,
      configuredModel: config.model,
      configuredEffort: config.effort,
      worktreePath: item.worktreePath,
      worktrees: item.worktrees ?? [],
      nonce,
    });
  } catch {
    // The queue still owns the review; a missing claim only costs the reviewer its own badge.
  }
}

function runReview(
  home: string,
  item: TodoItem,
  config: ResolvedReview,
  turn: ReviewTurn,
  cmd: string,
  run: OrcaRun,
  now: () => number,
  attempt: number,
  reuseAllowed: boolean,
  log: (line: string) => void,
): TodoItem {
  const at = (): string => new Date(now()).toISOString();
  const previous = item.review;
  const handles = liveHandles(item, cmd, run);
  const storedReviewer = previous?.reviewerTerminal ?? null;
  const storedReviewers = reviewerHandles(item);
  const storedSession = item.reviewOrcaSessionId ?? null;
  // A reviewer still open in the worktree keeps its conversation; pi launches return no session id,
  // so the terminal handle alone decides whether the old reviewer is still there.
  const reuse = reuseAllowed && Boolean(storedReviewer && handles.includes(storedReviewer));
  // A fresh attempt must not leave the previous reviewer open: it is a second terminal of the same
  // agent in this worktree, which is exactly what makes the worker look ambiguous.
  if (!reuse) closeReviewerTerminals(item, storedReviewers, cmd, run, log);
  // The reviewer's terminal never counts as a candidate for the worker, reused or not.
  const mainTerminal = partyTerminal(item, storedReviewer, cmd, run, 'worker (main)');
  patchReview(home, item.id, { state: 'running', round: 1, error: null, mainTerminal, attempt });

  const target = (sessionId: string | null, terminal: string | null): ReviewTarget => ({
    sessionId, terminal, home, worktreePath: item.worktreePath, cursor: null, seen: 0,
  });
  let reviewer: ReviewTarget;
  if (reuse) {
    reviewer = target(storedSession, storedReviewer);
  } else {
    const prompt = buildReviewPrompt(item, config, turn.nonce, attempt);
    writeReviewerClaim(home, item, config, attempt, turn.nonce);
    const launched = launchReviewer(item, config, cmd, run, prompt);
    reviewer = target(launched.orcaSessionId, launched.agentHandle);
    // The launch prompt is the text only this session carries, so it identifies its file later.
    noteTyped(reviewer, prompt);
    patchReview(home, item.id, {
      reviewerTerminal: launched.agentHandle ?? undefined,
      // Every attempt's reviewer stays listed, so none of them can pass as the worker later.
      reviewerTerminals: [...new Set([...storedReviewers, ...(launched.agentHandle ? [launched.agentHandle] : [])])],
      reviewerSessionId: launched.orcaSessionId,
      attempt,
    });
    patchReviewerRun(home, item.id, attempt, {
      terminalHandle: launched.agentHandle ?? null,
      oracleSessionId: launched.orcaSessionId ?? null,
    });
  }
  const main: ReviewTarget = target(item.orcaSessionId, mainTerminal);
  if (!reviewer.terminal || !main.terminal) {
    throw new Error('both review sessions need a terminal handle before mail can be sent');
  }
  const reviewerTerminal = reviewer.terminal;
  const mainTerminal_ = main.terminal;
  const readInfo = (party: ReviewTarget): { via: ReviewVia; source: string | null } => ({
    via: party.via ?? 'terminal', source: party.source ?? null,
  });

  let answered = false;
  // A reused reviewer must be told this run's nonce before its first answer counts.
  let needRequest = reuse;
  for (let round = 1; round <= config.rounds; round++) {
    patchReview(home, item.id, { state: 'running', round, attempt });
    log(`todo #${item.id}: review round ${round}/${config.rounds} — chờ reviewer trả lời`);
    if (needRequest) {
      const request = buildReviewRequest(item, config, round, turn.nonce);
      noteTyped(reviewer, request);
      typeInto(item, reviewerTerminal, request, cmd, run, 'the review request');
    }
    needRequest = true;
    const reply = awaitReviewMail(item, reviewer, 'reviewer', turn, cmd, run, round, [main]);
    appendReviewMail(home, item.id, { at: at(), from: 'reviewer', ...reply }, round, attempt, readInfo(reviewer));

    if (verdictPassed(reply)) {
      if (!answered) {
        const ackRequest = buildWorkerAck(reply, turn.nonce, round);
        noteTyped(main, ackRequest);
        typeInto(item, mainTerminal_, ackRequest, cmd, run, 'the review verdict');
        const ack = awaitReviewMail(item, main, 'worker (main)', turn, cmd, run, round, [reviewer]);
        appendReviewMail(home, item.id, { at: at(), from: 'main', ...ack }, round, attempt, readInfo(main));
        answered = ack.kind === 'answer';
      }
      if (answered) {
        // The conclusion is the only record of how this attempt ended, so a busy queue waits.
        patchReviewRetry(home, item.id, { state: 'agreed', round, error: null, attempt, lastSeenAt: null }, log);
        const updatedQueue = loadTodos(home);
        const agreed = requireTodo(updatedQueue, item.id);
        tryPersistEvidenceBundle({ home, item: agreed, queue: updatedQueue });
        return agreed;
      }
      continue;
    }

    const findingsRequest = buildWorkerRequest(reply, round, config.rounds, turn.nonce);
    noteTyped(main, findingsRequest);
    typeInto(item, mainTerminal_, findingsRequest, cmd, run, 'the review findings');
    const fix = awaitReviewMail(item, main, 'worker (main)', turn, cmd, run, round, [reviewer]);
    appendReviewMail(home, item.id, { at: at(), from: 'main', ...fix }, round, attempt, readInfo(main));
    if (fix.kind === 'answer') answered = true;
  }
  throw new Error(`review did not agree within ${config.rounds} round(s)`);
}
