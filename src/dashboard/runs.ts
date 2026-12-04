import fs from 'node:fs';
import path from 'node:path';

/**
 * Live run state that the pi extension writes and the web server reads.
 * The schema is runner-neutral on purpose: `runner` is a field, not a shape.
 */

export type RunPhase = 'starting' | 'working' | 'waiting' | 'done' | 'failed' | 'unreported';

export const RUN_PHASES: RunPhase[] = ['starting', 'working', 'waiting', 'done', 'failed', 'unreported'];

export type ChecklistStatus = 'pending' | 'in_progress' | 'completed';

export interface RunChecklistItem {
  key: string;
  subject: string;
  status: ChecklistStatus;
}

export interface RunActivity {
  /** `tool`, `message` or `state`. */
  type: string;
  label: string;
  at: string;
}

export interface RunReport {
  status: 'done' | 'failed';
  summary: string;
  doneMeans: { item: string; ok: boolean }[];
  reportedAt: string;
}

export interface RunViolation {
  at: string;
  tool: string;
  path: string;
  reason: string;
}

export interface RunWorkspace {
  worktreePath: string | null;
  /** Extra repo worktrees of the same todo; the guard allows writes in these too. */
  worktrees: string[];
}

/** Worker and reviewer of one todo write different files, so neither can overwrite the other. */
export type RunRole = 'worker' | 'reviewer';

export interface RunState {
  version: 1;
  runner: string;
  todoId: number;
  role: RunRole;
  /** Reviewer attempt this record belongs to; null for the worker. */
  attempt: number | null;
  phase: RunPhase;
  model: string | null;
  effort: string | null;
  configuredModel?: string | null;
  configuredEffort?: string | null;
  /** Reviewer only: the nonce of the attempt that owns this record. */
  nonce?: string | null;
  /** Reviewer only: the terminal the reviewer session runs in. */
  terminalHandle?: string | null;
  /** Reviewer only: the Orca session id returned by the launch, when there is one. */
  oracleSessionId?: string | null;
  sessionId: string | null;
  workspace: RunWorkspace;
  startedAt: string;
  updatedAt: string;
  lastActivity: RunActivity | null;
  tokens: { used: number; contextWindow: number } | null;
  checklist: RunChecklistItem[];
  report: RunReport | null;
  /** True when the agent settled without ever calling intec_report. */
  reportMissing: boolean;
  violations: RunViolation[];
}

export const RUN_VERSION = 1;
/** A working run whose last activity is older than this is reported as possibly hung. */
export const STALE_MINUTES = 10;

/** `~/.local/state/intec/runs` by default; `--home` redirects it for tests. */
export function runsDir(home: string): string {
  return path.join(home, '.local', 'state', 'intec', 'runs');
}

export function runPath(home: string, todoId: number): string {
  return path.join(runsDir(home), `${todoId}.json`);
}

/** The reviewer's own record, keyed by todo and attempt, so it can never collide with the worker. */
export function reviewRunPath(home: string, todoId: number, attempt: number): string {
  return path.join(runsDir(home), `${todoId}.review-${attempt}.json`);
}

const WORKER_FILE = /^(\d+)\.json$/;
const REVIEW_FILE = /^(\d+)\.review-(\d+)\.json$/;

function asRecord(value: unknown, where: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${where} must be an object`);
  return value as Record<string, unknown>;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

function requiredText(value: unknown, where: string): string {
  const out = text(value);
  if (!out) throw new Error(`${where} must be a non-empty string`);
  return out;
}

function isoOrNull(value: unknown): string | null {
  const out = text(value);
  return out && !Number.isNaN(Date.parse(out)) ? out : null;
}

function checklistOf(value: unknown, where: string): RunChecklistItem[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${where} must be a list`);
  return value.map((raw, i) => {
    const o = asRecord(raw, `${where}[${i}]`);
    const status = requiredText(o.status, `${where}[${i}].status`);
    if (!['pending', 'in_progress', 'completed'].includes(status)) {
      throw new Error(`${where}[${i}].status "${status}" is unknown`);
    }
    return {
      key: requiredText(o.key, `${where}[${i}].key`),
      subject: requiredText(o.subject, `${where}[${i}].subject`),
      status: status as ChecklistStatus,
    };
  });
}

function reportOf(value: unknown, where: string): RunReport | null {
  if (value === undefined || value === null) return null;
  const o = asRecord(value, where);
  const status = requiredText(o.status, `${where}.status`);
  if (status !== 'done' && status !== 'failed') throw new Error(`${where}.status must be done or failed`);
  const list = o.doneMeans === undefined || o.doneMeans === null ? [] : o.doneMeans;
  if (!Array.isArray(list)) throw new Error(`${where}.doneMeans must be a list`);
  return {
    status,
    summary: typeof o.summary === 'string' ? o.summary : '',
    doneMeans: list.map((raw, i) => {
      const item = asRecord(raw, `${where}.doneMeans[${i}]`);
      return { item: requiredText(item.item, `${where}.doneMeans[${i}].item`), ok: item.ok === true };
    }),
    reportedAt: isoOrNull(o.reportedAt) ?? new Date(0).toISOString(),
  };
}

function violationsOf(value: unknown, where: string): RunViolation[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${where} must be a list`);
  return value.map((raw, i) => {
    const o = asRecord(raw, `${where}[${i}]`);
    return {
      at: isoOrNull(o.at) ?? new Date(0).toISOString(),
      tool: typeof o.tool === 'string' ? o.tool : '',
      path: typeof o.path === 'string' ? o.path : '',
      reason: typeof o.reason === 'string' ? o.reason : '',
    };
  });
}

/** Validates a runs file; throws with the offending field instead of handing the UI a half state. */
export function parseRun(raw: unknown, where: string): RunState {
  const o = asRecord(raw, where);
  if (o.version !== RUN_VERSION) throw new Error(`${where}: unsupported version ${String(o.version)}`);
  const todoId = o.todoId;
  if (typeof todoId !== 'number' || !Number.isInteger(todoId) || todoId <= 0) {
    throw new Error(`${where}.todoId must be a positive integer`);
  }
  const phase = requiredText(o.phase, `${where}.phase`) as RunPhase;
  if (!RUN_PHASES.includes(phase)) throw new Error(`${where}.phase "${phase}" is unknown`);
  const workspace = asRecord(o.workspace ?? {}, `${where}.workspace`);
  const worktrees = workspace.worktrees === undefined || workspace.worktrees === null ? [] : workspace.worktrees;
  if (!Array.isArray(worktrees)) throw new Error(`${where}.workspace.worktrees must be a list`);
  const tokens = o.tokens;
  return {
    version: RUN_VERSION,
    runner: typeof o.runner === 'string' && o.runner ? o.runner : 'pi',
    todoId,
    role: o.role === 'reviewer' ? 'reviewer' : 'worker',
    attempt: Number.isInteger(o.attempt) && (o.attempt as number) > 0 ? (o.attempt as number) : null,
    phase,
    model: text(o.model),
    effort: text(o.effort),
    configuredModel: text(o.configuredModel),
    configuredEffort: text(o.configuredEffort),
    nonce: text(o.nonce),
    terminalHandle: text(o.terminalHandle),
    oracleSessionId: text(o.oracleSessionId),
    sessionId: text(o.sessionId),
    workspace: {
      worktreePath: text(workspace.worktreePath),
      worktrees: worktrees.map((v, i) => requiredText(v, `${where}.workspace.worktrees[${i}]`)),
    },
    startedAt: isoOrNull(o.startedAt) ?? new Date(0).toISOString(),
    updatedAt: isoOrNull(o.updatedAt) ?? new Date(0).toISOString(),
    lastActivity: o.lastActivity ? activityOf(o.lastActivity, `${where}.lastActivity`) : null,
    tokens: tokens && typeof tokens === 'object'
      ? {
        used: Math.max(0, Math.trunc(Number((tokens as Record<string, unknown>).used) || 0)),
        contextWindow: Math.max(0, Math.trunc(Number((tokens as Record<string, unknown>).contextWindow) || 0)),
      }
      : null,
    checklist: checklistOf(o.checklist, `${where}.checklist`),
    report: reportOf(o.report, `${where}.report`),
    reportMissing: o.reportMissing === true,
    violations: violationsOf(o.violations, `${where}.violations`),
  };
}

function activityOf(raw: unknown, where: string): RunActivity {
  const o = asRecord(raw, where);
  return {
    type: typeof o.type === 'string' ? o.type : 'state',
    label: typeof o.label === 'string' ? o.label : '',
    at: isoOrNull(o.at) ?? new Date(0).toISOString(),
  };
}

/** Missing file = null; a corrupt one throws so the UI can show the broken file instead of hiding it. */
export function readRun(home: string, todoId: number): RunState | null {
  const file = runPath(home, todoId);
  if (!fs.existsSync(file)) return null;
  return parseRun(JSON.parse(fs.readFileSync(file, 'utf-8')), file);
}

/** Every parseable runs file, worker and reviewer kept apart; broken ones are reported. */
export function listRuns(home: string): {
  runs: RunState[];
  reviewRuns: RunState[];
  broken: { file: string; error: string }[];
} {
  const dir = runsDir(home);
  if (!fs.existsSync(dir)) return { runs: [], reviewRuns: [], broken: [] };
  const runs: RunState[] = [];
  const reviewRuns: RunState[] = [];
  const broken: { file: string; error: string }[] = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const worker = WORKER_FILE.exec(name);
    const reviewer = REVIEW_FILE.exec(name);
    if (!worker && !reviewer) continue;
    const file = path.join(dir, name);
    try {
      const parsed = parseRun(JSON.parse(fs.readFileSync(file, 'utf-8')), file);
      if (reviewer) {
        reviewRuns.push({ ...parsed, role: 'reviewer', attempt: Number(reviewer[2]) });
      } else {
        runs.push({ ...parsed, role: 'worker', attempt: null });
      }
    } catch (e) {
      broken.push({ file, error: e instanceof Error ? e.message : String(e) });
    }
  }
  runs.sort((a, b) => a.todoId - b.todoId);
  reviewRuns.sort((a, b) => a.todoId - b.todoId || (a.attempt ?? 0) - (b.attempt ?? 0));
  return { runs, reviewRuns, broken };
}

/** Temp file + rename, so a reader never sees a half-written run. */
export function writeRun(home: string, run: RunState): string {
  const dir = runsDir(home);
  fs.mkdirSync(dir, { recursive: true });
  const file = runPath(home, run.todoId);
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.writeFileSync(tmp, `${JSON.stringify(run, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return file;
}

/** Drops the runs file of a todo that no longer runs (approve/cancel/retry). */
export function clearRun(home: string, todoId: number): void {
  fs.rmSync(runPath(home, todoId), { force: true });
  // Reviewer records of that todo go too, so a retried todo never shows a stale reviewer badge.
  const dir = runsDir(home);
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    const match = REVIEW_FILE.exec(name);
    if (match && Number(match[1]) === todoId) fs.rmSync(path.join(dir, name), { force: true });
  }
}

/**
 * A follow-up typed into a live worker: the previous conclusion stops being the current answer.
 * Only the fields that describe the finished turn move, so the guard still recognises the session
 * (`sessionId`, `workspace`, models) and the next settle cannot read the old `done` as this turn's.
 */
export function resetWorkerRun(home: string, todoId: number, now = Date.now()): RunState | null {
  const file = runPath(home, todoId);
  if (!fs.existsSync(file)) return null;
  let run: RunState;
  try {
    run = parseRun(JSON.parse(fs.readFileSync(file, 'utf-8')), file);
  } catch {
    return null;
  }
  const next: RunState = {
    ...run,
    phase: 'working',
    report: null,
    reportMissing: false,
    // A follow-up is fresh activity: without it the old conclusion's timestamp would make the
    // run look hung before the agent wrote anything new.
    lastActivity: { type: 'state', label: 'nhận yêu cầu tiếp nối', at: new Date(now).toISOString() },
    updatedAt: new Date(now).toISOString(),
  };
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return next;
}

/** Fields the CLI writes into a fresh reviewer record before it launches anything. */
export interface ReviewerClaim {
  todoId: number;
  attempt: number;
  configuredModel: string | null;
  configuredEffort: string | null;
  worktreePath: string | null;
  worktrees: string[];
  nonce: string;
  startedAt?: string;
}

/**
 * The reviewer record exists before the launch: the reviewer session finds its role, model and
 * workspace without parsing the project registry, and the dashboard can label the run.
 */
export function writeReviewerRun(home: string, claim: ReviewerClaim): string {
  const now = claim.startedAt ?? new Date().toISOString();
  const run: RunState = {
    version: RUN_VERSION,
    runner: 'pi',
    todoId: claim.todoId,
    role: 'reviewer',
    attempt: claim.attempt,
    phase: 'starting',
    model: null,
    effort: null,
    configuredModel: claim.configuredModel,
    configuredEffort: claim.configuredEffort,
    nonce: claim.nonce,
    terminalHandle: null,
    oracleSessionId: null,
    sessionId: null,
    workspace: { worktreePath: claim.worktreePath, worktrees: claim.worktrees },
    startedAt: now,
    updatedAt: now,
    lastActivity: null,
    tokens: null,
    checklist: [],
    report: null,
    reportMissing: false,
    violations: [],
  };
  const file = reviewRunPath(home, claim.todoId, claim.attempt);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.writeFileSync(tmp, `${JSON.stringify(run, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return file;
}

/** Updates the reviewer record in place; a missing record is not an error for the caller. */
export function patchReviewerRun(
  home: string,
  todoId: number,
  attempt: number,
  patch: Partial<Pick<RunState, 'terminalHandle' | 'oracleSessionId' | 'sessionId'>>,
): RunState | null {
  const file = reviewRunPath(home, todoId, attempt);
  if (!fs.existsSync(file)) return null;
  try {
    const run = parseRun(JSON.parse(fs.readFileSync(file, 'utf-8')), file);
    const next: RunState = { ...run, role: 'reviewer', attempt, ...patch, updatedAt: new Date().toISOString() };
    const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
    fs.renameSync(tmp, file);
    return next;
  } catch {
    return null;
  }
}

export function minutesSince(iso: string, now = Date.now()): number {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return Number.POSITIVE_INFINITY;
  return (now - at) / 60000;
}

/** A run that claims to work but went quiet is shown as possibly hung, never as healthy. */
export function isStale(run: RunState, now = Date.now()): boolean {
  if (run.phase !== 'working' && run.phase !== 'starting') return false;
  const last = run.lastActivity?.at ?? run.updatedAt;
  return minutesSince(last, now) > STALE_MINUTES;
}