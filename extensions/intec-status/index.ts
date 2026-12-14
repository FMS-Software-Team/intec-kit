import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findTodoForCwd, readQueue, type QueueDefaultsSnapshot, type QueueSnapshot, type TodoSnapshot } from './todos.js';

/**
 * intec-status: publishes what this pi session is doing into
 * `~/.local/state/intec/runs/<todoId>.json` so `intec web` can show it.
 *
 * It never calls HTTP and never writes the queue. Outside a worktree that belongs to a
 * running todo it is a silent no-op.
 */

// Minimal structural types: the extension runs under pi's jiti loader, where importing
// pi's own type package from this repo would not resolve.
type Handler = (event: any, ctx: any) => unknown;
interface PiLike {
  on(event: string, handler: Handler): void;
  registerTool(definition: Record<string, unknown>): void;
}

export type RunPhase = 'starting' | 'working' | 'waiting' | 'done' | 'failed' | 'unreported';

export interface ChecklistItem { key: string; subject: string; status: string }
export interface Activity { type: string; label: string; at: string }

export interface RunRecord {
  version: 1;
  runner: string;
  todoId: number;
  /** `reviewer` records live in their own file, so they never overwrite the worker's. */
  role: 'worker' | 'reviewer';
  /** Reviewer attempt; null for the worker. */
  attempt: number | null;
  nonce: string | null;
  terminalHandle: string | null;
  oracleSessionId: string | null;
  phase: RunPhase;
  model: string | null;
  effort: string | null;
  configuredModel: string | null;
  configuredEffort: string | null;
  sessionId: string | null;
  workspace: { worktreePath: string | null; worktrees: string[] };
  startedAt: string;
  updatedAt: string;
  lastActivity: Activity | null;
  tokens: { used: number; contextWindow: number } | null;
  checklist: ChecklistItem[];
  report: unknown;
  reportMissing: boolean;
  violations: unknown[];
}

export const THROTTLE_MS = 2000;
export const QUEUE_RELATIVE = path.join('.config', 'intec', 'todos.yaml');

export function stateHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.INTEC_HOME && env.INTEC_HOME.trim() ? env.INTEC_HOME.trim() : os.homedir();
}

export function runsDir(home: string): string {
  return path.join(home, '.local', 'state', 'intec', 'runs');
}

export function runFile(home: string, todoId: number): string {
  return path.join(runsDir(home), `${todoId}.json`);
}

/** The reviewer's record, keyed by todo and attempt, written by intec before the launch. */
export function reviewerRunFile(home: string, todoId: number, attempt: number): string {
  return path.join(runsDir(home), `${todoId}.review-${attempt}.json`);
}

const REVIEW_FILE = /^(\d+)\.review-(\d+)\.json$/;

export function queueFile(home: string): string {
  return path.join(home, QUEUE_RELATIVE);
}

/** Newest `pi-todo-state` entry on the current branch; a missing checklist is not an error. */
export function checklistFromEntries(entries: unknown[]): ChecklistItem[] {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i] as { customType?: unknown; data?: any; details?: any } | null;
    if (!entry || entry.customType !== 'pi-todo-state') continue;
    const state = entry.data ?? entry.details;
    const tasks = Array.isArray(state?.tasks) ? state.tasks : null;
    if (!tasks) continue;
    return tasks.map((task: any) => ({
      key: String(task?.key ?? ''),
      subject: String(task?.subject ?? ''),
      status: String(task?.status ?? 'pending'),
    }));
  }
  return [];
}

/** Short one-line label for a tool call or an assistant reply. */
export function activityLabel(type: string, detail: unknown): string {
  const text = typeof detail === 'string' ? detail : '';
  const flat = text.replace(/[\r\n\u2028\u2029]+/g, ' ').trim();
  return flat.length > 120 ? `${flat.slice(0, 117)}…` : flat || type;
}

/** Flattens an assistant message body to text; image or tool parts are ignored. */
export function assistantText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part: any) => part?.type === 'text')
    .map((part: any) => String(part.text ?? ''))
    .join(' ');
}

export function modelLabel(model: unknown): string | null {
  if (!model || typeof model !== 'object') return null;
  const provider = (model as { provider?: unknown }).provider;
  const id = (model as { id?: unknown }).id;
  return typeof provider === 'string' && typeof id === 'string' && provider && id ? `${provider}/${id}` : null;
}

export function detectTodoContext(
  queuePath: string,
  cwd: string,
): { todo: TodoSnapshot; defaults: QueueDefaultsSnapshot } | null {
  const queue: QueueSnapshot | null = readQueue(queuePath);
  if (!queue) return null;
  const todo = findTodoForCwd(queue.items, cwd);
  return todo ? { todo, defaults: queue.defaults } : null;
}

export function detectTodo(queuePath: string, cwd: string): TodoSnapshot | null {
  return detectTodoContext(queuePath, cwd)?.todo ?? null;
}

export function blankRun(todo: TodoSnapshot, sessionId: string | null, now: string): RunRecord {
  return {
    version: 1,
    runner: 'pi',
    todoId: todo.id,
    role: 'worker',
    attempt: null,
    nonce: null,
    terminalHandle: null,
    oracleSessionId: null,
    phase: 'starting',
    model: todo.model,
    effort: todo.effort,
    configuredModel: todo.model,
    configuredEffort: todo.effort,
    sessionId,
    workspace: {
      worktreePath: todo.worktreePath,
      worktrees: todo.worktrees,
    },
    startedAt: now,
    updatedAt: now,
    lastActivity: null,
    tokens: null,
    checklist: [],
    report: null,
    reportMissing: false,
    violations: [],
  };
}

/** What intec writes into a reviewer record before it launches the reviewer session. */
export interface ReviewerClaim {
  todoId: number;
  attempt: number;
  configuredModel: string | null;
  configuredEffort: string | null;
  nonce: string | null;
  terminalHandle: string | null;
  workspace: { worktreePath: string | null; worktrees: string[] };
}

/** realpath when it exists, resolved otherwise, so a symlinked cwd still matches. */
export function resolvedPath(target: string): string {
  try {
    return fs.realpathSync(path.resolve(target));
  } catch {
    return path.resolve(target);
  }
}

export function insideRoot(root: string, target: string): boolean {
  const rel = path.relative(resolvedPath(root), resolvedPath(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * The reviewer claim that owns this session, or null. An exact session id wins; otherwise only a
 * claim that has not been bound yet is accepted, and only when exactly one matches the cwd.
 */
export function findReviewerClaim(home: string, cwd: string, sessionId: string | null): ReviewerClaim | null {
  const dir = runsDir(home);
  if (!fs.existsSync(dir)) return null;
  const matches: ReviewerClaim[] = [];
  const unbound: ReviewerClaim[] = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (!REVIEW_FILE.test(name)) continue;
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf-8')) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (raw.role !== undefined && raw.role !== 'reviewer') continue;
    const workspace = (raw.workspace ?? {}) as { worktreePath?: unknown; worktrees?: unknown };
    const roots = [workspace.worktreePath, ...(Array.isArray(workspace.worktrees) ? workspace.worktrees : [])]
      .filter((root): root is string => typeof root === 'string' && root !== '');
    if (!roots.some((root) => insideRoot(root, cwd))) continue;
    const attempt = typeof raw.attempt === 'number' ? raw.attempt : Number(REVIEW_FILE.exec(name)?.[2] ?? 0);
    const todoId = typeof raw.todoId === 'number' ? raw.todoId : Number(REVIEW_FILE.exec(name)?.[1] ?? 0);
    if (!Number.isInteger(todoId) || todoId <= 0 || !Number.isInteger(attempt) || attempt <= 0) continue;
    const claim: ReviewerClaim = {
      todoId,
      attempt,
      configuredModel: typeof raw.configuredModel === 'string' ? raw.configuredModel : null,
      configuredEffort: typeof raw.configuredEffort === 'string' ? raw.configuredEffort : null,
      nonce: typeof raw.nonce === 'string' ? raw.nonce : null,
      terminalHandle: typeof raw.terminalHandle === 'string' ? raw.terminalHandle : null,
      workspace: {
        worktreePath: typeof workspace.worktreePath === 'string' ? workspace.worktreePath : null,
        worktrees: Array.isArray(workspace.worktrees)
          ? workspace.worktrees.filter((root): root is string => typeof root === 'string')
          : [],
      },
    };
    if (sessionId && raw.sessionId === sessionId) matches.push(claim);
    if (!raw.sessionId) unbound.push(claim);
  }
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) return null;
  return unbound.length === 1 ? unbound[0] : null;
}

/** A reviewer record mirrors the worker shape, with the reviewer's own model and read-only role. */
export function reviewerRun(claim: ReviewerClaim, sessionId: string | null, now: string): RunRecord {
  return {
    version: 1,
    runner: 'pi',
    todoId: claim.todoId,
    role: 'reviewer',
    attempt: claim.attempt,
    nonce: claim.nonce,
    terminalHandle: claim.terminalHandle,
    oracleSessionId: null,
    phase: 'starting',
    model: null,
    effort: null,
    configuredModel: claim.configuredModel,
    configuredEffort: claim.configuredEffort,
    sessionId,
    workspace: claim.workspace,
    startedAt: now,
    updatedAt: now,
    lastActivity: null,
    tokens: null,
    checklist: [],
    report: null,
    reportMissing: false,
    violations: [],
  };
}

const TERMINAL_PHASES: RunPhase[] = ['done', 'failed', 'unreported'];

export function terminalPhase(phase: unknown): boolean {
  return typeof phase === 'string' && TERMINAL_PHASES.includes(phase as RunPhase);
}

function previousViolations(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Read-modify-write so a report and violations already in the file survive a status update. */
export function mergeRun(file: string, next: RunRecord): RunRecord {
  let previous: Partial<RunRecord> = {};
  if (fs.existsSync(file)) {
    try {
      previous = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<RunRecord>;
    } catch {
      previous = {};
    }
  }
  const merged: RunRecord = {
    ...next,
    startedAt: previous.startedAt ?? next.startedAt,
    role: previous.role === 'reviewer' || next.role === 'reviewer' ? 'reviewer' : 'worker',
    attempt: previous.attempt ?? next.attempt ?? null,
    nonce: previous.nonce ?? next.nonce ?? null,
    terminalHandle: previous.terminalHandle ?? next.terminalHandle ?? null,
    oracleSessionId: previous.oracleSessionId ?? next.oracleSessionId ?? null,
    configuredModel: previous.configuredModel ?? next.configuredModel ?? null,
    configuredEffort: previous.configuredEffort ?? next.configuredEffort ?? null,
    report: next.report ?? (previous.report ?? null),
    reportMissing: next.reportMissing || previous.reportMissing === true,
    violations: previousViolations(previous.violations).length >= next.violations.length
      ? previousViolations(previous.violations)
      : next.violations,
    // A terminal phase (report, missing report) is a final answer; a later tick must not
    // downgrade it back to "working" just because the agent process is still alive.
    phase: terminalPhase(previous.phase) ? (previous.phase as RunPhase) : next.phase,
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.writeFileSync(tmp, `${JSON.stringify(merged, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return merged;
}

export default function intecStatus(pi: PiLike): void {
  let home = stateHome();
  let match: TodoSnapshot | null = null;
  let run: RunRecord | null = null;
  let lastFlush = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  function resolve(ctx: any): boolean {
    if (run) return true;
    home = stateHome();
    const sessionId = typeof ctx?.sessionManager?.getSessionId === 'function'
      ? ctx.sessionManager.getSessionId()
      : null;
    const sid = typeof sessionId === 'string' ? sessionId : null;
    const cwd = String(ctx?.cwd ?? process.cwd());
    const found = detectTodoContext(queueFile(home), cwd);
    if (found) {
      match = {
        ...found.todo,
        model: found.todo.model ?? found.defaults.model,
        effort: found.todo.effort ?? found.defaults.effort,
      };
      run = blankRun(match, sid, new Date().toISOString());
      return true;
    }
    // The reviewer reviews a todo that is already `done`, so its claim, not the queue, names it.
    const claim = findReviewerClaim(home, cwd, sid);
    if (!claim) return false;
    match = null;
    run = reviewerRun(claim, sid, new Date().toISOString());
    return true;
  }

  /** Worker and reviewer never share a file; the record itself names which one it is. */
  function fileOf(record: RunRecord): string {
    return record.role === 'reviewer' && record.attempt !== null
      ? reviewerRunFile(home, record.todoId, record.attempt)
      : runFile(home, record.todoId);
  }

  function flush(ctx: any, force = false): void {
    if (!run) return;
    const now = Date.now();
    if (!force && now - lastFlush < THROTTLE_MS) {
      if (timer === null) {
        timer = setTimeout(() => {
          timer = null;
          flush(ctx, true);
        }, THROTTLE_MS - (now - lastFlush));
        if (typeof timer.unref === 'function') timer.unref();
      }
      return;
    }
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    lastFlush = now;
    run.model = modelLabel(ctx?.model) ?? run.model;
    const effort = typeof ctx?.thinkingLevel === 'string' ? ctx.thinkingLevel : null;
    run.effort = effort ?? run.effort;
    const usage = typeof ctx?.getContextUsage === 'function' ? ctx.getContextUsage() : null;
    if (usage && Number.isFinite(usage.tokens)) {
      run.tokens = { used: Number(usage.tokens), contextWindow: Number(usage.contextWindow) || 0 };
    }
    const entries = typeof ctx?.sessionManager?.getBranch === 'function' ? ctx.sessionManager.getBranch() : null;
    if (Array.isArray(entries)) run.checklist = checklistFromEntries(entries);
    run.updatedAt = new Date().toISOString();
    try {
      run = mergeRun(fileOf(run), run);
    } catch {
      // A read-only or vanished state dir must never break the agent turn.
    }
  }

  function setPhase(phase: RunPhase, ctx: any, activity?: Activity): void {
    if (!resolve(ctx) || !run) return;
    run.phase = phase;
    if (activity) run.lastActivity = activity;
    flush(ctx, phase !== 'working');
  }

  pi.on('session_start', (event: any, ctx: any) => {
    run = null;
    match = null;
    if (event?.reason === 'reload') return;
    setPhase('starting', ctx, { type: 'state', label: 'session started', at: new Date().toISOString() });
  });

  pi.on('before_agent_start', (_event: any, ctx: any) => {
    setPhase('working', ctx, { type: 'message', label: 'turn started', at: new Date().toISOString() });
  });

  pi.on('tool_execution_start', (event: any, ctx: any) => {
    if (!resolve(ctx)) return;
    setPhase('working', ctx, {
      type: 'tool',
      label: activityLabel(String(event?.toolName ?? 'tool'), event?.toolName),
      at: new Date().toISOString(),
    });
  });

  pi.on('message_end', (event: any, ctx: any) => {
    if (event?.message?.role !== 'assistant') return;
    const text = assistantText(event.message.content);
    if (!text.trim()) return;
    setPhase('working', ctx, { type: 'message', label: activityLabel('message', text), at: new Date().toISOString() });
  });

  pi.on('turn_end', (_event: any, ctx: any) => {
    if (!resolve(ctx)) return;
    flush(ctx);
  });

  pi.on('agent_end', (_event: any, ctx: any) => {
    if (!resolve(ctx)) return;
    flush(ctx, true);
  });

  pi.on('agent_settled', (_event: any, ctx: any) => {
    if (!run) return;
    if (run.phase === 'done' || run.phase === 'failed' || run.phase === 'unreported') {
      flush(ctx, true);
      return;
    }
    setPhase('waiting', ctx, { type: 'state', label: 'agent idle', at: new Date().toISOString() });
  });

  pi.on('session_shutdown', (_event: any, ctx: any) => {
    if (!run) return;
    flush(ctx, true);
  });

  pi.registerTool({
    name: 'intec_run_status',
    label: 'Intec Run Status',
    description: 'Show which intec todo this pi session is publishing status for, and where.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(_id: string, _params: unknown, _signal: unknown, _onUpdate: unknown, ctx: any) {
      if (!resolve(ctx)) {
        return { content: [{ type: 'text', text: 'no running intec todo matches this workspace; nothing is published' }], details: {} };
      }
      flush(ctx, true);
      const location = fileOf(run!);
      const text = `todo #${run!.todoId} (${match?.name ?? `review attempt ${run!.attempt}`}) → ${location} — phase ${run!.phase}`;
      return { content: [{ type: 'text', text }], details: { todoId: run!.todoId, file: location, phase: run!.phase } };
    },
  });
}