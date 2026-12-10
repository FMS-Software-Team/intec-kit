import fs from "node:fs";
import path from "node:path";
import { resumeCommand } from "../agent-resume.js";
import { clearRun, resetWorkerRun } from "../dashboard/runs.js";
import { execOrca, orcaCommand, stopPolicyOf, type OrcaRun, type ProjectRegistry } from "../projects.js";
import {
  RESUME_READY_POLL_MS, RESUME_READY_TIMEOUT_MS, type Admission, type RunOptions, type TodoItem, type TodoQueue,
} from "./types.js";
import {
  acquireLock, acquireTodoLock, asRecord, clearNeedsInput, clearVerifyResult, errorMessageOf,
  errorText, loadTodos, missingModelError, requireTodo, resolveRunner, saveTodos, sendableNow,
  shorten, sleepSync, warnLegacyModelFields, withLock,
} from "./store.js";
import {
  UNATTENDED_NOTE, admissionFor, capacityContext, estimateForAgent, findAgentTerminal,
  launchWithReplay, liveAgentMemoryMb, liveTerminals, ownAgentTerminals, requireDelivered,
  typeInto, type CapacityContext, type TerminalRow,
} from "./orca.js";

export interface ReplyResult {
  item: TodoItem;
  terminal: string;
}

/**
 * Types the answer into the agent's terminal and submits it, as a person at the keyboard would.
 * Clears the waiting flag; the next reconcile pass sets it again if the agent still waits.
 */
export function replyTodo(home: string, id: number, answer: string, options: RunOptions = {}): ReplyResult {
  const text = answer.trim();
  if (!text) throw new Error('the answer is empty');
  const cmd = options.cmd ?? orcaCommand();
  const run = options.run ?? execOrca;
  const item = requireTodo(loadTodos(home), id);
  if (item.state !== 'running') {
    const hint = item.state === 'done' || item.state === 'failed'
      ? `; hand it more work with: intec todo send ${id} "<request>"`
      : '';
    throw new Error(`todo #${id} is ${item.state}; only a running todo has an agent to answer${hint}`);
  }
  const terminal = findAgentTerminal(item, cmd, run);
  typeInto(item, terminal, text, cmd, run);
  let release: () => void;
  try {
    release = acquireLock(home);
  } catch (e) {
    // Another pass holds the queue; it reconciles the flag from Orca itself.
    if (e instanceof Error && e.message.startsWith('another ')) return { item, terminal };
    throw e;
  }
  try {
    const queue = loadTodos(home);
    const fresh = requireTodo(queue, id);
    if (fresh.needsInput) {
      clearNeedsInput(fresh);
      saveTodos(home, queue);
    }
    return { item: fresh, terminal };
  } finally {
    release();
  }
}

/** `/ak-cook`, the unattended note, then the previous brief and the new request on the same branch. */
export function buildContinuePrompt(item: TodoItem, request: string): string {
  return [
    '/ak-cook', '',
    UNATTENDED_NOTE, '',
    `Đây là lượt làm tiếp của todo #${item.id} trên worktree đã có (branch ${item.branch ?? 'hiện tại'}).`
    + ' Phiên trước đã kết thúc; đọc git log, git status và báo cáo trong plans/reports/ trước khi sửa, không làm lại từ đầu.',
    '',
    'Brief gốc:',
    item.brief.trim(),
    '',
    'Yêu cầu tiếp theo:',
    request.trim(),
  ].join('\n');
}

export interface SendResult {
  item: TodoItem;
  /** `queued`: no slot was free, so the request waits in the todo instead of failing. */
  via: 'terminal' | 'launch' | 'resume' | 'queued';
  /** The agent terminal that was typed into; null when a new agent was launched or the send queued. */
  terminal: string | null;
  agentHandle: string | null;
}

export interface SendOptions extends RunOptions {
  /** Replace a request already waiting for a slot instead of refusing the new one. */
  replace?: boolean;
}

export interface SendContext {
  cmd: string;
  run: OrcaRun;
  registry: ProjectRegistry | null;
  now: number;
  log: (line: string) => void;
  /** Test seam: waits while a resumed agent starts. */
  sleep?: (ms: number) => void;
  resumePollMs?: number;
  resumeTimeoutMs?: number;
}

/** `done` always qualifies; a `failed` todo or a `work-done`/`done` preview todo in fixing/testing qualifies with a worktree. */
function assertSendable(item: TodoItem): void {
  if (item.preview && (item.preview.phase === 'fixing' || item.preview.phase === 'testing')
    && (item.state === 'work-done' || item.state === 'done')) {
    if (sendableNow(item)) return;
    throw new Error(`todo #${item.id} is ${item.state} without a worktree; only a worktree from a previous run can take more work`);
  }
  if (item.state === 'done' || item.state === 'failed') {
    if (sendableNow(item)) return;
    if (item.state === 'failed') {
      throw new Error(`todo #${item.id} is failed without a worktree; start it again with: intec todo retry ${item.id}`);
    }
    throw new Error(`todo #${item.id} is ${item.state} without a worktree; only a worktree from a previous run can take more work`);
  }
  if (item.state === 'running') {
    throw new Error(`todo #${item.id} is running; answer its agent with: intec todo reply ${item.id} "<answer>"`);
  }
  if (item.state === 'approved') {
    throw new Error(`todo #${item.id} is approved; queue the follow-up work with: intec todo add --after ${item.id}`);
  }
  throw new Error(`todo #${item.id} is ${item.state}; only a done todo, or a failed one with a worktree, can take more work`);
}


function recordSend(item: TodoItem, text: string, via: 'terminal' | 'launch' | 'resume', now: number): void {
  item.state = 'running';
  item.error = null;
  // The typed request is newer than any pending stop decision, so the grace starts over.
  item.stopEligibleAt = undefined;
  clearVerifyResult(item);
  clearNeedsInput(item);
  item.followUps = [...(item.followUps ?? []), { at: new Date(now).toISOString(), text, via }];
}

/**
 * Records that a follow-up answers a blocked review, so the next pass may open a new attempt. The
 * attempt, mail and log stay: they are the history the next reviewer resumes from.
 */
function reopenBlockedReview(item: TodoItem): void {
  if (item.review?.state !== 'blocked') return;
  item.review.reopen = true;
}

/**
 * Waits until the terminal this resume opened is running the todo's agent. The budget is counted in
 * polls, not wall clock time, so an injected clock and an injected sleep still end the wait.
 */
function waitForResumedTerminal(
  item: TodoItem,
  handle: string | null,
  before: ReadonlySet<unknown>,
  ctx: SendContext,
): string | null {
  const pollMs = ctx.resumePollMs ?? RESUME_READY_POLL_MS;
  const attempts = Math.max(1, Math.ceil((ctx.resumeTimeoutMs ?? RESUME_READY_TIMEOUT_MS) / pollMs));
  const sleep = ctx.sleep ?? sleepSync;
  const ready = (row: TerminalRow): boolean => {
    const h = row.handle as string;
    if (handle ? h !== handle : before.has(row.handle)) return false;
    return row.agentIdentity === item.agent;
  };
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    let rows: TerminalRow[] = [];
    try {
      rows = liveTerminals(item, ctx.cmd, ctx.run);
    } catch {
      rows = [];
    }
    const found = rows.find(ready);
    if (found) return found.handle as string;
    sleep(pollMs);
  }
  return null;
}

/** The terminal this resume opened, whether or not its agent ever became ready. */
function newHandle(
  before: ReadonlySet<unknown>,
  item: TodoItem,
  ctx: SendContext,
): string | null {
  try {
    const fresh = liveTerminals(item, ctx.cmd, ctx.run)
      .find((row) => !before.has(row.handle));
    return (fresh?.handle as string | undefined) ?? null;
  } catch {
    return null;
  }
}

/** Closes a terminal whose agent never became ready; best effort, never fatal. */
function closeTerminalQuietly(handle: string, ctx: SendContext): void {
  try {
    ctx.run(ctx.cmd, ['terminal', 'close', '--terminal', handle, '--json']);
  } catch {
    // An already-dead terminal is the outcome we wanted.
  }
}

interface ResumeContext extends SendContext {
  model: string;
  effort: string | null;
}

/**
 * Resumes the recorded worker session in a new terminal of the same worktree, then types the
 * request into it. Returns null (after logging `resume-fallback` with the reason) whenever the
 * session cannot be brought back, so the caller can use the launch path instead of failing.
 */
function resumeWorker(
  item: TodoItem,
  text: string,
  ctx: ResumeContext,
): { handle: string } | null {
  const session = item.session;
  const fallback = (reason: string): null => {
    ctx.log(`todo #${item.id}: resume-fallback — ${reason}`);
    return null;
  };
  if (!session) return fallback('chưa ghi được phiên worker');
  const command = resumeCommand({
    agent: session.agent || item.agent,
    sessionFile: session.sessionFile ?? null,
    sessionId: session.sessionId ?? null,
    model: ctx.model,
    effort: ctx.effort,
  });
  if (!command) return fallback(`agent ${session.agent || item.agent} không có lệnh resume`);
  if (session.sessionFile && !fs.existsSync(session.sessionFile)) {
    return fallback(`file phiên đã mất: ${path.basename(session.sessionFile)}`);
  }
  if (!item.worktreePath) return fallback('không còn worktree');
  let before: Set<unknown>;
  try {
    before = new Set(liveTerminals(item, ctx.cmd, ctx.run).map((row) => row.handle));
  } catch (e) {
    return fallback(`không đọc được terminal list: ${errorText(e)}`);
  }
  try {
    const out = ctx.run(ctx.cmd, [
      'terminal', 'create',
      '--worktree', `path:${item.worktreePath}`,
      '--title', `intec todo #${item.id}`,
      '--command', command,
      '--json',
    ]);
    // The shape of the create reply is not part of the resume contract; only a failure matters.
    if (out.trim()) {
      try {
        const parsed = asRecord(JSON.parse(out), 'orca terminal create output');
        if (parsed.ok === false) return fallback(`orca terminal create: ${errorMessageOf(parsed)}`);
      } catch (e) {
        if (!(e instanceof SyntaxError)) throw e;
      }
    }
  } catch (e) {
    return fallback(`orca terminal create lỗi: ${errorText(e)}`);
  }
  const handle = waitForResumedTerminal(item, null, before, ctx);
  if (!handle) {
    const stale = newHandle(before, item, ctx);
    if (stale) closeTerminalQuietly(stale, ctx);
    return fallback(`agent chưa sẵn sàng sau ${Math.round((ctx.resumeTimeoutMs ?? RESUME_READY_TIMEOUT_MS) / 1000)}s`);
  }
  try {
    typeInto(item, handle, buildContinuePrompt(item, text), ctx.cmd, ctx.run, 'the request');
  } catch (e) {
    closeTerminalQuietly(handle, ctx);
    return fallback(`không gửi được request vào terminal đã resume: ${errorText(e)}`);
  }
  ctx.log(`todo #${item.id}: resume phiên ${path.basename(session.sessionFile ?? session.sessionId ?? '')} trong ${handle}`);
  return { handle };
}

/**
 * Hands one more request to a finished worker: types it into the agent's own terminal when it
 * still runs, otherwise resumes the recorded session (or starts a fresh agent when it cannot).
 * The todo returns to `running`, so the queue, the dashboard, `todo wait` and `todo ask` watch it
 * like any other run. The caller already holds the queue lock and already passed the admission gate.
 */
export function deliverSend(
  home: string,
  queue: TodoQueue,
  item: TodoItem,
  text: string,
  ctx: SendContext,
): Omit<SendResult, 'item'> {
  // Only a terminal that proves it runs this todo's agent may be typed into; a plain shell never is.
  const own = ownAgentTerminals(item, ctx.cmd, ctx.run);
  if (own.length > 1) {
    throw new Error(`todo #${item.id}: ${own.length} terminals in ${item.worktreePath} could be its agent; send the request in Orca`);
  }
  if (own.length === 1) {
    typeInto(item, own[0], text, ctx.cmd, ctx.run, 'the request');
    recordSend(item, text, 'terminal', ctx.now);
    reopenBlockedReview(item);
    // The old conclusion is not this turn's answer: a stale `done`/report would read as finished
    // on the very next status tick, before the worker has done anything at all.
    resetWorkerRun(home, item.id, ctx.now);
    // Handed over: a later pass must never send this request a second time.
    item.pendingSend = undefined;
    saveTodos(home, queue);
    return { via: 'terminal', terminal: own[0], agentHandle: own[0] };
  }

  warnLegacyModelFields(home, item, ctx.log, 'runner');
  const effective = resolveRunner(ctx.registry, item, queue);
  const model = effective.model;
  if (!model) throw new Error(`todo #${item.id}: ${missingModelError(item.projects[0], ['runner.model (projects.yaml)', 'defaults.model'])}`);

  // The worker is stopped: bring the very same session back before considering a fresh agent.
  const policy = stopPolicyOf(ctx.registry, item.projects[0]);
  if (policy.stopAfterDone && item.session) {
    const resumed = resumeWorker(item, text, {
      ...ctx, model, effort: effective.effort ?? null,
    });
    if (resumed) {
      item.model = model;
      item.effort = effective.effort;
      recordSend(item, text, 'resume', ctx.now);
      reopenBlockedReview(item);
      // The old conclusion is not this turn's answer; the recorded session stays untouched.
      resetWorkerRun(home, item.id, ctx.now);
      delete item.stoppedAt;
      item.pendingSend = undefined;
      saveTodos(home, queue);
      return { via: 'resume', terminal: resumed.handle, agentHandle: resumed.handle };
    }
  }

  const args = [
    'agent', 'launch',
    '--agent', item.agent,
    '--worktree', `path:${item.worktreePath}`,
    '--surface', 'terminal',
    '--model', model,
  ];
  if (effective.effort) args.push('--effort', effective.effort);
  args.push('--prompt', buildContinuePrompt(item, text), '--json');
  const launched = launchWithReplay({ cmd: ctx.cmd, run: ctx.run }, args, 'agent launch');
  requireDelivered(launched, 'Orca started the agent but the request');
  item.model = model;
  item.effort = effective.effort;
  item.orcaSessionId = launched.orcaSessionId;
  item.operationId = launched.operationId;
  recordSend(item, text, 'launch', ctx.now);
  reopenBlockedReview(item);
  // A fresh session starts its own record; the concluded one must not be shown against it.
  clearRun(home, item.id);
  item.pendingSend = undefined;
  saveTodos(home, queue);
  return { via: 'launch', terminal: null, agentHandle: launched.agentHandle };
}

/**
 * Sends one more request to a finished worker. Without a free slot the request is stored on the
 * todo (`pendingSend`) and goes out on the next `todo run` that finds room, so nothing typed here
 * is ever dropped. One request may wait per todo; `replace` swaps it instead of refusing.
 */
/**
 * A resume keeps the todo's own worktree and session, so RAM pressure is something it waits for
 * rather than something that turns the typed text into a queued request for a later pass.
 */
function waitForAgentMemory(
  capacity: CapacityContext,
  queue: TodoQueue,
  item: TodoItem,
  options: SendOptions,
  log: (line: string) => void,
): Admission {
  const needMb = estimateForAgent(queue, item, capacity.registry, capacity.estimate).mb;
  const budget = Math.round(capacity.capacity.agent_memory_budget_gb * 1024);
  const inUse = (): number => liveAgentMemoryMb(queue, capacity.registry, capacity.estimate, item.id);
  const waitMs = options.resumeMemoryWaitMs ?? RESUME_READY_TIMEOUT_MS;
  const pollMs = options.resumePollMs ?? RESUME_READY_POLL_MS;
  const sleep = options.resumeSleep ?? sleepSync;
  const attempts = Math.max(1, Math.ceil(waitMs / pollMs));
  let used = inUse();
  if (used + needMb <= budget) return { ok: true };
  log(`todo #${item.id}: chờ RAM cho lần resume (${used}MB + ${needMb}MB > ${budget}MB)`);
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    sleep(pollMs);
    used = inUse();
    if (used + needMb <= budget) return { ok: true };
  }
  return {
    ok: false,
    reason: 'over-memory',
    detail: `RAM agent ước tính ${used}MB + ${needMb}MB > ngân sách ${budget}MB (đã chờ ${Math.round(waitMs / 1000)}s)`,
  };
}

export function sendTodo(home: string, id: number, request: string, options: SendOptions = {}): SendResult {
  const text = request.trim();
  if (!text) throw new Error('the follow-up request is empty');
  const cmd = options.cmd ?? orcaCommand();
  const run = options.run ?? execOrca;
  const log = options.log ?? (() => {});
  const now = (options.now ?? Date.now)();
  return withLock(home, () => {
    const queue = loadTodos(home);
    const item = requireTodo(queue, id);
    assertSendable(item);

    // One request may wait per todo, whether or not a slot is free right now: a waiting text must
    // never be replaced silently by the next one that happens to arrive when a slot opened.
    const waiting = item.pendingSend;
    if (waiting && !options.replace) {
      throw new Error(`todo #${id}: đã có request chờ slot từ ${waiting.at} (${shorten(waiting.text, 80)});`
        + ` gửi lại với --replace để thay nó, hoặc chờ lượt todo run kế tiếp`);
    }

    // Running an item again costs a slot like any other dispatch, so it passes the same gate.
    const capacity = capacityContext(home, options, log);
    const resumable = Boolean(item.session) && stopPolicyOf(capacity.registry, item.projects[0]).stopAfterDone;
    let admission = admissionFor(capacity, queue, item);
    if (!admission.ok && resumable && admission.reason === 'over-memory') {
      admission = waitForAgentMemory(capacity, queue, item, options, log);
      if (!admission.ok) throw new Error(`todo #${id}: ${admission.detail}`);
    }
    if (!admission.ok) {
      // The text the caller just typed is kept on the todo; the item itself does not change state,
      // so the next pass can hand it over exactly like a fresh `send`.
      item.pendingSend = { at: new Date(now).toISOString(), text, via: 'launch', reason: admission.detail };
      saveTodos(home, queue);
      return { item, via: 'queued' as const, terminal: null, agentHandle: null };
    }

    const ctx: SendContext = {
      cmd,
      run,
      registry: capacity.registry,
      now,
      log,
      ...(options.resumeSleep ? { sleep: options.resumeSleep } : {}),
      ...(options.resumePollMs === undefined ? {} : { resumePollMs: options.resumePollMs }),
      ...(options.resumeTimeoutMs === undefined ? {} : { resumeTimeoutMs: options.resumeTimeoutMs }),
    };
    // ONE per-todo lock serializes a stop, a resume and a launch of the same todo.
    const release = acquireTodoLock(home, id, log);
    try {
      return { item, ...deliverSend(home, queue, item, text, ctx) };
    } finally {
      release();
    }
  });
}
