import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import YAML from 'yaml';
import { expandHome } from './paths.js';
import { acquireFileLock } from './flock.js';
import { clearRun, patchReviewerRun, resetWorkerRun, writeReviewerRun } from './dashboard/runs.js';
import {
  piSessionDir, piSessionFiles, piTurnAfter, findPiSessionByFirstPrompt, readPiSessionMail, upstreamFailure,
  type PiSessionMessage,
} from './pi-session.js';
import { resumeCommand } from './agent-resume.js';
import {
  defaultProcDeps, pidsForTerminal, rssMbOfPids, stopProcessTree, type ProcDeps,
} from './proc-tree.js';
import {
  memoryEstimator, type AgentMemoryKey, type MemoryEstimate,
} from './memory.js';
import {
  execOrca, findOnPath, listOrcaRepos, loadRegistry, orcaCommand, registryPath, resolveProjects,
  stopPolicyOf,
  type OrcaRepo, type OrcaRun, type ProjectEntry, type ProjectRegistry,
} from './projects.js';
import {
  VERIFY_COST_DEFAULTS, capacityOf, pickVerifySlot,
  runVerifyPlan, spawnCommandRunner, execDocker, defaultStatfs, diskGate, verifyEnv, verifyOutDir,
  writeVerifyLog,
  type Capacity, type CommandRunner, type DiskGate, type DockerRun, type StatfsFn, type VerifyConfig,
  type VerifyCost, type VerifyPlanResult,
} from './verify.js';

/**
 * Per-machine queue of briefs that are already agreed and waiting for an agent slot.
 * Like the project registry it holds personal paths, so it never lives in the kit repo.
 */

export type TodoState =
  | 'ready' | 'dispatching' | 'running' | 'done' | 'approved'
  | 'failed' | 'blocked' | 'cancelled'
  /** The agent finished but the project's verify step has not passed yet. */
  | 'work-done'
  /** Waiting for the CPU, disk or port slot a verify run needs. */
  | 'verify-queued';

export const TODO_STATES: TodoState[] = [
  'ready', 'dispatching', 'running', 'done', 'approved', 'failed', 'blocked', 'cancelled',
  'work-done', 'verify-queued',
];

/** The conclusion of one `verify:` run; `running` only marks a run in flight. */
export type VerifyRunState = 'queued' | 'running' | 'passed' | 'failed' | 'blocked';

export const VERIFY_RUN_STATES: readonly VerifyRunState[] = ['queued', 'running', 'passed', 'failed', 'blocked'];

/** What the project's five commands concluded, kept on the todo so `list`/`show` can name it. */
export interface TodoVerifyResult {
  state: VerifyRunState;
  /** Why it did not pass; the raw output lives in `log`. */
  reason?: string;
  /** Path of the run log under `verifyOut`. */
  log?: string;
  slot?: number;
  at?: string;
  /** Set while the commands run, so admission counts this item's cpu cost. */
  startedAt?: string;
}

/** One request handed to a finished worker, kept so the queue explains why it runs again. */
export interface TodoFollowUp {
  at: string;
  text: string;
  via: 'terminal' | 'launch' | 'resume';
}

/**
 * The worker session a todo was launched in, recorded once so a stopped agent can be resumed.
 * pi identifies a session by its transcript file; codex and claude by an id, when they report one.
 */
export interface TodoAgentSession {
  agent: string;
  sessionFile?: string;
  sessionId?: string;
  worktree: string;
  recordedAt: string;
}

/** Where one review conversation stands; `idle` only appears on a queue that names it explicitly. */
export type ReviewState = 'idle' | 'queued' | 'running' | 'agreed' | 'blocked';

/** `queued` is claimed by a pass before the detached child starts; `agreed`/`blocked` are terminal. */
export const REVIEW_STATES: readonly ReviewState[] = ['idle', 'queued', 'running', 'agreed', 'blocked'];

/** Only these five kinds travel over the review mail, so the tree and the web drawer can name them. */
export type TodoMailKind = 'findings' | 'question' | 'answer' | 'fix' | 'verdict';

export const TODO_MAIL_KINDS: readonly TodoMailKind[] = ['findings', 'question', 'answer', 'fix', 'verdict'];

/** One message between the two sessions of a todo review. */
export interface TodoMail {
  at: string;
  from: 'main' | 'reviewer';
  kind: TodoMailKind;
  /** At most REVIEW_TEXT_MAX characters; the reviewer's job is to be short. */
  text: string;
  /** How many findings the reviewer calls blocking; absent outside `findings`. */
  blocking?: number;
}

/** The review sub-process of one todo: its standing and the whole exchange. */
export interface TodoReview {
  state: ReviewState;
  /** Round reached by the review that is running (or last ran). */
  round: number;
  /** Monotonic attempt number; `intec todo review` opens the next one. 0 only on old records. */
  attempt: number;
  messages: TodoMail[];
  /** Why the review stopped at `blocked`; one short line. */
  error?: string;
  /**
   * Set by `todo send` on a blocked review: the follow-up answers its findings, so the queue may
   * open the next attempt once the worker is done. Cleared when that attempt is claimed.
   */
  reopen?: boolean;
  /** Handles of the two sessions, so a later round types into the right terminal. */
  mainTerminal?: string;
  reviewerTerminal?: string;
  /**
   * Every reviewer terminal this todo has opened, oldest first. A reviewer opens a terminal of the
   * same agent in the same worktree, so all of them must be excluded from the worker's candidates.
   * Older records only carry `reviewerTerminal`; that reads as a list of one.
   */
  reviewerTerminals?: string[];
  /** Pid of the detached `intec todo review` child that owns this attempt. */
  pid?: number;
  /** When this attempt was claimed (or started by hand). */
  startedAt?: string;
  /**
   * Last time a pass saw the reviewer working (its terminal alive and its transcript still moving).
   * A `running` record with no pid is kept alive by this mark instead of being blocked on sight.
   */
  lastSeenAt?: string;
  /** stdout/stderr of the detached child, so a crash explains itself. */
  logPath?: string;
}

/** Where a party's reply can be read: pi's own session file, the Orca transcript, or the terminal. */
export type ReviewVia = 'jsonl' | 'transcript' | 'terminal';

export const REVIEW_VIAS: readonly ReviewVia[] = ['jsonl', 'transcript', 'terminal'];

/**
 * The channel that delivered the last accepted review reply, kept on the todo rather than inside
 * `review` so the stored review shape the dashboard reads does not change.
 */
export interface ReviewChannel {
  via: ReviewVia;
  /** Session file, transcript session id or terminal handle the reply came from. */
  source: string | null;
}

/**
 * Review settings, on the queue defaults or on one todo. Every field is optional so a
 * per-todo flag only overrides the one value it names.
 */
export interface ReviewConfig {
  enabled?: boolean;
  rounds?: number;
  agent?: string;
  model?: string | null;
  effort?: string | null;
  /** Ceiling of one review turn in seconds; 60..7200, default 1800. */
  turnTimeoutSeconds?: number;
  /** How many reviews may run at once; 1..10, default 2. */
  maxParallel?: number;
}

export interface TodoItem {
  id: number;
  /** Project aliases from the per-machine registry; the first one is the main repo. */
  projects: string[];
  agent: string;
  model: string | null;
  effort: string | null;
  /** Worktree name, and the dock label the agent shows. */
  name: string;
  brief: string;
  /** Ids that must be approved before this item may start. */
  after: number[];
  state: TodoState;
  createdAt: string;
  worktreePath: string | null;
  /** Extra repo worktrees created for this todo; the guard may write in these too. */
  worktrees?: string[];
  orcaSessionId: string | null;
  operationId: string | null;
  branch: string | null;
  error: string | null;
  /** The agent stopped for a person (Orca state blocked/waiting); set by each reconcile pass. */
  needsInput?: boolean;
  /** The agent's last message while it waits, so the question can be read without Orca. */
  question?: string | null;
  /** Work handed to the same worktree after the first run, oldest first. */
  followUps?: TodoFollowUp[];
  /**
   * A follow-up that was typed while no slot was free: it waits here instead of being refused, and
   * the next `todo run` that finds a slot sends it exactly once. One request per todo.
   */
  pendingSend?: TodoFollowUp & { reason: string };
  /** openmausbot chat thread to report done/failed/questions to; absent means report nowhere. */
  notifyThread?: string;
  /** Event keys already reported to `notifyThread`, so a pass never sends the same news twice. */
  notified?: string[];
  /** The reviewer's Orca session; one per todo, launched once for the whole conversation. */
  reviewOrcaSessionId?: string | null;
  /** Per-todo review flags; absent falls back to `queue.defaults.review`. */
  reviewConfig?: ReviewConfig;
  /** The review sub-process, absent until a review has run. */
  review?: TodoReview;
  /** The worker session, recorded once so a stopped agent can be resumed on `todo send`. */
  session?: TodoAgentSession;
  /** When the stop conditions first held, so the idle grace is measured from one place. */
  stopEligibleAt?: string;
  /** When the worker was stopped to free its RAM; cleared when it runs again. */
  stoppedAt?: string;
  /** Channel that delivered the last review reply, so `todo show` names it instead of guessing. */
  reviewChannel?: ReviewChannel;
  /** Outcome of the project's `verify:` step; absent means the project declares none. */
  verify?: TodoVerifyResult;
  /** Slot of the port band the run used, so a later pass names the same stack. */
  verifySlot?: number;
  /** Directory holding run.log and whatever evidence the project writes. */
  verifyOut?: string;
  /** Last send error, so a broken notify path is visible from `todo list` instead of the service log. */
  notifyError?: string;
  /** Failed sends since the last success; absent when the last send worked. */
  notifyAttempts?: number;
  /** When the last send was attempted, success or not. */
  lastNotifyAt?: string;
  /**
   * Set once the send failed `defaults.notify.maxAttempts` times: the event stays unsent and a
   * later pass stops calling the chat CLI for it, because retrying forever only floods the log.
   */
  notifyGaveUp?: string;
  /** `<thread>|<event key>` that gave up; a new attempt or a new thread re-arms the send. */
  notifyGaveUpKey?: string;
}

/** How many failed sends one event may cost before the queue stops retrying it. */
export interface NotifyConfig {
  maxAttempts?: number;
}

/** What `intec todo add` uses when a flag is absent; edited from `intec web` Settings. */
export interface TodoDefaults {
  agent: string;
  model: string | null;
  effort: string | null;
  /** Chat thread a new todo reports to when `--notify-thread` is not passed. */
  notifyThread?: string | null;
  /**
   * One-line instruction appended to every chat notification; absent, null or blank keeps the
   * built-in `DEFAULT_NOTIFY_PROMPT`, so clearing the value resets to it. Stored normalized to
   * one line, and only written when the user actually set it.
   */
  notifyPrompt?: string | null;
  /** Absent keeps the review off, so a queue written before it exists behaves as before. */
  review?: ReviewConfig;
  /** Absent keeps the default retry cap, so an older queue keeps its old behaviour. */
  notify?: NotifyConfig;
}

/**
 * When `intec web` dispatches. Both fields are optional, so a queue written before the
 * timer existed keeps the old 90s/24-7 behaviour.
 */
export interface TodoTimer {
  /** Seconds between dispatch passes; absent means TIMER_INTERVAL_DEFAULT. */
  intervalSeconds?: number;
  /** `HH:MM-HH:MM` in the machine's local time; absent means 24/7. */
  window?: string;
}

/** A settings patch can clear one field with `null`, or the whole block with `timer: null`. */
export interface TimerPatch {
  intervalSeconds?: number | null;
  window?: string | null;
}

export interface TodoQueue {
  version: 1;
  maxParallel: number;
  defaults?: TodoDefaults;
  timer?: TodoTimer;
  items: TodoItem[];
}

export const DEFAULT_MAX_PARALLEL = 2;
export const DEFAULT_AGENT = 'pi';
/** Only pi runs todo work; the web UI shows this as a read-only runner badge. */
export const ALLOWED_RUNNERS: readonly string[] = ['pi'];
export const DEFAULT_DEFAULTS: TodoDefaults = { agent: DEFAULT_AGENT, model: null, effort: null };
/** Failed sends allowed per event before the item stops retrying; 1..10. */
export const NOTIFY_DEFAULT_MAX_ATTEMPTS = 3;
/** Built-in notification footer: the responsible master bot acts on done/review-agreed, others ignore. */
export const DEFAULT_NOTIFY_PROMPT = '→ Nếu event là done/review-agreed và bạn là master phụ trách: kiểm handoff, push, tạo PR base dev gửi PO duyệt; KHÔNG approve/merge. Nếu failed/ask/review-blocked: dừng, không push, báo PO ngắn gọn. Bot khác: bỏ qua.';
/** Rendered footer ceiling in characters; longer prompts are cut with an ellipsis, never mid-placeholder. */
export const NOTIFY_PROMPT_MAX_CHARS = 1500;
export const NOTIFY_MIN_ATTEMPTS = 1;
export const NOTIFY_MAX_ATTEMPTS = 10;
/** How long a notify record waits for a busy queue lock before it gives up loudly. */
export const NOTIFY_LOCK_RETRY_MS = 2000;
export const NOTIFY_LOCK_RETRY_INTERVAL_MS = 50;
/** Rounds a review runs by default, and the hard limits `--review-rounds` accepts. */
/** Dispatch rhythm: the default, and the range `--interval` / the Settings field accept. */
export const TIMER_INTERVAL_DEFAULT = 90;
export const TIMER_INTERVAL_MIN = 30;
export const TIMER_INTERVAL_MAX = 900;

/** Rounds a review runs by default, and the hard limits `--review-rounds` accepts. */
export const REVIEW_DEFAULT_ROUNDS = 4;
export const REVIEW_MIN_ROUNDS = 1;
export const REVIEW_MAX_ROUNDS = 10;
/** Longest mail text kept; anything longer is cut when it is read. */
export const REVIEW_TEXT_MAX = 1000;
/** How often a waiting review re-reads an agent, and how long one reply may take. */
export const REVIEW_POLL_MS = 10_000;
/** Historical ceiling of one turn, kept so a caller that imports it still compiles. */
export const REVIEW_TURN_TIMEOUT_MS = 600_000;
/** Effective default per-turn ceiling, in seconds, when neither the todo nor the queue names one. */
export const REVIEW_DEFAULT_TURN_TIMEOUT_S = 1800;
export const REVIEW_MIN_TURN_TIMEOUT_S = 60;
export const REVIEW_MAX_TURN_TIMEOUT_S = 7200;
/**
 * The per-turn wait is an idle timeout: real activity extends it, and this ceiling stops a session
 * that keeps working forever. A caller that deliberately set a shorter timeout keeps its own value.
 */
export const REVIEW_HARD_CAP_MS = 7_200_000;
export const REVIEW_MIN_HARD_CAP_MS = 600_000;
/** Consecutive read hiccups (a rotating file, a busy CLI) a turn tolerates before it blocks. */
export const REVIEW_READ_RETRIES = 3;
/** An upstream provider failure (502/429/socket reset) is worth this many waits in one round. */
export const REVIEW_UPSTREAM_RETRIES = 3;
/** No provider delay makes a review wait longer than this, whatever `retry_after` says. */
export const REVIEW_UPSTREAM_RETRY_CAP_MS = 120_000;
/** First backoff when the provider names no `retry_after`; it doubles per retry. */
const REVIEW_UPSTREAM_RETRY_BASE_MS = 1_000;
/** Reminders sent when a pi turn ends without the mail block; then the review blocks at once. */
export const REVIEW_PROTOCOL_REMINDERS = 2;
/** Characters of an earlier attempt's mail quoted into a resumed review prompt. */
export const REVIEW_HISTORY_BUDGET = 6_000;
export const REVIEW_TERMINAL_ROWS = 400;
export const REVIEW_TRANSCRIPT_LIMIT = 40;
export const REVIEW_ERROR_MAX = 300;
/** How many reviews run at once when neither the queue nor a caller names a cap. */
export const REVIEW_DEFAULT_MAX_PARALLEL = 2;
export const REVIEW_MIN_MAX_PARALLEL = 1;
export const REVIEW_MAX_MAX_PARALLEL = 10;
/** A queued claim with no live child for this long is a lost review, not a waiting one. */
export const REVIEW_QUEUED_TIMEOUT_MS = 120_000;
/** How many trailing log lines a blocked review quotes as its reason. */
export const REVIEW_LOG_TAIL_LINES = 5;
/** Prompt outcomes that prove the brief reached the agent. */
export const DELIVERED_OUTCOMES = ['handed-to-terminal', 'journaled'];
/** A launched follow-up agent needs time to appear in `orca agent list` before it reads as done. */
export const SEND_GRACE_MS = 60_000;
export const MISSING_MODEL_ERROR =
  'Chưa cấu hình model: hãy đặt model mặc định tại intec web (Cài đặt) hoặc khai runner.model/review.model cho dự án trong ~/.config/intec/projects.yaml';

export function normalizeOptional(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/** Agent/model/effort a run will actually use; resolved from config every time it is needed. */
export interface EffectiveModel {
  agent: string;
  model: string | null;
  effort: string | null;
}

/** The project that hosts the worker; the first alias is always the main repo. */
export function projectOf(
  registry: ProjectRegistry | null | undefined,
  item: Pick<TodoItem, 'projects'>,
): ProjectEntry | null {
  if (!registry) return null;
  return registry.sessions.find((entry) => entry.name === item.projects[0]) ?? null;
}

/**
 * Worker resolution, read at run time: `project.runner` → `todos.yaml defaults` → pi.
 * The item's own `model`/`effort` are only a trace of the last run and never lock a new one.
 */
export function resolveRunner(
  registry: ProjectRegistry | null | undefined,
  item: Pick<TodoItem, 'projects'>,
  queue: Pick<TodoQueue, 'defaults'>,
): EffectiveModel {
  const runner = projectOf(registry, item)?.runner ?? {};
  const defaults = queue.defaults ?? DEFAULT_DEFAULTS;
  return {
    agent: normalizeOptional(runner.agent) ?? normalizeOptional(defaults.agent) ?? DEFAULT_AGENT,
    model: normalizeOptional(runner.model) ?? normalizeOptional(defaults.model),
    effort: normalizeOptional(runner.effort) ?? normalizeOptional(defaults.effort),
  };
}

/**
 * Reviewer resolution: `project.review` → `defaults.review` → the worker's own resolved values.
 * A project that pins only `runner.model` therefore still reviews with that model.
 */
export function resolveReviewer(
  registry: ProjectRegistry | null | undefined,
  item: Pick<TodoItem, 'projects'>,
  queue: Pick<TodoQueue, 'defaults'>,
): EffectiveModel {
  const review = projectOf(registry, item)?.review ?? {};
  const shared = queue.defaults?.review ?? {};
  const worker = resolveRunner(registry, item, queue);
  return {
    agent: normalizeOptional(review.agent) ?? normalizeOptional(shared.agent) ?? worker.agent,
    model: normalizeOptional(review.model) ?? normalizeOptional(shared.model) ?? worker.model,
    effort: normalizeOptional(review.effort) ?? normalizeOptional(shared.effort) ?? worker.effort,
  };
}

/**
 * The one error shape for a run with no model: it names the project and every key that could
 * have supplied one, so a person knows exactly which line of `projects.yaml` is missing.
 */
export function missingModelError(projectName: string | undefined, keys: readonly string[]): string {
  const where = projectName ? `dự án "${projectName}"` : 'todo';
  return `${MISSING_MODEL_ERROR} (${where} thiếu ${keys.join(' hoặc ')})`;
}

const LEGACY_MODEL_WARNED = new Set<string>();

/** Which legacy fields one warning line may name: the worker side, the review side, or both. */
export type LegacyWarnScope = 'all' | 'runner' | 'review';

/**
 * `model`/`effort` used to be copied onto the todo and onto `reviewConfig`; both are ignored now.
 * One line per todo, role and scope, because a queue full of old items must not flood every pass.
 * A scope keeps a worker's legacy fields out of the review log, and vice versa.
 */
export function warnLegacyModelFields(
  home: string,
  item: TodoItem,
  log: (line: string) => void,
  scope: LegacyWarnScope = 'all',
): void {
  const fields: string[] = [];
  if (scope !== 'review') {
    if (normalizeOptional(item.model)) fields.push('model');
    if (normalizeOptional(item.effort)) fields.push('effort');
  }
  if (scope !== 'runner') {
    if (normalizeOptional(item.reviewConfig?.model)) fields.push('reviewConfig.model');
    if (normalizeOptional(item.reviewConfig?.effort)) fields.push('reviewConfig.effort');
    if (normalizeOptional(item.reviewConfig?.agent)) fields.push('reviewConfig.agent');
  }
  if (fields.length === 0) return;
  const key = `${home}\u0000${item.id}\u0000${scope}`;
  if (LEGACY_MODEL_WARNED.has(key)) return;
  LEGACY_MODEL_WARNED.add(key);
  log(`todo #${item.id}: bỏ qua ${fields.join(', ')} (legacy) — model/effort đọc từ projects.yaml (runner:/review:) và defaults lúc chạy`);
}

/** The effective review settings of one todo after project → defaults → runner → hardcoded fallbacks. */
export interface ResolvedReview {
  enabled: boolean;
  rounds: number;
  agent: string;
  model: string | null;
  effort: string | null;
}

/**
 * Review enablement and rounds stay on the queue (`--review` / `defaults.review`); the model side
 * reads `projects.yaml` first, then the queue defaults, then whatever the worker resolved.
 *
 * `defaults.review.enabled: false` is a master switch: turning review off for the queue turns it off
 * for every todo, including one that still carries `reviewConfig.enabled: true` from before, because
 * a person who switched it off expects nothing to be reviewed afterwards. A per-item `false` still
 * wins over a queue `true`, so one todo can stay unreviewed while the queue reviews the rest.
 */
export function resolveReview(
  item: TodoItem,
  queue: Pick<TodoQueue, 'defaults'>,
  registry?: ProjectRegistry | null,
): ResolvedReview {
  const own = item.reviewConfig ?? {};
  const shared = queue.defaults?.review ?? {};
  const effective = resolveReviewer(registry, item, queue);
  return {
    enabled: shared.enabled === false ? false : own.enabled ?? shared.enabled ?? false,
    rounds: own.rounds ?? shared.rounds ?? REVIEW_DEFAULT_ROUNDS,
    agent: effective.agent,
    model: effective.model,
    effort: effective.effort,
  };
}

/** The per-turn ceiling in seconds: the todo's flag, then the queue default, then 1800. */
export function resolveTurnTimeoutSeconds(item: TodoItem, queue?: Pick<TodoQueue, 'defaults'>): number {
  return item.reviewConfig?.turnTimeoutSeconds
    ?? queue?.defaults?.review?.turnTimeoutSeconds
    ?? REVIEW_DEFAULT_TURN_TIMEOUT_S;
}

/** The millisecond ceiling of one turn; a caller's explicit override wins over the configured value. */
export function resolveReviewTimeoutMs(
  item: TodoItem,
  queue?: Pick<TodoQueue, 'defaults'>,
  overrideMs?: number,
): number {
  if (overrideMs !== undefined && Number.isFinite(overrideMs) && overrideMs > 0) return Math.trunc(overrideMs);
  return resolveTurnTimeoutSeconds(item, queue) * 1000;
}

/**
 * The furthest a turn may be extended by activity. A timeout below the small-timeout threshold is
 * kept as its own ceiling: a caller who asked for 60s never gets an hour of renewals.
 */
export function reviewHardCapMs(timeoutMs: number, capMs = REVIEW_HARD_CAP_MS): number {
  return timeoutMs < REVIEW_MIN_HARD_CAP_MS ? timeoutMs : Math.max(timeoutMs, capMs);
}

export function todosPath(home: string): string {
  return path.join(home, '.config', 'intec', 'todos.yaml');
}

export function todosLockPath(home: string): string {
  return path.join(home, '.config', 'intec', 'todos.lock');
}

// ---------------------------------------------------------------------------
// file handling

function asRecord(value: unknown, where: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${where} must be a mapping`);
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, where: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${where} must be a non-empty string`);
  return value;
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' ? normalizeOptional(value) : null;
}

function idList(value: unknown, where: string): number[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${where} must be a list of todo ids`);
  return value.map((v, i) => {
    if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) {
      throw new Error(`${where}[${i}] must be a positive todo id`);
    }
    return v;
  });
}

function stringList(value: unknown, where: string): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${where} must be a non-empty list`);
  return value.map((v, i) => requiredString(v, `${where}[${i}]`));
}

function optionalStringList(value: unknown, where: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${where} must be a list of paths`);
  return value.map((v, i) => requiredString(v, `${where}[${i}]`));
}

function optionalCount(value: unknown, where: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`${where} must be a non-negative integer`);
  }
  return value;
}

function parseNotified(value: unknown, where: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${where} must be a list of event keys`);
  return value.map((v, i) => requiredString(v, `${where}[${i}]`));
}

/** One waiting follow-up: the text, when it was typed and why it could not go out yet. */
function parsePendingSend(value: unknown, where: string): TodoFollowUp & { reason: string } {
  const o = asRecord(value, where);
  return {
    at: requiredString(o.at, `${where}.at`),
    text: requiredString(o.text, `${where}.text`),
    via: 'launch',
    reason: optionalString(o.reason) ?? '',
  };
}

function parseFollowUps(value: unknown, where: string): TodoFollowUp[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${where} must be a list of follow-ups`);
  return value.map((entry, i) => {
    const o = asRecord(entry, `${where}[${i}]`);
    const via = requiredString(o.via, `${where}[${i}].via`);
    if (via !== 'terminal' && via !== 'launch' && via !== 'resume') {
      throw new Error(`${where}[${i}].via "${via}" is unknown (expected: terminal, launch, resume)`);
    }
    return {
      at: requiredString(o.at, `${where}[${i}].at`),
      text: requiredString(o.text, `${where}[${i}].text`),
      via,
    };
  });
}

function parseReviewRounds(value: unknown, where: string, min = REVIEW_MIN_ROUNDS): number {
  if (typeof value !== 'number' || !Number.isInteger(value)
    || value < min || value > REVIEW_MAX_ROUNDS) {
    throw new Error(`${where} must be an integer between ${min} and ${REVIEW_MAX_ROUNDS}`);
  }
  return value;
}

/** A turn ceiling outside 60..7200 is a typo, so it is rejected instead of quietly replaced. */
function parseTurnTimeoutSeconds(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)
    || value < REVIEW_MIN_TURN_TIMEOUT_S || value > REVIEW_MAX_TURN_TIMEOUT_S) {
    throw new Error(`${where} must be an integer number of seconds between ${REVIEW_MIN_TURN_TIMEOUT_S} and ${REVIEW_MAX_TURN_TIMEOUT_S}`);
  }
  return value;
}

/** Only the fields the YAML actually carries, so an untouched queue gains no empty block. */
function parseReviewConfig(raw: unknown, where: string): ReviewConfig {
  const o = asRecord(raw, where);
  const out: ReviewConfig = {};
  if (o.enabled !== undefined) {
    if (typeof o.enabled !== 'boolean') throw new Error(`${where}.enabled must be true or false`);
    out.enabled = o.enabled;
  }
  if (o.rounds !== undefined) out.rounds = parseReviewRounds(o.rounds, `${where}.rounds`);
  if (o.agent !== undefined) out.agent = requiredString(o.agent, `${where}.agent`);
  if (o.model !== undefined) out.model = optionalString(o.model);
  if (o.effort !== undefined) out.effort = optionalString(o.effort);
  if (o.turnTimeoutSeconds !== undefined) {
    out.turnTimeoutSeconds = parseTurnTimeoutSeconds(o.turnTimeoutSeconds, `${where}.turnTimeoutSeconds`);
  }
  if (o.maxParallel !== undefined) {
    out.maxParallel = parseMaxParallelReviews(o.maxParallel, `${where}.maxParallel`);
  }
  return out;
}

/** A review concurrency outside 1..10 is a typo, so it is rejected instead of clamped. */
function parseMaxParallelReviews(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)
    || value < REVIEW_MIN_MAX_PARALLEL || value > REVIEW_MAX_MAX_PARALLEL) {
    throw new Error(`${where} must be an integer between ${REVIEW_MIN_MAX_PARALLEL} and ${REVIEW_MAX_MAX_PARALLEL}`);
  }
  return value;
}

function parseMail(raw: unknown, where: string): TodoMail {
  const o = asRecord(raw, where);
  const from = requiredString(o.from, `${where}.from`);
  if (from !== 'main' && from !== 'reviewer') {
    throw new Error(`${where}.from "${from}" is unknown (expected: main, reviewer)`);
  }
  const kind = requiredString(o.kind, `${where}.kind`) as TodoMailKind;
  if (!TODO_MAIL_KINDS.includes(kind)) {
    throw new Error(`${where}.kind "${kind}" is unknown (expected: ${TODO_MAIL_KINDS.join(', ')})`);
  }
  const blocking = o.blocking === undefined || o.blocking === null ? undefined : o.blocking;
  if (blocking !== undefined && (typeof blocking !== 'number' || !Number.isInteger(blocking) || blocking < 0)) {
    throw new Error(`${where}.blocking must be a non-negative integer`);
  }
  return {
    at: requiredString(o.at, `${where}.at`),
    from,
    kind,
    text: requiredString(o.text, `${where}.text`).slice(0, REVIEW_TEXT_MAX),
    ...(blocking === undefined ? {} : { blocking }),
  };
}

function parseReview(raw: unknown, where: string): TodoReview {
  const o = asRecord(raw, where);
  const state = requiredString(o.state, `${where}.state`) as ReviewState;
  if (!REVIEW_STATES.includes(state)) {
    throw new Error(`${where}.state "${state}" is unknown (expected: ${REVIEW_STATES.join(', ')})`);
  }
  // 0 means no round has run yet, so a review that never started still loads.
  const round = o.round === undefined ? 0 : parseReviewRounds(o.round, `${where}.round`, 0);
  // 0 means the record was written before attempts existed; it is still readable.
  const attempt = o.attempt === undefined ? 0 : optionalCount(o.attempt, `${where}.attempt`);
  if (o.messages !== undefined && !Array.isArray(o.messages)) {
    throw new Error(`${where}.messages must be a list of mail`);
  }
  const messages = (o.messages ?? []).map((entry: unknown, i: number) => parseMail(entry, `${where}.messages[${i}]`));
  const error = optionalString(o.error);
  const reopen = o.reopen === true;
  const mainTerminal = optionalString(o.mainTerminal);
  const reviewerTerminal = optionalString(o.reviewerTerminal);
  // The single handle is the older form of the same fact, so both read as one list.
  const reviewerTerminals = [...new Set([
    ...optionalStringList(o.reviewerTerminals, `${where}.reviewerTerminals`),
    ...(reviewerTerminal ? [reviewerTerminal] : []),
  ])];
  const pid = o.pid === undefined ? undefined : optionalCount(o.pid, `${where}.pid`);
  const startedAt = optionalString(o.startedAt);
  const lastSeenAt = optionalString(o.lastSeenAt);
  const logPath = optionalString(o.logPath);
  return {
    state,
    round,
    attempt: attempt ?? 0,
    messages,
    ...(error ? { error } : {}),
    ...(reopen ? { reopen: true } : {}),
    ...(mainTerminal ? { mainTerminal } : {}),
    ...(reviewerTerminal ? { reviewerTerminal } : {}),
    ...(reviewerTerminals.length ? { reviewerTerminals } : {}),
    ...(pid === undefined ? {} : { pid }),
    ...(startedAt ? { startedAt } : {}),
    ...(lastSeenAt ? { lastSeenAt } : {}),
    ...(logPath ? { logPath } : {}),
  };
}

/** Collapse a prompt to one line; blank means "use the built-in default". */
function normalizeNotifyPrompt(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** The prompt text to render: the user's one-liner, or the built-in default when none is set. */
function notifyPromptTemplate(value: unknown): string {
  if (value === undefined || value === null) return DEFAULT_NOTIFY_PROMPT;
  if (typeof value !== 'string') throw new Error('defaults.notifyPrompt must be a string');
  return normalizeNotifyPrompt(value) || DEFAULT_NOTIFY_PROMPT;
}

function parseDefaults(raw: unknown, where: string): TodoDefaults {
  if (raw === undefined || raw === null) return { ...DEFAULT_DEFAULTS };
  const o = asRecord(raw, where);
  const agent = o.agent === undefined ? DEFAULT_AGENT : requiredString(o.agent, `${where}.agent`);
  if (!ALLOWED_RUNNERS.includes(agent)) {
    throw new Error(`${where}.agent "${agent}" is not supported (expected: ${ALLOWED_RUNNERS.join(', ')})`);
  }
  const notifyThread = normalizeOptional(optionalString(o.notifyThread));
  let notifyPrompt: string | undefined;
  if (o.notifyPrompt !== undefined && o.notifyPrompt !== null) {
    if (typeof o.notifyPrompt !== 'string') throw new Error(`${where}.notifyPrompt must be a string`);
    notifyPrompt = normalizeNotifyPrompt(o.notifyPrompt) || undefined;
  }
  return {
    agent,
    model: optionalString(o.model),
    effort: optionalString(o.effort),
    ...(notifyThread ? { notifyThread } : {}),
    ...(notifyPrompt ? { notifyPrompt } : {}),
    ...(o.review === undefined || o.review === null ? {} : { review: parseReviewConfig(o.review, `${where}.review`) }),
    ...(o.notify === undefined || o.notify === null ? {} : { notify: parseNotifyConfig(o.notify, `${where}.notify`) }),
  };
}

/** Absent keeps the default cap; a value outside 1..10 is a config mistake, not a silent clamp. */
function parseNotifyConfig(raw: unknown, where: string): NotifyConfig {
  const o = asRecord(raw, where);
  if (o.maxAttempts === undefined || o.maxAttempts === null) return {};
  const maxAttempts = o.maxAttempts;
  if (typeof maxAttempts !== 'number' || !Number.isInteger(maxAttempts)
    || maxAttempts < NOTIFY_MIN_ATTEMPTS || maxAttempts > NOTIFY_MAX_ATTEMPTS) {
    throw new Error(`${where}.maxAttempts must be an integer ${NOTIFY_MIN_ATTEMPTS}..${NOTIFY_MAX_ATTEMPTS}`);
  }
  return { maxAttempts };
}

/** `defaults.notify.maxAttempts`, or the default when the queue does not name one. */
export function resolveNotifyMaxAttempts(queue: Pick<TodoQueue, 'defaults'>): number {
  return queue.defaults?.notify?.maxAttempts ?? NOTIFY_DEFAULT_MAX_ATTEMPTS;
}

/** The notification prompt a pass renders with: the queued one-liner, or the built-in default. */
export function resolveNotifyPrompt(queue: Pick<TodoQueue, 'defaults'>): string {
  return notifyPromptTemplate(queue.defaults?.notifyPrompt);
}

/** Only the fields the YAML carries survive, so an untouched queue gains no empty block. */
function parseAgentSession(raw: unknown, where: string): TodoAgentSession {
  const o = asRecord(raw, where);
  const agent = requiredString(o.agent, `${where}.agent`);
  const worktree = requiredString(o.worktree, `${where}.worktree`);
  const recordedAt = requiredString(o.recordedAt, `${where}.recordedAt`);
  const sessionFile = optionalString(o.sessionFile);
  const sessionId = optionalString(o.sessionId);
  if (!sessionFile && !sessionId) throw new Error(`${where} needs a sessionFile or a sessionId`);
  return {
    agent,
    worktree,
    recordedAt,
    ...(sessionFile ? { sessionFile } : {}),
    ...(sessionId ? { sessionId } : {}),
  };
}

function parseItem(raw: unknown, where: string): TodoItem {
  const o = asRecord(raw, where);
  const id = o.id;
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) throw new Error(`${where}.id must be a positive integer`);
  const state = requiredString(o.state, `${where}.state`) as TodoState;
  if (!TODO_STATES.includes(state)) {
    throw new Error(`${where}.state "${state}" is unknown (expected: ${TODO_STATES.join(', ')})`);
  }
  const notifyThread = optionalString(o.notifyThread);
  const reviewOrcaSessionId = optionalString(o.reviewOrcaSessionId);
  const reviewConfig = o.reviewConfig === undefined ? null : parseReviewConfig(o.reviewConfig, `${where}.reviewConfig`);
  const review = o.review === undefined ? null : parseReview(o.review, `${where}.review`);
  const reviewChannel = parseReviewChannel(o.reviewChannel, `${where}.reviewChannel`);
  const notifyError = optionalString(o.notifyError);
  const notifyAttempts = optionalCount(o.notifyAttempts, `${where}.notifyAttempts`);
  const lastNotifyAt = optionalString(o.lastNotifyAt);
  const notifyGaveUp = optionalString(o.notifyGaveUp);
  const notifyGaveUpKey = optionalString(o.notifyGaveUpKey);
  const verify = o.verify === undefined ? null : parseVerifyResult(o.verify, `${where}.verify`);
  const verifySlot = o.verifySlot === undefined ? undefined : optionalCount(o.verifySlot, `${where}.verifySlot`);
  const verifyOut = optionalString(o.verifyOut);
  const session = o.session === undefined ? null : parseAgentSession(o.session, `${where}.session`);
  const stopEligibleAt = optionalString(o.stopEligibleAt);
  const stoppedAt = optionalString(o.stoppedAt);
  return {
    id,
    projects: stringList(o.projects, `${where}.projects`),
    agent: requiredString(o.agent, `${where}.agent`),
    model: optionalString(o.model),
    effort: optionalString(o.effort),
    name: requiredString(o.name, `${where}.name`),
    brief: requiredString(o.brief, `${where}.brief`),
    after: idList(o.after, `${where}.after`),
    state,
    createdAt: typeof o.createdAt === 'string' && o.createdAt ? o.createdAt : new Date(0).toISOString(),
    worktreePath: optionalString(o.worktreePath),
    worktrees: optionalStringList(o.worktrees, `${where}.worktrees`),
    orcaSessionId: optionalString(o.orcaSessionId),
    operationId: optionalString(o.operationId),
    branch: optionalString(o.branch),
    error: optionalString(o.error),
    ...(o.needsInput === true ? { needsInput: true, question: optionalString(o.question) } : {}),
    ...(o.followUps === undefined ? {} : { followUps: parseFollowUps(o.followUps, `${where}.followUps`) }),
    ...(o.pendingSend === undefined ? {} : { pendingSend: parsePendingSend(o.pendingSend, `${where}.pendingSend`) }),
    ...(notifyThread ? { notifyThread } : {}),
    ...(o.notified === undefined ? {} : { notified: parseNotified(o.notified, `${where}.notified`) }),
    ...(notifyError ? { notifyError } : {}),
    ...(notifyAttempts === undefined ? {} : { notifyAttempts }),
    ...(lastNotifyAt ? { lastNotifyAt } : {}),
    ...(notifyGaveUp ? { notifyGaveUp } : {}),
    ...(notifyGaveUpKey ? { notifyGaveUpKey } : {}),
    ...(reviewOrcaSessionId ? { reviewOrcaSessionId } : {}),
    ...(reviewConfig && Object.keys(reviewConfig).length ? { reviewConfig } : {}),
    ...(review ? { review } : {}),
    ...(reviewChannel ? { reviewChannel } : {}),
    ...(verify ? { verify } : {}),
    ...(verifySlot === undefined ? {} : { verifySlot }),
    ...(verifyOut ? { verifyOut } : {}),
    ...(session ? { session } : {}),
    ...(stopEligibleAt ? { stopEligibleAt } : {}),
    ...(stoppedAt ? { stoppedAt } : {}),
  };
}

/** `HH:MM-HH:MM` on a 24-hour clock; the same shape the Settings field and `--window` accept. */
const TIMER_WINDOW_RE = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/;

export function parseTimerInterval(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)
    || value < TIMER_INTERVAL_MIN || value > TIMER_INTERVAL_MAX) {
    throw new Error(`${where} must be an integer between ${TIMER_INTERVAL_MIN} and ${TIMER_INTERVAL_MAX} seconds, got ${JSON.stringify(value)}`);
  }
  return value;
}

/** Blank means 24/7, so clearing the field needs no special value. */
export function parseTimerWindow(value: unknown, where: string): string | undefined {
  if (typeof value !== 'string') {
    throw new Error(`${where} must be "HH:MM-HH:MM" (for example "08:00-18:00")`);
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (!TIMER_WINDOW_RE.test(trimmed)) {
    throw new Error(`${where} must be "HH:MM-HH:MM" (for example "08:00-18:00"), got "${trimmed}"`);
  }
  return trimmed;
}

/** Only the fields the YAML actually carries, so an untouched queue gains no empty block. */
function parseTimer(raw: unknown, where: string): TodoTimer {
  const o = asRecord(raw, where);
  const out: TodoTimer = {};
  if (o.intervalSeconds !== undefined && o.intervalSeconds !== null) {
    out.intervalSeconds = parseTimerInterval(o.intervalSeconds, `${where}.intervalSeconds`);
  }
  if (o.window !== undefined && o.window !== null) {
    const window = parseTimerWindow(o.window, `${where}.window`);
    if (window) out.window = window;
  }
  return out;
}

/** What the runner and the UI use: the queue values, or the documented defaults. */
export interface ResolvedTimer {
  intervalSeconds: number;
  /** `null` means 24/7. */
  window: string | null;
}

export function resolveTimer(timer: TodoTimer | undefined): ResolvedTimer {
  return {
    intervalSeconds: timer?.intervalSeconds ?? TIMER_INTERVAL_DEFAULT,
    window: timer?.window ?? null,
  };
}

/**
 * True when `date` falls inside the window. The end is exclusive, and a window that
 * crosses midnight (`22:00-06:00`) is inside when it is after the start or before the end.
 */
export function isWithinWindow(window: string, date: Date): boolean {
  const match = TIMER_WINDOW_RE.exec(window.trim());
  // A window that cannot be read never blocks the queue; loadTodos rejects it before this runs.
  if (!match) return true;
  const minutes = (hour: string, minute: string): number => Number(hour) * 60 + Number(minute);
  const start = minutes(match[1], match[2]);
  const end = minutes(match[3], match[4]);
  if (start === end) return true;
  const now = date.getHours() * 60 + date.getMinutes();
  if (start < end) return now >= start && now < end;
  return now >= start || now < end;
}

/** Absent file = an empty queue with the default slot count. */
export function loadTodos(home: string): TodoQueue {
  const file = todosPath(home);
  if (!fs.existsSync(file)) {
    return { version: 1, maxParallel: DEFAULT_MAX_PARALLEL, defaults: { ...DEFAULT_DEFAULTS }, items: [] };
  }
  const raw = asRecord(YAML.parse(fs.readFileSync(file, 'utf-8')), file);
  if (raw.version !== 1) throw new Error(`${file}: unsupported version ${String(raw.version)} (expected 1)`);
  const maxParallel = raw.maxParallel === undefined ? DEFAULT_MAX_PARALLEL : raw.maxParallel;
  if (typeof maxParallel !== 'number' || !Number.isInteger(maxParallel) || maxParallel < 1) {
    throw new Error(`${file}: maxParallel must be a positive integer`);
  }
  if (raw.items !== undefined && !Array.isArray(raw.items)) throw new Error(`${file}: items must be a list`);
  const items = (raw.items ?? []).map((item, i) => parseItem(item, `${file}: items[${i}]`));
  const seen = new Set<number>();
  for (const item of items) {
    if (seen.has(item.id)) throw new Error(`${file}: duplicate todo id #${item.id}`);
    seen.add(item.id);
  }
  items.sort((a, b) => a.id - b.id);
  assertDependencies(items);
  const defaults = parseDefaults(raw.defaults, `${file}: defaults`);
  const timer = raw.timer === undefined || raw.timer === null ? undefined : parseTimer(raw.timer, `${file}: timer`);
  return {
    version: 1,
    maxParallel,
    defaults,
    items,
    ...(timer && Object.keys(timer).length ? { timer } : {}),
  };
}

function serializeItem(item: TodoItem): Record<string, unknown> {
  return {
    id: item.id,
    projects: item.projects,
    agent: item.agent,
    model: item.model,
    effort: item.effort,
    name: item.name,
    brief: item.brief,
    after: item.after,
    state: item.state,
    createdAt: item.createdAt,
    worktreePath: item.worktreePath,
    worktrees: item.worktrees ?? [],
    orcaSessionId: item.orcaSessionId,
    operationId: item.operationId,
    branch: item.branch,
    error: item.error,
    ...(item.needsInput ? { needsInput: true, question: item.question ?? null } : {}),
    ...(item.followUps?.length ? { followUps: item.followUps } : {}),
    ...(item.pendingSend ? { pendingSend: item.pendingSend } : {}),
    ...(item.notifyThread ? { notifyThread: item.notifyThread } : {}),
    ...(item.notified?.length ? { notified: item.notified } : {}),
    ...(item.notifyError ? { notifyError: item.notifyError } : {}),
    ...(item.notifyAttempts ? { notifyAttempts: item.notifyAttempts } : {}),
    ...(item.lastNotifyAt ? { lastNotifyAt: item.lastNotifyAt } : {}),
    ...(item.notifyGaveUp ? { notifyGaveUp: item.notifyGaveUp } : {}),
    ...(item.notifyGaveUpKey ? { notifyGaveUpKey: item.notifyGaveUpKey } : {}),
    ...(item.reviewOrcaSessionId ? { reviewOrcaSessionId: item.reviewOrcaSessionId } : {}),
    ...(item.reviewConfig && Object.keys(item.reviewConfig).length ? { reviewConfig: item.reviewConfig } : {}),
    ...(item.review ? { review: serializeReview(item.review) } : {}),
    ...(item.reviewChannel ? { reviewChannel: item.reviewChannel } : {}),
    ...(item.verify ? { verify: item.verify } : {}),
    ...(item.verifySlot === undefined ? {} : { verifySlot: item.verifySlot }),
    ...(item.verifyOut ? { verifyOut: item.verifyOut } : {}),
    ...(item.session ? { session: item.session } : {}),
    ...(item.stopEligibleAt ? { stopEligibleAt: item.stopEligibleAt } : {}),
    ...(item.stoppedAt ? { stoppedAt: item.stoppedAt } : {}),
  };
}

function serializeReview(review: TodoReview): Record<string, unknown> {
  return {
    state: review.state,
    round: review.round,
    attempt: review.attempt,
    messages: review.messages.map((mail) => ({
      at: mail.at,
      from: mail.from,
      kind: mail.kind,
      text: mail.text,
      ...(mail.blocking === undefined ? {} : { blocking: mail.blocking }),
    })),
    ...(review.error ? { error: review.error } : {}),
    ...(review.reopen ? { reopen: true } : {}),
    ...(review.mainTerminal ? { mainTerminal: review.mainTerminal } : {}),
    ...(review.reviewerTerminal ? { reviewerTerminal: review.reviewerTerminal } : {}),
    ...(review.reviewerTerminals?.length ? { reviewerTerminals: review.reviewerTerminals } : {}),
    ...(review.pid === undefined ? {} : { pid: review.pid }),
    ...(review.startedAt ? { startedAt: review.startedAt } : {}),
    ...(review.lastSeenAt ? { lastSeenAt: review.lastSeenAt } : {}),
    ...(review.logPath ? { logPath: review.logPath } : {}),
  };
}

/** Only a channel name the queue format knows survives; anything else is treated as not recorded. */
function parseReviewChannel(raw: unknown, where: string): ReviewChannel | null {
  if (raw === undefined || raw === null) return null;
  const o = asRecord(raw, where);
  if (!REVIEW_VIAS.includes(o.via as ReviewVia)) {
    throw new Error(`${where}.via "${String(o.via)}" is unknown (expected: ${REVIEW_VIAS.join(', ')})`);
  }
  return { via: o.via as ReviewVia, source: optionalString(o.source) };
}

/** Only the fields the YAML carries survive, so an untouched item gains no empty block. */
function parseVerifyResult(raw: unknown, where: string): TodoVerifyResult {
  const o = asRecord(raw, where);
  const state = requiredString(o.state, `${where}.state`) as VerifyRunState;
  if (!VERIFY_RUN_STATES.includes(state)) {
    throw new Error(`${where}.state "${state}" is unknown (expected: ${VERIFY_RUN_STATES.join(', ')})`);
  }
  const slot = o.slot === undefined ? undefined : optionalCount(o.slot, `${where}.slot`);
  const reason = optionalString(o.reason);
  const log = optionalString(o.log);
  const at = optionalString(o.at);
  const startedAt = optionalString(o.startedAt);
  return {
    state,
    ...(reason ? { reason } : {}),
    ...(log ? { log } : {}),
    ...(slot === undefined ? {} : { slot }),
    ...(at ? { at } : {}),
    ...(startedAt ? { startedAt } : {}),
  };
}

/** Temp file + rename, so a killed run never leaves a half-written queue. */
export function saveTodos(home: string, queue: TodoQueue): string {
  const file = todosPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = YAML.stringify(
    {
      version: queue.version,
      maxParallel: queue.maxParallel,
      defaults: queue.defaults ?? DEFAULT_DEFAULTS,
      ...(queue.timer && Object.keys(queue.timer).length ? { timer: queue.timer } : {}),
      items: queue.items.map(serializeItem),
    },
    { lineWidth: 0 },
  );
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
  return file;
}

/**
 * O_EXCL lock, so a scheduled web pass and a manual run never dispatch the same item twice.
 * A lock left behind by a killed run is stolen, because a dead pid can never release it.
 */
export function acquireLock(home: string, log?: (line: string) => void): () => void {
  return acquireFileLock(todosLockPath(home), {
    label: 'intec todo',
    hint: 'delete the file only if that command crashed',
    stealIfDead: true,
    ...(log ? { log } : {}),
  });
}

/** Read-modify-write under the lock, so an add never loses a concurrent run's update. */
function withLock<T>(home: string, mutate: () => T, log?: (line: string) => void): T {
  const release = acquireLock(home, log);
  try {
    return mutate();
  } finally {
    release();
  }
}

/**
 * A notify record or a review conclusion runs after the news already exists, so it waits a moment
 * for a busy queue instead of dropping what it learned. Only contention retries; every other error
 * is real. The first retry is logged once, so a slow recording explains itself.
 */
function withLockRetry<T>(home: string, mutate: () => T, log?: (line: string) => void): T {
  const deadline = Date.now() + NOTIFY_LOCK_RETRY_MS;
  let waiting = false;
  for (;;) {
    try {
      return withLock(home, mutate, log);
    } catch (e) {
      const busy = e instanceof Error && e.message.startsWith('another ');
      if (!busy || Date.now() >= deadline) throw e;
      if (!waiting) {
        waiting = true;
        log?.(`queue lock busy; retrying for up to ${Math.round(NOTIFY_LOCK_RETRY_MS / 1000)}s`);
      }
      sleepSync(NOTIFY_LOCK_RETRY_INTERVAL_MS);
    }
  }
}

// ---------------------------------------------------------------------------
// dependencies

/** Rejects unknown ids, self-dependencies and cycles; shared by load and add. */
export function assertDependencies(items: TodoItem[]): void {
  const byId = new Map(items.map((i) => [i.id, i]));
  for (const item of items) {
    for (const dep of item.after) {
      if (dep === item.id) throw new Error(`todo #${item.id} cannot depend on itself`);
      if (!byId.has(dep)) throw new Error(`todo #${item.id} depends on unknown todo #${dep}`);
    }
  }
  const open = new Set<number>();
  const settled = new Set<number>();
  const visit = (id: number, trail: number[]): void => {
    if (settled.has(id)) return;
    if (open.has(id)) {
      throw new Error(`dependency cycle: ${[...trail, id].map((n) => `#${n}`).join(' -> ')}`);
    }
    open.add(id);
    for (const dep of byId.get(id)?.after ?? []) visit(dep, [...trail, id]);
    open.delete(id);
    settled.add(id);
  };
  for (const item of items) visit(item.id, []);
}

/**
 * Pure: a ready item may start once every dependency is approved. A `verify-queued` item only
 * re-enters the queue when it never got a worktree; once it worked somewhere, the queued state
 * belongs to the verify step and must not be dispatched again as fresh work.
 */
export function isEligible(item: TodoItem, items: TodoItem[]): boolean {
  if (item.state !== 'ready' && item.state !== 'verify-queued') return false;
  if (item.state === 'verify-queued' && item.worktreePath) return false;
  return item.after.every((id) => items.find((i) => i.id === id)?.state === 'approved');
}

/** A dependency that ended badly blocks its dependents until `unblock`. */
export function blockingDependency(item: TodoItem, items: TodoItem[]): string | null {
  for (const id of item.after) {
    const dep = items.find((i) => i.id === id);
    if (dep && (dep.state === 'failed' || dep.state === 'cancelled' || dep.state === 'blocked')) {
      return `depends on #${id}, which is ${dep.state}`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// item edits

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

export function requireTodo(queue: TodoQueue, id: number): TodoItem {
  const item = queue.items.find((i) => i.id === id);
  if (!item) throw new Error(`no todo #${id} in the queue`);
  return item;
}

/** Approving means the user reviewed and merged it, which unlocks its dependents. */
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

// ---------------------------------------------------------------------------
// Orca boundary

export interface AgentRow {
  orcaSessionId?: string | null;
  state?: string | null;
  worktreeId?: string | null;
  agent?: string | null;
  lastAssistantMessage?: string | null;
}

/** Orca states that mean the agent stopped for a person; which one appears depends on the agent. */
export const NEEDS_INPUT_AGENT_STATES: readonly string[] = ['blocked', 'waiting'];

function clearNeedsInput(item: TodoItem): void {
  delete item.needsInput;
  delete item.question;
}

export function errorText(e: unknown): string {
  if (e && typeof e === 'object') {
    const o = e as { stderr?: unknown; stdout?: unknown; message?: unknown };
    const parts: string[] = [];
    for (const key of ['stderr', 'stdout', 'message'] as const) {
      const value = o[key];
      if (typeof value === 'string' && value.trim()) parts.push(value.trim());
      else if (value instanceof Uint8Array) parts.push(Buffer.from(value).toString('utf-8').trim());
    }
    if (parts.length) return parts.join('\n');
  }
  return String(e);
}

/** The recovery hint Orca prints when a launch reply was lost. */
export function retryLaunchId(text: string): string | null {
  // Operation ids look like `<13-digit timestamp>-<32 hex>`; stop before trailing punctuation.
  const m = /--retry-launch\s+["']?([A-Za-z0-9:_-]+)/.exec(text);
  return m ? m[1] : null;
}

export function listAgents(cmd = orcaCommand(), run: OrcaRun = execOrca): AgentRow[] {
  let out: string;
  try {
    out = run(cmd, ['agent', 'list', '--json']);
  } catch (e) {
    throw new Error(`cannot list Orca agents with "${cmd} agent list --json": ${errorText(e)}`);
  }
  const parsed = JSON.parse(out) as { result?: { agents?: unknown } };
  const agents = parsed.result?.agents;
  if (!Array.isArray(agents)) {
    throw new Error(`unexpected output from "${cmd} agent list --json": result.agents is not a list`);
  }
  return agents as AgentRow[];
}

/** Worktree ids are `<repoId>::<path>`; the path alone is unique. */
export function findAgent(agents: AgentRow[], worktreePath: string): AgentRow | undefined {
  const suffix = `::${path.resolve(worktreePath)}`;
  return agents.find((a) => typeof a.worktreeId === 'string' && a.worktreeId.endsWith(suffix));
}

export function countActive(items: TodoItem[]): number {
  return items.filter((i) => i.state === 'running' || i.state === 'dispatching').length;
}

export interface WorktreeLaunch {
  worktreeId: string | null;
  worktreePath: string | null;
  branch: string | null;
  orcaSessionId: string | null;
  operationId: string | null;
  promptOutcome: string | null;
  agentKind: string | null;
  agentHandle: string | null;
  receiptDetail: string | null;
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

function errorMessageOf(parsed: Record<string, unknown>): string {
  const err = parsed.error;
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') {
    const o = err as Record<string, unknown>;
    if (typeof o.message === 'string') return o.message;
    return JSON.stringify(err);
  }
  return `Orca returned ok:false${parsed.message ? `: ${String(parsed.message)}` : ''}`;
}

export function parseWorktreeCreate(raw: string): WorktreeLaunch {
  const parsed = asRecord(JSON.parse(raw), 'orca launch output');
  if (parsed.ok === false) throw new Error(errorMessageOf(parsed));
  const result = obj(parsed.result ?? parsed);
  const worktree = obj(result.worktree);
  // `worktree create` wraps the launch in `result.launch`; `agent launch` may answer with the
  // launch fields at the top of `result`, so accept both shapes.
  const nested = obj(result.launch);
  const launch = Object.keys(nested).length ? nested : result;
  const outcome = obj(launch.outcome);
  const prompt = obj(launch.prompt);
  const receipt = obj(launch.receipt);
  const worktreeId = text(worktree.id) ?? text(launch.worktreeId);
  const fromId = worktreeId && worktreeId.includes('::') ? worktreeId.slice(worktreeId.indexOf('::') + 2) : null;
  const branch = text(worktree.branch)?.replace(/^refs\/heads\//, '') ?? null;
  return {
    worktreeId,
    worktreePath: text(worktree.path) ?? fromId,
    branch,
    orcaSessionId: text(outcome.sessionId),
    operationId: text(launch.operationId) ?? text(result.operationId),
    promptOutcome: text(prompt.outcome),
    agentKind: text(outcome.kind),
    agentHandle: text(outcome.handle),
    receiptDetail: text(receipt.detail),
  };
}

export interface ExtraRepo {
  name: string;
  path: string;
}

/**
 * Todo agents run with nobody watching the terminal, so they must decide instead of asking.
 * A question that is truly needed surfaces through `intec todo ask` and is answered with
 * `intec todo reply`.
 */
export const UNATTENDED_NOTE = [
  'Chế độ chạy: bạn là worker chạy không có người trông terminal.',
  'Không dừng lại để hỏi xác nhận hay nhờ chọn phương án: tự chọn phương án an toàn và hợp lý nhất, ghi rõ giả định vào báo cáo cuối, rồi làm tiếp.',
  'Chỉ dừng để hỏi khi thật sự bị chặn: thiếu quyền hoặc thông tin không thể tự suy ra, hoặc sắp làm thao tác phá huỷ/không đảo ngược được.',
  'Khi phải hỏi, viết một câu hỏi ngắn kèm đủ ngữ cảnh và các lựa chọn để người đọc trả lời được mà không cần xem lại phiên.',
].join('\n');

/** `/ak-cook` first, the unattended-run note, then the brief and the extra worktrees the agent may edit. */
export function buildStartPrompt(brief: string, extras: ExtraRepo[], marker?: string): string {
  const parts = ['/ak-cook', '', UNATTENDED_NOTE];
  // Only a project that stops finished workers needs a marker: it is how the worker's own session
  // is later told apart from every reviewer and fixer that shares the worktree.
  if (marker) parts.push('', marker);
  parts.push('', brief.trim());
  if (extras.length) {
    parts.push(
      '',
      'Workspace:',
      'Các repo phụ đã có worktree Orca riêng. Chỉ sửa trong các đường dẫn dưới đây, không sửa checkout chính của người dùng:',
      ...extras.map((e) => `- ${e.name}: ${e.path}`),
    );
  }
  return parts.join('\n');
}

/**
 * The nonce that names one todo's worker session. It is derived from the todo itself, so every pass
 * computes the same value without storing it and a queue written before this field existed still
 * gets a stable marker.
 */
export function sessionNonceOf(item: Pick<TodoItem, 'id' | 'createdAt'>): string {
  return createHash('sha1').update(`intec-todo-${item.id}-${item.createdAt}`).digest('hex').slice(0, 16);
}

/** The line intec puts in the dispatched prompt, and later matches in the session's first message. */
export function sessionMarkerOf(item: Pick<TodoItem, 'id' | 'createdAt'>): string {
  return `[intec todo ${item.id} nonce ${sessionNonceOf(item)}]`;
}

export interface DispatchContext {
  home: string;
  cmd: string;
  run: OrcaRun;
  registry: ProjectRegistry;
  repos: OrcaRepo[];
}

export interface RunOptions {
  cmd?: string;
  run?: OrcaRun;
  log?: (line: string) => void;
  now?: () => number;
  /** Test seam: replace the chat CLI that reports todo changes to openmausbot. */
  notify?: Notify;
  /** Test seam: the per-agent peak-RAM estimator, instead of the capacity stats file. */
  estimateMemory?: (key: AgentMemoryKey) => MemoryEstimate;
  /** Test seam: the process tree of one Orca terminal, and its signals. */
  proc?: ProcDeps;
  /** Test seam: waits while a resumed agent starts and between SIGTERM and SIGKILL. */
  resumeSleep?: (ms: number) => void;
  resumePollMs?: number;
  resumeTimeoutMs?: number;
  /** Test seam: how long a resume may wait for RAM before it fails with a clear error. */
  resumeMemoryWaitMs?: number;
  /** Test seam: the review loop's blocking wait between reads, and its clock limits. */
  reviewSleep?: (ms: number) => void;
  reviewPollMs?: number;
  reviewTimeoutMs?: number;
  /** Test seam: every verify command goes through this runner instead of a real shell. */
  verifyRunner?: CommandRunner;
  /** Test seam: docker calls (root dir, container list, remove). */
  docker?: DockerRun;
  /** Test seam: free space of the filesystem holding DockerRootDir. */
  statfs?: StatfsFn;
  /** Test seam: `git status --porcelain` of a worktree. */
  gitStatus?: (worktree: string) => string;
  /** Test seam / L2 override: where the run log and evidence of a verify live. */
  verifyOutDir?: (home: string, id: number, at: Date) => string;
  /** Test seam: starts the detached child that runs one review attempt. */
  spawnReview?: ReviewSpawn;
  /** Test seam: whether a pid is still alive (the reconcile decides by this). */
  pidAlive?: (pid: number) => boolean;
}

function makeContext(home: string, options: RunOptions): DispatchContext {
  const registry = loadRegistry(home);
  if (!registry) {
    throw new Error(`no project registry at ${registryPath(home)} — add projects with: intec project add <name> --cwd <path>`);
  }
  const cmd = options.cmd ?? orcaCommand();
  const run = options.run ?? execOrca;
  return { home, cmd, run, registry, repos: listOrcaRepos(cmd, run) };
}

// ---------------------------------------------------------------------------
// capacity: one admission decision shared by every path that fills a slot

export type AdmissionReason = 'over-slot' | 'over-cpu' | 'over-disk' | 'over-memory';

export interface AdmissionSnapshot {
  /** Items holding a worker slot right now. */
  active: number;
  /** Sum of `cost.cpu` over the verifies that are running. */
  cpuUsed: number;
  /** Free GB on the filesystem that holds DockerRootDir; null when it cannot be measured. */
  freeDiskGb: number | null;
  /** Sum of the memory estimates of every live agent; a stopped agent counts as 0. */
  agentMemoryMb?: number;
}

export type Admission = { ok: true } | { ok: false; reason: AdmissionReason; detail: string };

/** The project entry that hosts the worker's worktree; the first alias is always the main repo. */
export function verifyConfigOf(registry: ProjectRegistry | null, item: TodoItem): VerifyConfig | null {
  if (!registry) return null;
  const name = item.projects[0];
  return registry.sessions.find((e) => e.name === name)?.verify ?? null;
}

export interface RegistryRead {
  registry: ProjectRegistry | null;
  /** Why the file could not be read; a pass must not treat that as "this project declares none". */
  error: string | null;
}

function registryFor(home: string, log: (line: string) => void): RegistryRead {
  try {
    return { registry: loadRegistry(home), error: null };
  } catch (e) {
    const error = errorText(e);
    log(`registry unreadable, verify và capacity không quyết được: ${error}`);
    return { registry: null, error };
  }
}

function cpuCostInUse(
  queue: Pick<TodoQueue, 'items'>,
  configOf: (item: TodoItem) => VerifyConfig | null,
  now: number,
): number {
  let total = 0;
  for (const item of queue.items) {
    if (item.verify?.state !== 'running') continue;
    const config = configOf(item);
    if (staleVerifyMarker(item, config, now)) continue;
    total += (config ? config.cost : VERIFY_COST_DEFAULTS).cpu;
  }
  return total;
}

/**
 * One call site shape: the project's own cost, then the shared decision.
 *
 * A project that declares no `verify:` starts no stack and runs no test server, so its dispatch
 * only has to respect the slot ceiling (R2: it must behave exactly as before). Measuring docker's
 * disk for it would let a full image store on an unrelated project stop the whole queue.
 */
function admissionFor(
  capacity: CapacityContext,
  queue: Pick<TodoQueue, 'maxParallel' | 'items'> & Partial<Pick<TodoQueue, 'defaults'>>,
  item: TodoItem,
  mode: 'dispatch' | 'verify' = 'dispatch',
  kind: 'worker' | 'reviewer' = 'worker',
): Admission {
  const needMb = mode === 'verify'
    ? 0
    : estimateForAgent(queue, item, capacity.registry, capacity.estimate, kind).mb;
  const config = capacity.configOf(item);
  if (!config) {
    return canDispatch(queue, capacity.capacity, {
      active: countActive(queue.items), cpuUsed: 0, freeDiskGb: null,
      agentMemoryMb: liveAgentMemoryMb(queue, capacity.registry, capacity.estimate, item.id),
    }, { cpu: 0, ram_mb: 0, disk_mb: 0 }, mode, needMb);
  }
  return canDispatch(queue, capacity.capacity, capacity.snapshot(queue, item.id), config.cost, mode, needMb);
}

/** Sum of the declared ceilings plus a margin: longer than this and the marker is a leftover. */
function staleVerifyMs(config: VerifyConfig): number {
  return (config.timeout.up + config.timeout.seed + config.timeout.test + 60) * 1000;
}

/** A killed `todo verify` must not hold cpu forever; age past every ceiling proves it is dead. */
function staleVerifyMarker(item: TodoItem, config: VerifyConfig | null, now: number): boolean {
  if (item.verify?.state !== 'running' || !config) return false;
  const started = Date.parse(item.verify.startedAt ?? '');
  return !Number.isFinite(started) || now - started > staleVerifyMs(config);
}

/** Clears leftover `running` markers before anything reads them as live cpu. */
function clearStaleVerifyMarkers(
  home: string,
  queue: TodoQueue,
  configOf: (item: TodoItem) => VerifyConfig | null,
  now: number,
  log: (line: string) => void,
): void {
  for (const item of queue.items) {
    const config = configOf(item);
    if (!staleVerifyMarker(item, config, now)) continue;
    item.verify = { state: 'queued', reason: 'verify trước bị bỏ dở (quá mọi timeout)' };
    item.state = item.worktreePath ? 'work-done' : 'verify-queued';
    saveTodos(home, queue);
    log(`todo #${item.id}: verify trước bị bỏ dở, đánh dấu lại để chạy tiếp`);
  }
}

/**
 * The single admission decision. `fillSlots`, `dispatchNow`, `sendTodo` and the verify step all
 * ask this one function, so the three ceilings can never drift apart.
 */
export function canDispatch(
  queue: Pick<TodoQueue, 'maxParallel'>,
  capacity: Capacity,
  snapshot: AdmissionSnapshot,
  cost: VerifyCost = VERIFY_COST_DEFAULTS,
  mode: 'dispatch' | 'verify' = 'dispatch',
  /** Estimated peak of the agent that is about to start; 0 for a verify, which starts none. */
  needMemoryMb = 0,
): Admission {
  if (mode === 'dispatch' && snapshot.active >= queue.maxParallel) {
    return { ok: false, reason: 'over-slot', detail: `${snapshot.active}/${queue.maxParallel} slot đang chạy` };
  }
  if (snapshot.cpuUsed + cost.cpu > capacity.cpu_budget) {
    return {
      ok: false, reason: 'over-cpu',
      detail: `cpu đang dùng ${snapshot.cpuUsed} + ${cost.cpu} > cpu_budget ${capacity.cpu_budget}`,
    };
  }
  if (snapshot.freeDiskGb !== null && snapshot.freeDiskGb < capacity.disk_floor_gb + cost.disk_mb / 1024) {
    const free = Math.round(snapshot.freeDiskGb * 10) / 10;
    return {
      ok: false, reason: 'over-disk',
      detail: `đĩa docker còn ${free}GB < floor ${capacity.disk_floor_gb}GB`,
    };
  }
  const inUse = snapshot.agentMemoryMb ?? 0;
  const budget = Math.round(capacity.agent_memory_budget_gb * 1024);
  if (needMemoryMb > 0 && inUse + needMemoryMb > budget) {
    return {
      ok: false, reason: 'over-memory',
      detail: `RAM agent ước tính ${inUse}MB + ${needMemoryMb}MB > ngân sách ${budget}MB`,
    };
  }
  return { ok: true };
}

export interface CapacityContext {
  capacity: Capacity;
  registry: ProjectRegistry | null;
  configOf: (item: TodoItem) => VerifyConfig | null;
  /** Free disk is measured at most once per pass, and the detail line is logged every time. */
  snapshot: (
    queue: Pick<TodoQueue, 'items'> & Partial<Pick<TodoQueue, 'defaults'>>,
    excludeId?: number,
  ) => AdmissionSnapshot;
  /** Peak-RAM estimate of one agent run, learned from the finished runs on this machine. */
  estimate: (key: AgentMemoryKey) => MemoryEstimate;
}

/**
 * The memory an agent of this todo is expected to peak at: the worker when dispatching a worker,
 * the reviewer when a review starts. A verify starts no agent and therefore needs nothing.
 */
export function estimateForAgent(
  queue: Pick<TodoQueue, 'items'> & Partial<Pick<TodoQueue, 'defaults'>>,
  item: TodoItem,
  registry: ProjectRegistry | null,
  estimate: (key: AgentMemoryKey) => MemoryEstimate,
  kind: 'worker' | 'reviewer' = 'worker',
): MemoryEstimate {
  const project = item.projects[0] ?? null;
  if (kind === 'reviewer') {
    const reviewer = resolveReviewer(registry, item, queue);
    return estimate({ kind: 'reviewer', agent: reviewer.agent, model: reviewer.model, project });
  }
  const runner = resolveRunner(registry, item, queue);
  return estimate({ kind: 'worker', agent: runner.agent, model: runner.model, project });
}

/** Estimated RAM of every agent that is alive right now; a stopped worker counts as zero. */
export function liveAgentMemoryMb(
  queue: Pick<TodoQueue, 'items' | 'defaults'>,
  registry: ProjectRegistry | null,
  estimate: (key: AgentMemoryKey) => MemoryEstimate,
  excludeId?: number,
): number {
  const estimator = (key: AgentMemoryKey): MemoryEstimate => estimate(key);
  let total = 0;
  for (const item of queue.items) {
    if (excludeId !== undefined && item.id === excludeId) continue;
    if (item.state === 'running' || item.state === 'dispatching') {
      total += estimateForAgent(queue, item, registry, estimator, 'worker').mb;
    }
    if (item.review?.state === 'running' || item.review?.state === 'queued') {
      total += estimateForAgent(queue, item, registry, estimator, 'reviewer').mb;
    }
  }
  return total;
}

function capacityContext(home: string, options: RunOptions, log: (line: string) => void): CapacityContext {
  const read = registryFor(home, log);
  const registry = read.registry;
  const capacity = capacityOf(registry ?? {});
  const estimate = options.estimateMemory ?? memoryEstimator(home);
  let gate: DiskGate | null = null;
  const configOf = (item: TodoItem): VerifyConfig | null => verifyConfigOf(registry, item);
  let queueForMemory: Pick<TodoQueue, 'items' | 'defaults'> = { items: [] };
  return {
    capacity,
    registry,
    configOf,
    estimate,
    snapshot: (queue, excludeId) => {
      gate ??= diskGate(capacity.disk_floor_gb, { docker: options.docker, statfs: options.statfs });
      log(gate.detail);
      const others = excludeId === undefined ? queue.items : queue.items.filter((i) => i.id !== excludeId);
      queueForMemory = { items: others, ...(queue.defaults ? { defaults: queue.defaults } : {}) };
      return {
        active: countActive(queue.items),
        cpuUsed: cpuCostInUse({ items: others }, configOf, Date.now()),
        freeDiskGb: gate.skipped ? null : gate.freeGb,
        agentMemoryMb: liveAgentMemoryMb(queueForMemory, registry, estimate),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// verify: run the project's own five commands in the worker's worktree

export interface VerifyDeps {
  runner: CommandRunner;
  docker: DockerRun;
  statfs: StatfsFn;
  gitStatus: (worktree: string) => string;
  log: (line: string) => void;
}

/** The real worktree check; `plans/` untracked output is allowed because every worker writes it. */
function defaultGitStatus(worktree: string): string {
  return execFileSync('git', ['-C', worktree, 'status', '--porcelain'], {
    encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000,
  });
}

function verifyDeps(options: RunOptions, log: (line: string) => void): VerifyDeps {
  return {
    runner: options.verifyRunner ?? spawnCommandRunner,
    docker: options.docker ?? execDocker,
    statfs: options.statfs ?? defaultStatfs,
    gitStatus: options.gitStatus ?? defaultGitStatus,
    log,
  };
}

export interface WorktreeChanges {
  clean: boolean;
  count: number;
  files: string[];
  error: string | null;
}

/** Untracked `plans/` output is the one thing a worker may leave behind (R8). */
export function worktreeChanges(worktree: string | null, gitStatus: (path: string) => string = defaultGitStatus): WorktreeChanges {
  if (!worktree) return { clean: false, count: 0, files: [], error: 'worktree không tồn tại' };
  if (!fs.existsSync(worktree)) return { clean: false, count: 0, files: [], error: `worktree không tồn tại: ${worktree}` };
  let porcelain: string;
  try {
    porcelain = gitStatus(worktree);
  } catch (e) {
    return { clean: false, count: 0, files: [], error: `không đọc được git status: ${errorText(e)}` };
  }
  const files = porcelain.split('\n').map((line) => line.trimEnd()).filter(Boolean)
    .filter((line) => !/^\?\? plans\//.test(line));
  return { clean: files.length === 0, count: files.length, files, error: null };
}

/** Runs an Orca mutation, and replays it once with the same operation id when the reply is lost. */
function launchWithReplay(ctx: Pick<DispatchContext, 'cmd' | 'run'>, args: string[], label: string): WorktreeLaunch {
  const attempt = (extra: string[]): WorktreeLaunch => {
    const out = ctx.run(ctx.cmd, [...args, ...extra]);
    if (!out.trim()) throw new Error(`${ctx.cmd} ${label} returned no output`);
    return parseWorktreeCreate(out);
  };
  try {
    return attempt([]);
  } catch (e) {
    const message = errorText(e);
    // A lost reply is replayed with the same operation id; never as a fresh launch.
    const operationId = retryLaunchId(message);
    if (!operationId) throw new Error(message);
    try {
      return attempt(['--retry-launch', operationId]);
    } catch (retryError) {
      throw new Error(errorText(retryError));
    }
  }
}

/** One dispatch path for both `run` and `--now`. Throws after recording a failure. */
function dispatchItem(queue: TodoQueue, item: TodoItem, ctx: DispatchContext): void {
  const effective = resolveRunner(ctx.registry, item, queue);
  if (!effective.model) {
    const error = missingModelError(item.projects[0], ['runner.model (projects.yaml)', 'defaults.model']);
    item.state = 'failed';
    item.error = error;
    saveTodos(ctx.home, queue);
    throw new Error(`todo #${item.id}: ${error}`);
  }
  const model = effective.model;
  // A trace of the run that is starting; the next run resolves again, so this never locks it.
  item.model = model;
  item.effort = effective.effort;
  item.state = 'dispatching';
  item.error = null;
  saveTodos(ctx.home, queue);
  try {
    const resolved = resolveProjects(ctx.registry, item.projects, ctx.home, ctx.repos);
    const extras: ExtraRepo[] = [];
    for (const project of resolved.slice(1)) {
      let created: WorktreeLaunch;
      try {
        created = launchWithReplay(ctx, [
          'worktree', 'create',
          '--repo', `id:${project.repoId}`,
          '--name', item.name,
          '--no-parent', '--setup', 'skip', '--json',
        ], 'worktree create');
      } catch (e) {
        throw new Error(`extra repo "${project.name}" worktree failed: ${errorText(e)}`);
      }
      if (!created.worktreePath) throw new Error(`extra repo "${project.name}" worktree returned no path`);
      extras.push({ name: project.name, path: created.worktreePath });
    }

    const main = resolved[0];
    const args = [
      'worktree', 'create',
      '--repo', `id:${main.repoId}`,
      '--name', item.name,
      '--no-parent',
      '--agent', item.agent,
      '--model', model,
    ];
    if (effective.effort) args.push('--effort', effective.effort);
    // A project that stops finished workers gets a marker in the prompt, so the worker's own
    // session can be told apart from every reviewer and fixer sharing the worktree.
    const marker = stopPolicyOf(ctx.registry, item.projects[0]).stopAfterDone ? sessionMarkerOf(item) : undefined;
    args.push('--prompt', buildStartPrompt(item.brief, extras, marker), '--json');

    const launched = launchWithReplay(ctx, args, 'worktree create');
    item.worktrees = extras.map((e) => e.path);
    item.worktreePath = launched.worktreePath;
    item.branch = launched.branch;
    item.orcaSessionId = launched.orcaSessionId;
    item.operationId = launched.operationId;
    if (!launched.worktreePath) throw new Error('Orca returned no worktree path for the main repo');
    requireDelivered(launched, 'Orca created the worktree but the brief');
    item.state = 'running';
    saveTodos(ctx.home, queue);
  } catch (e) {
    item.state = 'failed';
    item.error = errorText(e);
    saveTodos(ctx.home, queue);
    throw new Error(`todo #${item.id}: ${item.error}`);
  }
}

export interface RunReport {
  maxParallel: number;
  active: number;
  completed: number[];
  interrupted: number[];
  blocked: number[];
  dispatched: number[];
}

/** Prompt outcomes that prove an Orca launch reached the agent. */
function requireDelivered(launched: WorktreeLaunch, subject: string): void {
  if (launched.promptOutcome && DELIVERED_OUTCOMES.includes(launched.promptOutcome)) return;
  throw new Error(
    `${subject} did not reach the agent (prompt.outcome: ${launched.promptOutcome ?? 'missing'})`
    + (launched.receiptDetail ? ` — ${launched.receiptDetail}` : ''),
  );
}

/** A done or vanished agent frees its slot; a follow-up gets SEND_GRACE_MS to appear first. */
function withinSendGrace(item: TodoItem, now: number): boolean {
  const last = item.followUps?.at(-1);
  if (!last) return false;
  const at = Date.parse(last.at);
  return Number.isFinite(at) && now - at < SEND_GRACE_MS;
}

// ---------------------------------------------------------------------------
// agent lifecycle: record the worker session, stop it when the work is over, resume it on send

/** How long a resumed agent may take to become ready before the launch path takes over. */
export const RESUME_READY_TIMEOUT_MS = 60_000;
export const RESUME_READY_POLL_MS = 1_000;
/** How long a child may outlive Orca's close before it is signalled. */
export const STOP_TREE_GRACE_MS = 10_000;

/** The per-todo lock that serializes a stop, a resume and a launch of the same todo. */
export function todoLockPath(home: string, id: number): string {
  return path.join(home, '.config', 'intec', `todo-${id}.lock`);
}

function acquireTodoLock(home: string, id: number, log: (line: string) => void): () => void {
  return acquireFileLock(todoLockPath(home, id), {
    label: `intec todo #${id}`,
    hint: 'delete the file only if that command crashed',
    stealIfDead: true,
    log,
  });
}

/**
 * Records the worker's own session once, matched by the marker in its opening prompt. A reviewer or
 * fixer writes its own transcript in the same worktree, so "newest file" is never used: only the
 * file whose first user entry carries this todo's nonce can be the worker.
 *
 * pi writes that transcript; codex/claude report no id intec can read back at launch time, so they
 * record nothing and a later `todo send` uses the documented launch fallback.
 */
export function recordWorkerSession(
  home: string,
  item: TodoItem,
  now: number,
  log: (line: string) => void,
): boolean {
  if (item.session || !item.worktreePath) return false;
  if (item.agent !== 'pi') return false;
  const sessionFile = findPiSessionByFirstPrompt(home, item.worktreePath, sessionNonceOf(item));
  if (!sessionFile) return false;
  item.session = {
    agent: item.agent,
    sessionFile,
    worktree: item.worktreePath,
    recordedAt: new Date(now).toISOString(),
  };
  log(`todo #${item.id}: đã ghi phiên worker (${path.basename(sessionFile)}) để resume sau`);
  return true;
}

/** One reason the finished worker must stay alive; null when every stop condition holds. */
function stopBlocker(
  item: TodoItem,
  queue: Pick<TodoQueue, 'defaults'>,
  agent: AgentRow | undefined,
  gitStatus: (worktree: string) => string,
): string | null {
  if (item.needsInput) return 'agent đang chờ người trả lời';
  if (item.pendingSend) return 'còn request chờ gửi';
  if (reviewEnabled(item, queue)) {
    // An enabled review with no record yet is about to start and types into the worker's terminal,
    // so it counts as "not concluded". `blockUnstartableReviews` turns it into `blocked` first.
    if (!item.review) return 'review chưa bắt đầu';
    if (item.review.state === 'queued' || item.review.state === 'running') {
      return `review đang ${item.review.state}`;
    }
  }
  if (agent?.state === 'working') return 'agent vẫn đang làm việc';
  const changes = worktreeChanges(item.worktreePath, gitStatus);
  if (!changes.clean) return changes.error ?? `worktree còn ${changes.count} file chưa commit`;
  return null;
}

export interface StopContext {
  home: string;
  cmd: string;
  run: OrcaRun;
  now: number;
  gitStatus: (worktree: string) => string;
  log: (line: string) => void;
  proc?: ProcDeps;
  sleep?: (ms: number) => void;
}

/**
 * Stops the agent of every `done` todo whose project asks for it, once every condition holds for
 * the idle grace. Each stop is re-checked under the per-todo lock right before the close, because
 * a person can answer, a review can start, or a file can appear during the grace.
 */
function stopFinishedWorkers(
  queue: TodoQueue,
  registry: ProjectRegistry | null,
  ctx: StopContext,
): number[] {
  const candidates = queue.items.filter((item) => item.state === 'done'
    && stopPolicyOf(registry, item.projects[0]).stopAfterDone);
  if (candidates.length === 0) return [];
  let agents: AgentRow[];
  try {
    agents = listAgents(ctx.cmd, ctx.run);
  } catch (e) {
    // Without the agent list the "is it working" condition cannot be checked, so nothing stops.
    ctx.log(`không đọc được orca agent list, giữ agent đã xong: ${errorText(e)}`);
    return [];
  }
  const stopped: number[] = [];
  for (const item of candidates) {
    const policy = stopPolicyOf(registry, item.projects[0]);
    const blocker = stopBlocker(item, queue, findAgent(agents, item.worktreePath ?? ''), ctx.gitStatus);
    if (blocker) {
      item.stopEligibleAt = undefined;
      ctx.log(`todo #${item.id}: giữ agent — ${blocker}`);
      continue;
    }
    item.stopEligibleAt ??= new Date(ctx.now).toISOString();
    const eligibleAt = Date.parse(item.stopEligibleAt);
    const waited = Number.isFinite(eligibleAt) ? Math.max(0, (ctx.now - eligibleAt) / 1000) : 0;
    if (waited < policy.idleGraceSec) {
      ctx.log(`todo #${item.id}: agent đã xong, còn grace ${Math.round(waited)}s/${policy.idleGraceSec}s`);
      continue;
    }
    const release = acquireTodoLock(ctx.home, item.id, ctx.log);
    try {
      let fresh: AgentRow[];
      try {
        fresh = listAgents(ctx.cmd, ctx.run);
      } catch (e) {
        ctx.log(`todo #${item.id}: không đọc lại được orca agent list, chưa dừng: ${errorText(e)}`);
        continue;
      }
      const again = stopBlocker(item, queue, findAgent(fresh, item.worktreePath ?? ''), ctx.gitStatus);
      if (again) {
        item.stopEligibleAt = undefined;
        ctx.log(`todo #${item.id}: giữ agent — ${again}`);
        continue;
      }
      if (stopOneWorker(item, ctx)) stopped.push(item.id);
    } finally {
      release();
    }
  }
  return stopped;
}

/** Closes one worker terminal and proves its whole process tree is gone. */
function stopOneWorker(item: TodoItem, ctx: StopContext): boolean {
  const terminals = ownAgentTerminals(item, ctx.cmd, ctx.run);
  if (terminals.length > 1) {
    ctx.log(`todo #${item.id}: ${terminals.length} terminal agent trong worktree, không dừng để tránh đóng nhầm`);
    return false;
  }
  const handle = terminals[0];
  if (!handle) {
    // No agent is left: remember that, so a later pass does not look for it again.
    item.stoppedAt ??= new Date(ctx.now).toISOString();
    item.stopEligibleAt = undefined;
    clearNeedsInput(item);
    ctx.log(`todo #${item.id}: agent đã không còn chạy, không cần dừng`);
    return false;
  }
  const proc = ctx.proc ?? defaultProcDeps();
  const pids = pidsForTerminal(handle, proc);
  const freed = rssMbOfPids(pids, proc);
  try {
    ctx.run(ctx.cmd, ['terminal', 'close', '--terminal', handle, '--json']);
  } catch (e) {
    ctx.log(`todo #${item.id}: không đóng được terminal ${handle}: ${errorText(e)}`);
    return false;
  }
  // Orca closes the pane; an MCP server or a build child may outlive it and keep the RAM.
  const tree = stopProcessTree(pids, {
    deps: proc,
    sleep: ctx.sleep ?? sleepSync,
    graceMs: STOP_TREE_GRACE_MS,
  });
  if (tree.escalated) {
    ctx.log(`todo #${item.id}: cây tiến trình còn sống sau khi đóng (${tree.pids.length} pid), đã SIGTERM${tree.killed ? ' + SIGKILL' : ''}`);
  }
  if (tree.survivors.length) {
    ctx.log(`todo #${item.id}: ${tree.survivors.length} pid vẫn sống sau SIGKILL: ${tree.survivors.join(', ')}`);
  }
  item.stoppedAt = new Date(ctx.now).toISOString();
  item.stopEligibleAt = undefined;
  clearNeedsInput(item);
  ctx.log(`todo #${item.id}: dừng agent (đóng ${handle}, ${pids.length} pid, ~${freed}MB)`);
  if (!item.session) {
    ctx.log(`todo #${item.id}: chưa ghi được phiên worker; lần gửi sau sẽ launch phiên mới`);
  }
  return true;
}


export interface FinishContext {
  verifyOf: (item: TodoItem) => VerifyConfig | null;
  gitStatus: (worktree: string) => string;
  /** The registry as this pass read it, so the lifecycle policy comes from the same snapshot. */
  registry: ProjectRegistry | null;
  /** Set when the registry itself is broken: nothing can be decided, so nothing counts as done. */
  registryError?: string | null;
}

function finishContext(home: string, options: RunOptions, log: (line: string) => void): FinishContext {
  const read = registryFor(home, log);
  return {
    verifyOf: (item) => verifyConfigOf(read.registry, item),
    gitStatus: options.gitStatus ?? defaultGitStatus,
    registry: read.registry,
    registryError: read.error,
  };
}

function reconcileRunning(
  queue: TodoQueue,
  cmd: string,
  run: OrcaRun,
  report: RunReport,
  now: number,
  finish: FinishContext,
): void {
  let agents: AgentRow[] | null = null;
  for (const item of queue.items) {
    if (item.state !== 'running' && item.state !== 'dispatching') continue;
    if (!item.worktreePath) {
      item.state = 'failed';
      item.error = 'dispatch was interrupted before Orca reported a worktree; check Orca, then retry';
      report.interrupted.push(item.id);
      continue;
    }
    agents ??= listAgents(cmd, run);
    const agent = findAgent(agents, item.worktreePath);
    if (!agent) {
      if (withinSendGrace(item, now)) {
        item.state = 'running';
        clearNeedsInput(item);
        continue;
      }
      settleFinished(item, finish, report);
      continue;
    }
    if (!item.orcaSessionId && agent.orcaSessionId) item.orcaSessionId = agent.orcaSessionId;
    if (agent.state === 'done') {
      if (withinSendGrace(item, now)) {
        item.state = 'running';
        clearNeedsInput(item);
        continue;
      }
      settleFinished(item, finish, report);
    } else {
      item.state = 'running';
      if (agent.state && NEEDS_INPUT_AGENT_STATES.includes(agent.state)) {
        item.needsInput = true;
        item.question = normalizeOptional(agent.lastAssistantMessage);
      } else {
        clearNeedsInput(item);
      }
    }
  }
}

/**
 * The agent stopped. Without a `verify:` block nothing changes: the item is done.
 * With one, `done` needs a passed verify and a committed worktree; until then the item waits in
 * `work-done`, which is what makes the definition of done mean something.
 */
function settleFinished(item: TodoItem, finish: FinishContext, report: RunReport): void {
  clearNeedsInput(item);
  if (finish.registryError) {
    // A verify block with a typo must never read as "this project declares none" (R7).
    item.state = 'blocked';
    item.error = `registry không đọc được, không biết dự án cần verify gì: ${finish.registryError}`;
    report.blocked.push(item.id);
    return;
  }
  if (!finish.verifyOf(item)) {
    item.state = 'done';
    report.completed.push(item.id);
    return;
  }
  if (item.verify?.state !== 'passed') {
    item.state = 'work-done';
    item.error = null;
    report.completed.push(item.id);
    return;
  }
  const changes = worktreeChanges(item.worktreePath, finish.gitStatus);
  if (!changes.clean) {
    item.state = 'blocked';
    item.error = changes.error ?? `worktree còn ${changes.count} file chưa commit`;
    report.blocked.push(item.id);
    return;
  }
  item.state = 'done';
  item.error = null;
  report.completed.push(item.id);
}

function blockDependents(queue: TodoQueue, report: RunReport): void {
  for (const item of queue.items) {
    if (item.state !== 'ready') continue;
    const reason = blockingDependency(item, queue.items);
    if (!reason) continue;
    item.state = 'blocked';
    item.error = reason;
    report.blocked.push(item.id);
  }
}

/** Items are sorted by id on load, so this is FIFO; failures never stop the loop. */
function fillSlots(
  home: string,
  queue: TodoQueue,
  options: RunOptions,
  report: RunReport,
  log: (line: string) => void,
): void {
  let free = Math.max(0, queue.maxParallel - countActive(queue.items));
  if (free <= 0) return;
  const eligible = queue.items.filter((item) => isEligible(item, queue.items));
  if (eligible.length === 0) return;
  const read = registryFor(home, log);
  const ctx = eligible.some((item) => Boolean(resolveRunner(read.registry, item, queue).model))
    ? makeContext(home, options)
    : null;
  const capacity = capacityContext(home, options, log);
  for (const item of eligible) {
    if (free <= 0) break;
    warnLegacyModelFields(home, item, log, 'runner');
    const admission = admissionFor(capacity, queue, item);
    if (!admission.ok) {
      // A full slot list just stops this pass; a cpu or disk shortfall is a wait state that the
      // next `todo run` retries, not a failure of the todo (R13b).
      if (admission.reason === 'over-slot') break;
      queueAsWaiting(home, queue, item, admission, log);
      continue;
    }
    if (!resolveRunner(read.registry, item, queue).model) {
      const error = missingModelError(item.projects[0], ['runner.model (projects.yaml)', 'defaults.model']);
      item.state = 'failed';
      item.error = error;
      saveTodos(home, queue);
      log(`todo #${item.id}: ${error}`);
      continue;
    }
    try {
      dispatchItem(queue, item, ctx!);
      report.dispatched.push(item.id);
      free--;
    } catch (e) {
      log(errorText(e));
    }
  }
}

/** A queued request may only go out while the todo could still accept a send at all. */
function sendableNow(item: TodoItem): boolean {
  return (item.state === 'done' || item.state === 'failed') && Boolean(item.worktreePath);
}

/**
 * Sends the requests that were typed while no slot was free. A queued follow-up re-enters the same
 * worktree it never left, so it costs a slot but creates no worktree. They go first, because their
 * text was typed before this pass; anything that still cannot go stays queued, never dropped.
 */
function flushPendingSends(
  home: string,
  queue: TodoQueue,
  options: RunOptions,
  report: RunReport,
  log: (line: string) => void,
): void {
  const waiting = queue.items.filter((item) => Boolean(item.pendingSend));
  if (waiting.length === 0) return;
  const capacity = capacityContext(home, options, log);
  const ctx: SendContext = {
    cmd: options.cmd ?? orcaCommand(),
    run: options.run ?? execOrca,
    registry: capacity.registry,
    now: (options.now ?? Date.now)(),
    log,
    ...(options.resumeSleep ? { sleep: options.resumeSleep } : {}),
    ...(options.resumePollMs === undefined ? {} : { resumePollMs: options.resumePollMs }),
    ...(options.resumeTimeoutMs === undefined ? {} : { resumeTimeoutMs: options.resumeTimeoutMs }),
  };
  for (const item of waiting) {
    const pending = item.pendingSend;
    if (!pending) continue;
    if (!sendableNow(item)) {
      // The todo was approved, cancelled or retried after the request was typed: the state change
      // is the newer decision, so the waiting request is dropped instead of reviving the todo.
      item.pendingSend = undefined;
      saveTodos(home, queue);
      log(`todo #${item.id}: bỏ request đang chờ (${pending.at}) vì todo đã ${item.state}`);
      continue;
    }
    const admission = admissionFor(capacity, queue, item);
    if (!admission.ok) {
      if (pending.reason !== admission.detail) {
        pending.reason = admission.detail;
        saveTodos(home, queue);
      }
      log(`todo #${item.id}: vẫn chờ gửi request (${admission.reason}): ${admission.detail}`);
      // Nothing frees a slot inside one pass, so a full list ends the flush; cpu/disk may still free.
      if (admission.reason === 'over-slot') break;
      continue;
    }
    try {
      deliverSend(home, queue, item, pending.text, ctx);
      report.dispatched.push(item.id);
      log(`todo #${item.id}: đã gửi request đang chờ (${pending.at})`);
    } catch (e) {
      // The text stays queued: a failed Orca call is retried by the next pass, never swallowed.
      pending.reason = errorText(e);
      saveTodos(home, queue);
      log(`todo #${item.id}: gửi request đang chờ lỗi: ${errorText(e)}`);
    }
  }
}

/** Records why the item is not running yet, without pretending the work failed. */
function queueAsWaiting(
  home: string,
  queue: TodoQueue,
  item: TodoItem,
  admission: { reason: AdmissionReason; detail: string },
  log: (line: string) => void,
): void {
  item.state = 'verify-queued';
  item.error = `chờ tài nguyên (${admission.reason}): ${admission.detail}`;
  saveTodos(home, queue);
  log(`todo #${item.id} verify-queued: ${admission.detail}`);
}

/** Where a detached review child writes its stdout/stderr, so a crash explains itself. */
export function reviewLogPath(home: string, id: number, attempt: number): string {
  return path.join(home, '.local', 'state', 'intec', 'logs', `review-${id}-${attempt}.log`);
}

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

export interface ReviewJob {
  id: number;
  attempt: number;
  logPath: string;
}

export interface ReviewSpawnResult {
  pid: number | null;
  error?: string;
}

/** Test seam: starts the detached child that runs one review attempt. */
export type ReviewSpawn = (
  job: ReviewJob & { home: string },
  extra?: { reviewTimeoutMs?: number },
) => ReviewSpawnResult;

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
function defaultSpawnReview(job: ReviewJob & { home: string }, extra: { reviewTimeoutMs?: number } = {}): ReviewSpawnResult {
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
function claimReviews(home: string, now: number, log: (line: string) => void): ReviewJob[] {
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
function blockReviewJob(home: string, job: ReviewJob, reason: string, log: (line: string) => void): void {
  const message = shorten(reason, REVIEW_ERROR_MAX);
  patchReviewRetry(home, job.id, { state: 'blocked', error: message, attempt: job.attempt, pid: null }, log);
  log(`todo #${job.id}: review blocked — ${message}`);
}

/** Runs the claimed attempts outside the queue lock, so `todo run` returns in under two seconds. */
function spawnReviews(home: string, jobs: ReviewJob[], options: RunOptions, log: (line: string) => void): void {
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

/** The last lines the child wrote, quoted so `blocked` says why instead of only "it died". */
function reviewLogTail(logPath: string | undefined): string {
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
function reviewLockHolder(home: string, id: number): number | null {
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
function reviewLockAlive(home: string, id: number, alive: (pid: number) => boolean): boolean {
  const pid = reviewLockHolder(home, id);
  return pid !== null && alive(pid);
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
function blockUnstartableReviews(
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

/**
 * One pass: reconcile running items with `orca agent list`, free their slots, then
 * dispatch eligible items in id order until `maxParallel` is reached. Afterwards the project's
 * own verify commands run for every `work-done` todo whose capacity gate allows it, and only then
 * may an enabled review start. The chat message about what changed goes out after the lock.
 */
export function runQueue(home: string, options: RunOptions = {}): RunReport {
  const log = options.log ?? (() => {});
  if (!fs.existsSync(todosPath(home))) {
    log(`no todo queue at ${todosPath(home)} — add one with: intec todo add --brief-file <f> --project <a>`);
    return {
      maxParallel: DEFAULT_MAX_PARALLEL, active: 0, completed: [], interrupted: [], blocked: [], dispatched: [],
    };
  }
  const pass = withLock(home, () => {
    const queue = loadTodos(home);
    const report: RunReport = {
      maxParallel: queue.maxParallel, active: 0, completed: [], interrupted: [], blocked: [], dispatched: [],
    };
    const finish = finishContext(home, options, log);
    const now = (options.now ?? Date.now)();
    clearStaleVerifyMarkers(home, queue, finish.verifyOf, now, log);
    reconcileRunning(
      queue, options.cmd ?? orcaCommand(), options.run ?? execOrca,
      report, now, finish,
    );
    // A child that died leaves a `queued`/`running` claim behind; settle it before notifications.
    // A `running` record with no pid is judged on its reviewer too, so a live one keeps its slot.
    const lost = reconcileReviewChildren(
      queue, now, log, options.pidAlive ?? pidAlive, home,
      reviewLivenessProbe(home, options.cmd ?? orcaCommand(), options.run ?? execOrca),
    );
    for (const id of lost) if (!report.blocked.includes(id)) report.blocked.push(id);
    // `defaults.review.enabled: false` is a master switch: a review left queued or running is closed
    // before notifications, so its `done` news can leave and its review slot is freed.
    settleDisabledReviews(home, queue, log);
    // A review that cannot start is blocked now, so its one report leaves in this same pass.
    const unstartable = blockUnstartableReviews(home, queue, now, log);
    for (const id of unstartable) if (!report.blocked.includes(id)) report.blocked.push(id);
    blockDependents(queue, report);
    // A worker that finished keeps its agent only until its project says it may go: record which
    // session it is, then stop it once the grace, the review and the worktree all agree.
    for (const item of queue.items) {
      if (item.state !== 'running') continue;
      if (!stopPolicyOf(finish.registry, item.projects[0]).stopAfterDone) continue;
      recordWorkerSession(home, item, now, log);
    }
    stopFinishedWorkers(queue, finish.registry, {
      home,
      cmd: options.cmd ?? orcaCommand(),
      run: options.run ?? execOrca,
      now,
      gitStatus: finish.gitStatus,
      log,
      ...(options.proc ? { proc: options.proc } : {}),
      ...(options.resumeSleep ? { sleep: options.resumeSleep } : {}),
    });
    saveTodos(home, queue);
    flushPendingSends(home, queue, options, report, log);
    fillSlots(home, queue, options, report, log);
    report.active = countActive(queue.items);
    saveTodos(home, queue);
    return { report, pending: pendingNotifications(queue), notifyPrompt: resolveNotifyPrompt(queue), toVerify: verifiableIds(queue) };
  });
  notifyThreads(home, pass.pending, options, log, new Date((options.now ?? Date.now)()).toISOString(), pass.notifyPrompt);

  // Verify first, review second (R12); a verify never holds the queue lock while commands run.
  for (const id of pass.toVerify) {
    try {
      const outcome = verifyTodo(home, id, { ...options, log });
      if (outcome.ran && outcome.item.state === 'done') pass.report.completed.push(id);
    } catch (e) {
      log(`todo #${id}: verify lỗi: ${errorText(e)}`);
    }
  }
  // A review runs in a detached child: `todo run` claims it, spawns it, and returns immediately.
  const jobs = claimReviews(home, (options.now ?? Date.now)(), log);
  spawnReviews(home, jobs, options, log);
  return pass.report;
}

/** Todos whose worker finished but the project's verify step has not concluded yet. */
export function verifiableIds(queue: TodoQueue): number[] {
  return queue.items
    .filter((i) => i.state === 'work-done' || i.state === 'verify-queued')
    .filter((i) => Boolean(i.worktreePath))
    .map((i) => i.id);
}

/** Slots already claimed by a live verify; the slot itself is the only machine-wide key. */
function usedVerifySlots(queue: TodoQueue, excludeId: number): number[] {
  return queue.items
    .filter((i) => i.id !== excludeId && i.verify?.state === 'running' && typeof i.verifySlot === 'number')
    .map((i) => i.verifySlot as number);
}

export interface VerifyOutcome {
  item: TodoItem;
  /** False when the project declares no `verify:` block, so nothing ran. */
  ran: boolean;
}

interface StartedVerify {
  item: TodoItem;
  config: VerifyConfig;
  env: Record<string, string>;
  outDir: string;
}

/**
 * Layer 1 of the harness: the project's own `up/health/seed/test/down` run in the worker's
 * worktree, with exactly the six QA_* variables, and the conclusion comes from exit codes.
 *
 * L1: state comes from exit codes only; the verdict.md requirement belongs to the agent-tester layer.
 */
export function verifyTodo(home: string, id: number, options: RunOptions = {}): VerifyOutcome {
  const log = options.log ?? (() => {});
  const now = options.now ?? Date.now;
  const deps = verifyDeps(options, log);
  const capacity = capacityContext(home, options, log);
  const outDirOf = options.verifyOutDir ?? verifyOutDir;
  const read = registryFor(home, log);

  const started = withLock(home, (): StartedVerify | null => {
    const queue = loadTodos(home);
    const item = requireTodo(queue, id);
    if (read.error) {
      const reason = `registry không đọc được: ${read.error}`;
      item.state = 'blocked';
      item.error = reason;
      item.verify = { state: 'blocked', reason, at: new Date(now()).toISOString() };
      saveTodos(home, queue);
      return null;
    }
    const config = capacity.configOf(item);
    if (!config) {
      log(`todo #${id}: dự án chưa khai verify: — bỏ qua verify`);
      return null;
    }
    const stamp = new Date(now()).toISOString();
    if (!item.worktreePath) {
      // Nothing has run yet: this is a dispatch wait, not a failed verify.
      const reason = 'chưa có worktree (chờ giao việc)';
      item.state = 'verify-queued';
      item.error = reason;
      item.verify = { state: 'queued', reason, at: stamp };
      saveTodos(home, queue);
      log(`todo #${id}: ${reason}`);
      return null;
    }
    const admission = admissionFor(capacity, queue, item, 'verify');
    if (!admission.ok) {
      item.state = 'verify-queued';
      item.verify = { state: 'queued', reason: admission.detail, at: stamp };
      item.error = `verify chờ tài nguyên (${admission.reason}): ${admission.detail}`;
      saveTodos(home, queue);
      log(`todo #${id} verify-queued: ${admission.detail}`);
      return null;
    }
    const slot = pickVerifySlot({
      ports: config.ports, capacity: capacity.capacity, usedSlots: usedVerifySlots(queue, id),
    });
    if (slot === null) {
      const [start, end] = capacity.capacity.port_band;
      const reason = `hết slot trong port_band ${start}-${end}`;
      item.state = 'verify-queued';
      item.verify = { state: 'queued', reason, at: stamp };
      item.error = `verify chờ tài nguyên: ${reason}`;
      saveTodos(home, queue);
      log(`todo #${id} verify-queued: ${reason}`);
      return null;
    }
    const outDir = outDirOf(home, id, new Date(now()));
    const env = verifyEnv({
      namespace: config.namespace, slot, ports: config.ports, todoId: id,
      worktree: item.worktreePath, out: outDir,
    });
    item.verifySlot = slot;
    item.verifyOut = outDir;
    item.verify = { state: 'running', slot, startedAt: stamp };
    item.error = null;
    saveTodos(home, queue);
    log(`todo #${id}: verify ${config.kind} · slot ${slot} · QA_PROJECT ${env.QA_PROJECT}`);
    return { item, config, env, outDir };
  });

  if (!started) return { item: requireTodo(loadTodos(home), id), ran: false };
  const worktree = started.item.worktreePath as string;
  const plan: VerifyPlanResult = runVerifyPlan(started.config, {
    cwd: worktree,
    env: started.env,
    runner: deps.runner,
    // The console keeps the step lines; the full output goes to run.log.
    log: (line) => {
      if (line.startsWith('[verify]')) log(line);
    },
  });

  let logPath: string | null = null;
  try {
    logPath = writeVerifyLog(started.outDir, plan.log);
  } catch (e) {
    log(`todo #${id}: không ghi được run.log: ${errorText(e)}`);
  }

  const stamp = new Date(now()).toISOString();
  const finished = withLock(home, (): TodoItem => {
    const queue = loadTodos(home);
    const item = requireTodo(queue, id);
    item.verify = {
      state: plan.state,
      at: stamp,
      ...(plan.reason ? { reason: plan.reason } : {}),
      ...(logPath ? { log: logPath } : {}),
      ...(item.verifySlot === undefined ? {} : { slot: item.verifySlot }),
    };
    if (plan.state === 'passed') {
      const changes = worktreeChanges(item.worktreePath, deps.gitStatus);
      if (changes.clean) {
        item.state = 'done';
        item.error = null;
      } else {
        item.state = 'blocked';
        item.error = changes.error ?? `worktree còn ${changes.count} file chưa commit`;
      }
    } else {
      item.state = 'blocked';
      item.error = `verify ${plan.state}: ${plan.reason ?? 'không rõ lý do'}`;
    }
    // An empty QA_OUT only costs the evidence file; it never changes the verdict.
    if (!started.outDir.trim()) {
      item.error = [item.error, 'cảnh báo: QA_OUT rỗng, không ghi được evidence'].filter(Boolean).join(' · ');
    }
    saveTodos(home, queue);
    return item;
  });
  log(`todo #${id}: verify ${plan.state}${plan.reason ? ` — ${plan.reason}` : ''}`);
  return { item: finished, ran: true };
}

/** `--now`: dispatch one item and ignore the slot count. */
export function dispatchNow(home: string, id: number, options: RunOptions = {}): TodoItem {
  const log = options.log ?? (() => {});
  const release = acquireLock(home);
  try {
    const queue = loadTodos(home);
    const item = requireTodo(queue, id);
    // A `verify-queued` item that never got a worktree only waited for resources (R13c).
    const waitingForCapacity = item.state === 'verify-queued' && !item.worktreePath;
    if (item.state !== 'ready' && !waitingForCapacity) {
      throw new Error(`todo #${id} is ${item.state}; only a ready todo can be dispatched now (use retry for a failed one)`);
    }
    // --now only reorders the queue; it never jumps a dependency nor a ceiling.
    const waiting = item.after.filter((depId) => queue.items.find((i) => i.id === depId)?.state !== 'approved');
    if (waiting.length) {
      throw new Error(`todo #${id} waits for ${waiting.map((n) => `#${n}`).join(', ')} to be approved; --now chỉ xét trước hàng đợi`);
    }
    const capacity = capacityContext(home, options, log);
    const admission = admissionFor(capacity, queue, item);
    if (!admission.ok) {
      if (admission.reason === 'over-slot') {
        throw new Error(`todo #${id}: ${admission.detail}; --now chỉ xét trước hàng đợi, vẫn tôn trọng maxParallel (nâng maxParallel nếu thật sự cần)`);
      }
      queueAsWaiting(home, queue, item, admission, log);
      return item;
    }
    warnLegacyModelFields(home, item, log, 'runner');
    if (!resolveRunner(capacity.registry, item, queue).model) {
      const error = missingModelError(item.projects[0], ['runner.model (projects.yaml)', 'defaults.model']);
      item.state = 'failed';
      item.error = error;
      saveTodos(home, queue);
      throw new Error(`todo #${id}: ${error}`);
    }
    dispatchItem(queue, item, makeContext(home, options));
    log(`dispatched #${id} via --now`);
    return item;
  } finally {
    release();
  }
}

// ---------------------------------------------------------------------------
// telling the chat that queued a todo what happened

/** What one `openmausbot send` reported; a failure is logged, never fatal. */
export type NotifyResult = { ok: true } | { ok: false; error: string };

/** Test seam: the pass calls this instead of spawning the chat CLI. */
export type Notify = (thread: string, text: string, sendId: string) => NotifyResult;

export const NOTIFY_TIMEOUT_MS = 60_000;
/** `openmausbot send --send-id` accepts 16-80 of these letters, digits, `-` and `_`. */
export const SEND_ID_PATTERN = /^[A-Za-z0-9_-]{16,80}$/;
const SEND_ID_PREFIX = 'intec-todo-';
const SEND_ID_MAX = 80;
const SEND_ID_JOIN = '_';
const SEND_ID_HASH_CHARS = 16;
const NOTIFY_ERROR_MAX = 200;
const NOTIFY_QUESTION_MAX = 500;
/** Ends that mean the work did not succeed; a person has to look at them. */
const NOTIFY_FAILED_STATES: readonly TodoState[] = ['failed', 'cancelled', 'blocked'];

/** One reportable change, rendered but not yet sent. */
export interface TodoNotification {
  item: TodoItem;
  thread: string;
  /** Stable event key, so a later pass never reports the same change again. */
  key: string;
  line: string;
}

function shorten(value: string, max: number): string {
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function shortHash(value: string, chars = 8): string {
  return createHash('sha1').update(value).digest('hex').slice(0, chars);
}

/**
 * `done#<n>` / `failed#<n>` / `ask#<n>:<hash>` / `review-agreed#<attempt>`; `<n>` counts
 * follow-ups, so work handed to a finished worker by `todo send` reports its next ending too.
 */
type NotifyKind = 'done' | 'failed' | 'ask' | 'review-agreed' | 'review-blocked';

function eventKey(item: TodoItem, kind: NotifyKind, question: string | null): string {
  if (kind === 'review-agreed' || kind === 'review-blocked') return `${kind}#${item.review?.attempt ?? 1}`;
  const round = item.followUps?.length ?? 0;
  return kind === 'ask' ? `ask#${round}:${shortHash(question ?? '')}` : `${kind}#${round}`;
}

/** Review enablement stays on the queue, so notifications read the same source as the dispatcher. */
function reviewEnabled(item: TodoItem, queue: Pick<TodoQueue, 'defaults'>): boolean {
  // One source of truth with the dispatcher: the queue master switch also silences `done` news.
  return resolveReview(item, queue).enabled;
}

function doneLine(item: TodoItem): string {
  const branch = item.branch ? ` · branch ${item.branch}` : '';
  const worktree = item.worktreePath ? ` · worktree ${item.worktreePath}` : '';
  return `#${item.id} done · ${item.projects.join(',')}${branch}${worktree}`;
}

function failedLine(item: TodoItem): string {
  const why = item.error ? `: ${shorten(item.error, NOTIFY_ERROR_MAX)}` : '';
  return `#${item.id} ${item.state}${why}`;
}

function askLine(item: TodoItem): string {
  return `#${item.id} cần trả lời: "${shorten(item.question ?? '', NOTIFY_QUESTION_MAX)}"`;
}

function reviewAgreedLine(item: TodoItem): string {
  const branch = item.branch ? ` · branch ${item.branch}` : '';
  const worktree = item.worktreePath ? ` · worktree ${item.worktreePath}` : '';
  return `#${item.id} review agreed · ${item.projects.join(',')}${branch}${worktree}`;
}

function reviewBlockedLine(item: TodoItem): string {
  const why = item.review?.error ? `: ${shorten(item.review.error, NOTIFY_ERROR_MAX)}` : '';
  return `#${item.id} review blocked · ${item.projects.join(',')}${why}`;
}

/**
 * Events this pass would report; nothing is remembered until a send succeeds.
 *
 * With review enabled, `done` is not news yet: the message waits for `agreed` or `blocked`, so a
 * chat never sees "done" for work that a reviewer is about to reject.
 */
export function pendingNotifications(queue: TodoQueue): TodoNotification[] {
  const out: TodoNotification[] = [];
  for (const item of queue.items) {
    // The thread is resolved now, so a new `defaults.notifyThread` reaches an old todo too.
    const thread = normalizeOptional(item.notifyThread) ?? normalizeOptional(queue.defaults?.notifyThread);
    if (!thread) continue;
    const reported = new Set(item.notified ?? []);
    const add = (kind: NotifyKind, line: string): void => {
      const key = eventKey(item, kind, kind === 'ask' ? item.question ?? null : null);
      if (reported.has(key)) return;
      // A gave-up event stays unsent until the attempt (or the thread) changes; a record written
      // before the key existed keeps the old behaviour of stopping every event of that todo.
      if (item.notifyGaveUp && (item.notifyGaveUpKey === undefined
        || item.notifyGaveUpKey === `${thread}|${key}`)) return;
      out.push({ item, thread, key, line });
    };
    if (item.state === 'done') {
      if (!reviewEnabled(item, queue)) {
        add('done', doneLine(item));
        continue;
      }
      // `queued`/`running` mean the news is not final yet; a failed review reports its own line.
      if (item.review?.state === 'agreed') add('review-agreed', reviewAgreedLine(item));
      else if (item.review?.state === 'blocked') add('review-blocked', reviewBlockedLine(item));
      continue;
    }
    if (NOTIFY_FAILED_STATES.includes(item.state)) add('failed', failedLine(item));
    else if (item.state === 'running' && item.needsInput && item.question) add('ask', askLine(item));
  }
  return out;
}

/** The notification kind of one event, read from its key — never from the todo state. */
function notifyKindOf(event: TodoNotification): string {
  const prefix = /^([a-z-]+)#/.exec(event.key)?.[1];
  const kinds: readonly string[] = ['done', 'failed', 'ask', 'review-agreed', 'review-blocked'];
  return (prefix && kinds.includes(prefix)) ? prefix : event.item.state;
}

/**
 * Cap the rendered footer at `NOTIFY_PROMPT_MAX_CHARS` with an ellipsis. The cut never lands
 * inside a `{placeholder}` (a dangling `{` is dropped with its token) and never drops the
 * built-in default's "do not approve/merge" clause when the text carries it.
 */
function capNotifyPrompt(text: string): string {
  if (text.length <= NOTIFY_PROMPT_MAX_CHARS) return text;
  const clause = 'KHÔNG approve/merge';
  let head = text.slice(0, NOTIFY_PROMPT_MAX_CHARS - 1);
  const open = head.lastIndexOf('{');
  if (open > head.lastIndexOf('}')) head = head.slice(0, open);
  head = head.trimEnd();
  if (text.includes(clause) && !head.includes(clause)) {
    head = `${head.slice(0, NOTIFY_PROMPT_MAX_CHARS - 1 - clause.length - 1).trimEnd()} ${clause}`;
  }
  return `${head}…`;
}

/**
 * Render the one-line prompt for one batch. `{event}`/`{state}` are the notification kind, so a
 * `done` todo whose review blocked renders `review-blocked`, never `done`. One pass only: values
 * inserted are never re-scanned, unknown `{tokens}` stay literal, and per-todo values of a merged
 * message join with `, ` (empty ones dropped). `{ids}` renders `#1,#2`.
 */
function renderNotifyPrompt(events: TodoNotification[], prompt: string | null | undefined): string {
  const template = notifyPromptTemplate(prompt);
  const rows = events.map((event) => {
    const kind = notifyKindOf(event);
    return {
      event: kind,
      state: kind,
      project: event.item.projects.join(','),
      name: event.item.name,
      branch: event.item.branch ?? '',
      worktree: event.item.worktreePath ?? '',
    };
  });
  const joined = (field: keyof (typeof rows)[number]): string =>
    rows.map((row) => row[field]).filter(Boolean).join(', ');
  const values: Record<string, string> = {
    ids: events.map((event) => `#${event.item.id}`).join(','),
    count: String(events.length),
    event: joined('event'),
    state: joined('state'),
    project: joined('project'),
    name: joined('name'),
    branch: joined('branch'),
    worktree: joined('worktree'),
    // A batch is one thread by construction, so the thread renders once, not once per todo.
    thread: events[0]?.thread ?? '',
  };
  const rendered = template.replace(/\{([^{}]+)\}/g, (whole, token: string) =>
    (Object.prototype.hasOwnProperty.call(values, token) ? values[token] : whole));
  return capNotifyPrompt(rendered);
}

/** One message per thread: the first line carries the header, the rest are plain events. */
export function buildNotificationText(events: TodoNotification[], notifyPrompt?: string | null): string {
  return [
    `[intec todo] ${events[0].line}`,
    ...events.slice(1).map((e) => e.line),
    renderNotifyPrompt(events, notifyPrompt),
  ].join('\n');
}

/**
 * One id for the whole message, so a retry never posts twice. It reads as
 * `intec-todo-<id>-<kind>-r<round>` (plus `-<question hash>` for `ask`) and joins several
 * events with `_`; past 80 characters the joined keys are hashed instead. Deterministic, and
 * every branch stays inside the `openmausbot send --send-id` charset.
 */
export function notificationSendId(events: TodoNotification[]): string {
  const parts = events
    .map((event) => ({ id: event.item.id, part: eventSendIdPart(event) }))
    .sort((a, b) => (a.id - b.id) || a.part.localeCompare(b.part))
    .map((entry) => entry.part);
  const joined = parts.join(SEND_ID_JOIN);
  return joined.length + SEND_ID_PREFIX.length > SEND_ID_MAX
    ? `${SEND_ID_PREFIX}${shortHash(joined, SEND_ID_HASH_CHARS)}`
    : `${SEND_ID_PREFIX}${joined}`;
}

/** `22-done-r0` / `22-ask-r0-<hash6>` / `22-review-agreed-a2`; deterministic per event. */
function eventSendIdPart(event: TodoNotification): string {
  const review = /^review-(agreed|blocked)#(\d+)$/.exec(event.key);
  if (review) return `${event.item.id}-review-${review[1]}-a${review[2]}`;
  const match = /^(done|failed|ask)#(\d+)(?::([0-9a-f]+))?$/.exec(event.key);
  if (!match) return `${event.item.id}-event-${shortHash(event.key, 6)}`;
  const [, kind, round, questionHash] = match;
  const tail = kind === 'ask' ? `-${(questionHash ?? shortHash('')).slice(0, 6)}` : '';
  return `${event.item.id}-${kind}-r${round}${tail}`;
}

/** A known-good id for `intec todo notify-test`; derived from the thread, never from time. */
export function notifyTestSendId(thread: string): string {
  return `${SEND_ID_PREFIX}notifytest-${shortHash(thread, 8)}`;
}

function isExecutableFile(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The chat CLI is a `#!/usr/bin/env node` script and `intec web` runs without a PATH, so
 * the env var wins, then PATH, then the default global install under this home.
 */
export function resolveNotifyExecutable(home: string): string | null {
  const explicit = normalizeOptional(process.env.OPENMAUSBOT_CLI_COMMAND);
  if (explicit) {
    const found = path.isAbsolute(explicit) ? explicit : findOnPath(explicit);
    if (found) return found;
  }
  const onPath = findOnPath('openmausbot');
  if (onPath) return onPath;
  const global = path.join(home, '.npm-global', 'bin', 'openmausbot');
  return isExecutableFile(global) ? global : null;
}

/** The CLI needs node; a service PATH does not always carry the running one. */
function notifyEnv(): NodeJS.ProcessEnv {
  return { ...process.env, PATH: [path.dirname(process.execPath), process.env.PATH ?? ''].join(path.delimiter) };
}

/** stderr/stdout arrive as a string or a buffer depending on the spawn options. */
function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf-8');
  return '';
}

/** The CLI's own reason, without the exec wrapper's echoed command line and message text. */
function notifyErrorText(e: unknown): string {
  const o = (e && typeof e === 'object' ? e : {}) as { stderr?: unknown; stdout?: unknown; message?: unknown; status?: unknown };
  for (const key of ['stderr', 'stdout'] as const) {
    const line = textOf(o[key]).split('\n').map((l) => l.trim()).find(Boolean);
    if (line) return line;
  }
  const message = typeof o.message === 'string' ? o.message : String(e);
  // `Command failed: <cmd>` carries the message body and send id, so it says nothing repeatable.
  const reason = message.split('\n').map((l) => l.trim()).filter(Boolean).find((l) => !l.startsWith('Command failed:'));
  if (reason) return reason;
  return `openmausbot send failed${typeof o.status === 'number' ? ` (exit ${o.status})` : ''}`;
}

/** One chat message; a missing CLI or a failed send comes back as a result, never as a throw. */
export function sendChatMessage(home: string, thread: string, text: string, sendId: string): NotifyResult {
  const cmd = resolveNotifyExecutable(home);
  if (!cmd) {
    return { ok: false, error: 'openmausbot not found (set OPENMAUSBOT_CLI_COMMAND or put it on PATH)' };
  }
  try {
    execFileSync(cmd, ['send', '--thread', thread, '--text', text, '--send-id', sendId], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: NOTIFY_TIMEOUT_MS,
      env: notifyEnv(),
    });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: shorten(notifyErrorText(e), 300) };
  }
}

/** What `intec todo notify-test` found; nothing is ever sent for real. */
export interface NotifyProbe {
  ok: boolean;
  cli: string | null;
  sendId: string;
  output: string;
}

/** Runs `openmausbot send --dry-run` with an id built the same way a real report builds it. */
export function probeNotifyThread(home: string, thread: string): NotifyProbe {
  const cli = resolveNotifyExecutable(home);
  const sendId = notifyTestSendId(thread);
  if (!cli) {
    return {
      ok: false,
      cli: null,
      sendId,
      output: 'openmausbot not found (set OPENMAUSBOT_CLI_COMMAND or put it on PATH)',
    };
  }
  const text = '[intec todo] notify test — no message is sent';
  try {
    const output = execFileSync(
      cli,
      ['send', '--thread', thread, '--text', text, '--send-id', sendId, '--dry-run'],
      { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: NOTIFY_TIMEOUT_MS, env: notifyEnv() },
    );
    return { ok: true, cli, sendId, output: output.trim() };
  } catch (e) {
    return { ok: false, cli, sendId, output: shorten(errorText(e), 500) };
  }
}

/**
 * Marks the reported events as sent, clears the last error, and stamps the send time.
 * The message already left, so a busy queue is waited out instead of losing that fact.
 */
function recordNotified(home: string, events: TodoNotification[], nowIso: string, log: (line: string) => void): void {
  withLockRetry(home, () => {
    const queue = loadTodos(home);
    let changed = false;
    for (const event of events) {
      const item = queue.items.find((i) => i.id === event.item.id);
      if (!item) continue;
      const keys = new Set(item.notified ?? []);
      if (!keys.has(event.key)) {
        keys.add(event.key);
        item.notified = [...keys];
        changed = true;
      }
      item.notifyError = undefined;
      item.notifyAttempts = undefined;
      item.notifyGaveUp = undefined;
      item.lastNotifyAt = nowIso;
      changed = true;
    }
    if (changed) saveTodos(home, queue);
  }, log);
}

/**
 * Remembers a failed send on every item it covered, so `todo list` and the web drawer show it.
 * Returns whether the error text is new, plus whether the item just reached the retry cap; the
 * caller logs only then, so a broken notify path does not print the same line every 90s pass.
 */
function recordNotifyFailure(
  home: string,
  events: TodoNotification[],
  error: string,
  nowIso: string,
  log: (line: string) => void,
): { log: boolean; attempts: number; gaveUp: boolean } {
  const text = shorten(error, NOTIFY_ERROR_MAX);
  return withLockRetry(home, () => {
    const queue = loadTodos(home);
    const maxAttempts = resolveNotifyMaxAttempts(queue);
    let log = false;
    let attempts = 0;
    let gaveUp = false;
    for (const event of events) {
      const item = queue.items.find((i) => i.id === event.item.id);
      if (!item) continue;
      const previous = item.notifyError ?? null;
      const tag = `${event.thread}|${event.key}`;
      // A new attempt or a new thread is a new message: its retry budget starts over, otherwise
      // the cap reached by the previous one would swallow it on the very first failure.
      const rearmed = item.notifyGaveUp !== undefined && item.notifyGaveUpKey !== undefined
        && item.notifyGaveUpKey !== tag;
      if (rearmed) {
        item.notifyGaveUp = undefined;
        item.notifyGaveUpKey = undefined;
      }
      const next = rearmed ? 1 : (item.notifyAttempts ?? 0) + 1;
      item.notifyError = text;
      item.notifyAttempts = next;
      item.lastNotifyAt = nowIso;
      attempts = Math.max(attempts, next);
      if (previous !== text || next === 1) log = true;
      if (next >= maxAttempts && item.notifyGaveUp === undefined) {
        item.notifyGaveUp = nowIso;
        item.notifyGaveUpKey = tag;
        gaveUp = true;
      }
    }
    saveTodos(home, queue);
    return { log, attempts, gaveUp };
  }, log);
}

/**
 * Rendered texts kept in this process, keyed by home + thread + send id: a retry after a failed
 * send reuses the exact bytes even if `defaults.notifyPrompt` changed in between. A fresh
 * process re-renders, where the send id still dedupes a copy that actually landed.
 */
const renderedNotifyTexts = new Map<string, string>();

/** One message per thread, then one short lock to remember what went out or what broke. */
function notifyThreads(
  home: string,
  pending: TodoNotification[],
  options: RunOptions,
  log: (line: string) => void,
  nowIso: string,
  notifyPrompt?: string,
): void {
  if (pending.length === 0) return;
  const notify = options.notify ?? ((thread, text, sendId) => sendChatMessage(home, thread, text, sendId));
  const threads = new Map<string, TodoNotification[]>();
  for (const event of pending) threads.set(event.thread, [...(threads.get(event.thread) ?? []), event]);
  const sentByThread = new Map<string, TodoNotification[]>();
  for (const [thread, events] of threads) {
    const sendId = notificationSendId(events);
    const cacheKey = `${home}\n${thread}\n${sendId}`;
    let text = renderedNotifyTexts.get(cacheKey);
    if (text === undefined) {
      text = buildNotificationText(events, notifyPrompt);
      renderedNotifyTexts.set(cacheKey, text);
    }
    const result = notify(thread, text, sendId);
    if (result.ok) {
      renderedNotifyTexts.delete(cacheKey);
      sentByThread.set(thread, events);
      continue;
    }
    let firstAttempt = true;
    let attempts = 0;
    let gaveUp = false;
    try {
      const recorded = recordNotifyFailure(home, events, result.error, nowIso, log);
      firstAttempt = recorded.attempts <= 1;
      attempts = recorded.attempts;
      gaveUp = recorded.gaveUp;
      if (!recorded.log && !gaveUp) continue;
    } catch (e) {
      // Another pass holds the queue; still say it failed rather than swallow the only clue.
      log(`could not record the notify failure for ${thread}: ${errorText(e)} — the next pass tries again`);
    }
    const suffix = firstAttempt || attempts <= 1 ? '' : ` (attempt ${attempts})`;
    if (gaveUp) {
      // One line per event: the queue stops calling the chat CLI until a person looks.
      log(`could not notify ${thread}${suffix}: ${result.error} — gave up after ${attempts} attempt(s);`
        + ` the queue will not send this event again (intec todo show ${events.map((e) => `#${e.item.id}`).join(', ')})`);
      continue;
    }
    log(`could not notify ${thread}: ${result.error}${suffix} — the next pass sends it again`);
  }
  const sent = [...sentByThread.values()].flat();
  if (sent.length === 0) return;
  try {
    recordNotified(home, sent, nowIso, log);
    for (const [thread, events] of sentByThread) {
      log(`notified ${events.map((e) => `#${e.item.id}`).join(', ')} -> ${thread}`);
    }
  } catch (e) {
    // The message left but the queue could not record it; say so, because the next pass sends it
    // again (the same send id keeps the bot from posting twice).
    log(`notified ${sent.map((s) => `#${s.item.id}`).join(', ')} but could not record it`
      + ` — the next pass sends it again: ${errorText(e)}`);
  }
}

// ---------------------------------------------------------------------------
// waiting for completion

/** States a waiter treats as success: the agent finished, or the work is already approved. */
export const WAIT_SUCCESS_STATES: readonly TodoState[] = ['done', 'approved'];
/** States a waiter treats as an end without success; none of them moves on by itself. */
export const WAIT_FAILURE_STATES: readonly TodoState[] = ['failed', 'cancelled', 'blocked'];
export const DEFAULT_WAIT_INTERVAL_MS = 15_000;

/**
 * A `run` pass without dispatching: syncs running items with `orca agent list` and blocks
 * dependents of failed items, so a waiter sees `done` without waiting for the 90s web pass.
 * Returns null when there is no queue file or another command holds the lock (that holder
 * reconciles the queue itself).
 */
export function reconcileQueue(home: string, options: RunOptions = {}): RunReport | null {
  if (!fs.existsSync(todosPath(home))) return null;
  const log = options.log ?? (() => {});
  let release: () => void;
  try {
    release = acquireLock(home);
  } catch (e) {
    if (e instanceof Error && e.message.startsWith('another ')) return null;
    throw e;
  }
  try {
    const queue = loadTodos(home);
    const before = JSON.stringify(queue.items);
    const report: RunReport = {
      maxParallel: queue.maxParallel, active: 0, completed: [], interrupted: [], blocked: [], dispatched: [],
    };
    const finish = finishContext(home, options, log);
    clearStaleVerifyMarkers(home, queue, finish.verifyOf, (options.now ?? Date.now)(), log);
    reconcileRunning(
      queue, options.cmd ?? orcaCommand(), options.run ?? execOrca,
      report, (options.now ?? Date.now)(), finish,
    );
    blockDependents(queue, report);
    report.active = countActive(queue.items);
    // A waiter checks every few seconds; rewrite the queue only when a state actually moved.
    if (JSON.stringify(queue.items) !== before) saveTodos(home, queue);
    return report;
  } finally {
    release();
  }
}

export type WaitOutcome = 'done' | 'failed' | 'needs-input' | 'timeout';

export interface WaitOptions extends RunOptions {
  /** Give up after this long; absent or 0 waits without a limit. */
  timeoutMs?: number;
  /** Keep waiting while an agent waits for a person, instead of returning `needs-input`. */
  ignoreInput?: boolean;
  /** Pause between checks (default 15s). */
  intervalMs?: number;
  /** Called once per todo whenever its state differs from the last check (and on the first one). */
  onChange?: (item: TodoItem, previous: TodoState | null) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface WaitResult {
  outcome: WaitOutcome;
  items: TodoItem[];
}

/**
 * Blocks until every id is done/approved, any id ends failed/cancelled/blocked, an agent
 * stops for a person (unless `ignoreInput`), or the timeout passes. It never dispatches: a `ready` todo still waits for `intec web` or `intec todo run`.
 * A request still waiting for a slot is not done work yet, so it keeps the wait open.
 * An Orca error during a check is logged and the wait goes on.
 */
export async function waitForTodos(home: string, ids: number[], options: WaitOptions = {}): Promise<WaitResult> {
  const targets = [...new Set(ids)];
  if (targets.length === 0) throw new Error('intec todo wait needs at least one todo id');
  const log = options.log ?? (() => {});
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const interval = Math.max(1, options.intervalMs ?? DEFAULT_WAIT_INTERVAL_MS);
  const deadline = options.timeoutMs && options.timeoutMs > 0 ? now() + options.timeoutMs : null;
  const last = new Map<number, TodoState>();
  for (;;) {
    try {
      reconcileQueue(home, options);
    } catch (e) {
      log(`could not sync with Orca: ${errorText(e)}; waiting`);
    }
    const queue = loadTodos(home);
    const items = targets.map((id) => requireTodo(queue, id));
    for (const item of items) {
      const previous = last.get(item.id) ?? null;
      if (previous !== item.state) {
        options.onChange?.(item, previous);
        last.set(item.id, item.state);
      }
    }
    if (items.some((i) => WAIT_FAILURE_STATES.includes(i.state))) return { outcome: 'failed', items };
    if (!options.ignoreInput && items.some((i) => i.state === 'running' && i.needsInput)) {
      return { outcome: 'needs-input', items };
    }
    if (items.every((i) => WAIT_SUCCESS_STATES.includes(i.state) && !i.pendingSend)) return { outcome: 'done', items };
    if (deadline !== null && now() >= deadline) return { outcome: 'timeout', items };
    await sleep(deadline === null ? interval : Math.min(interval, Math.max(0, deadline - now())));
  }
}

// ---------------------------------------------------------------------------
// answering an agent that waits for a person

/** Running todos whose agent waits for a person, after a reconcile pass when the lock is free. */
export function todosNeedingInput(home: string, options: RunOptions = {}): TodoItem[] {
  const log = options.log ?? (() => {});
  try {
    reconcileQueue(home, options);
  } catch (e) {
    log(`could not sync with Orca: ${errorText(e)}; showing the last known state`);
  }
  return loadTodos(home).items.filter((i) => i.state === 'running' && i.needsInput);
}

interface TerminalRow {
  handle?: unknown;
  connected?: unknown;
  writable?: unknown;
  agentIdentity?: unknown;
}

/** Live, writable terminals in the todo's main worktree; a closed or read-only one is skipped. */
function liveTerminals(item: TodoItem, cmd: string, run: OrcaRun): TerminalRow[] {
  if (!item.worktreePath) throw new Error(`todo #${item.id} has no worktree yet`);
  let out: string;
  try {
    out = run(cmd, ['terminal', 'list', '--worktree', `path:${item.worktreePath}`, '--json']);
  } catch (e) {
    throw new Error(`cannot list Orca terminals for todo #${item.id}: ${errorText(e)}`);
  }
  const parsed = asRecord(JSON.parse(out), 'orca terminal list output');
  if (parsed.ok === false) throw new Error(errorMessageOf(parsed));
  const rows = obj(parsed.result).terminals;
  return (Array.isArray(rows) ? rows as TerminalRow[] : [])
    .filter((t) => typeof t.handle === 'string' && t.connected !== false && t.writable !== false);
}

/** The live terminals that prove they run the todo's own agent; a plain shell never matches. */
function ownAgentTerminals(item: TodoItem, cmd: string, run: OrcaRun): string[] {
  const reviewer = reviewerHandles(item);
  return liveTerminals(item, cmd, run)
    .filter((t) => !reviewer.includes(t.handle as string))
    .filter((t) => t.agentIdentity === item.agent)
    .map((t) => t.handle as string);
}

/**
 * Terminals the review already claimed. A reviewer opens a terminal of the same agent in the same
 * worktree, so every handle it ever used must never be mistaken for the worker, whether or not the
 * review was reused; a record written before the list existed names only one.
 */
function reviewerHandles(item: TodoItem): string[] {
  const review = item.review;
  if (!review) return [];
  return [...new Set([
    ...(review.reviewerTerminals ?? []),
    ...(review.reviewerTerminal ? [review.reviewerTerminal] : []),
  ].filter((handle): handle is string => typeof handle === 'string' && handle.length > 0))];
}

/** The live, writable terminal of the todo's agent in its main worktree. */
export function findAgentTerminal(item: TodoItem, cmd = orcaCommand(), run: OrcaRun = execOrca): string {
  const reviewer = reviewerHandles(item);
  const live = liveTerminals(item, cmd, run).filter((row) => !reviewer.includes(row.handle as string));
  const own = live.filter((t) => t.agentIdentity === item.agent);
  let pick: TerminalRow | null = null;
  if (own.length === 1) pick = own[0];
  else if (own.length === 0 && live.length === 1) pick = live[0];
  if (!pick) {
    const count = own.length || live.length;
    throw new Error(live.length === 0
      ? `todo #${item.id}: no live terminal in ${item.worktreePath}; open the workspace in Orca first`
      : `todo #${item.id}: ${count} terminals in ${item.worktreePath} could be the agent; answer it in Orca`);
  }
  return pick.handle as string;
}

/** Types text into a terminal and submits it, as a person at the keyboard would. */
function typeInto(
  item: TodoItem,
  terminal: string,
  text: string,
  cmd: string,
  run: OrcaRun,
  what = 'the answer',
): void {
  let out: string;
  try {
    out = run(cmd, ['terminal', 'send', '--terminal', terminal, '--text', text, '--enter', '--wait-submit', '10', '--json']);
  } catch (e) {
    throw new Error(`could not send ${what} to todo #${item.id}: ${errorText(e)}`);
  }
  if (!out.trim()) return;
  const parsed = asRecord(JSON.parse(out), 'orca terminal send output');
  if (parsed.ok === false) throw new Error(`could not send ${what} to todo #${item.id}: ${errorMessageOf(parsed)}`);
}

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

/** `done` always qualifies; a `failed` todo only when it still has the worktree to continue in. */
function assertSendable(item: TodoItem): void {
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

/** A new attempt is unverified work: the old conclusion must never make it `done` (R8). */
function clearVerifyResult(item: TodoItem): void {
  item.verify = undefined;
  item.verifySlot = undefined;
  item.verifyOut = undefined;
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
function deliverSend(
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

/** Expands a brief-file argument; `-` reads stdin. */
export function readBriefFile(home: string, file: string): string {
  return file === '-' ? fs.readFileSync(0, 'utf-8') : fs.readFileSync(expandHome(file, home), 'utf-8');
}

// ---------------------------------------------------------------------------
// two-session review: the worker (main) and a reviewer exchange mail in one worktree

/** One review at a time per todo, without holding the queue lock while Orca works. */
export function reviewLockPath(home: string, id: number): string {
  return path.join(home, '.config', 'intec', `review-${id}.lock`);
}

const REVIEW_MAIL_OPEN = '<intec-mail';
const REVIEW_MAIL_CLOSE = '</intec-mail>';

/**
 * The block an agent is asked to copy. The nonce stays a literal placeholder here: the prompt is
 * echoed by the terminal it was typed into, and an echo must never be readable as an answer.
 */
const REVIEW_MAIL_SHAPE = `${REVIEW_MAIL_OPEN} nonce="<nonce>" kind="findings" blocking="2">`;

/** The line intec types before each request; terminal reads start after it. */
function reviewMarker(round: number, nonce: string): string {
  return `[intec-review vòng ${round} nonce ${nonce}]`;
}

/** The one shape intec parses out of an agent reply, so a conversation never has to be guessed. */
function reviewMailProtocol(nonce: string | undefined): string {
  return [
    ...(nonce
      ? [`Nonce của lượt này là ${nonce}. Mỗi khối mail phải mang nonce="${nonce}" (thay cho <nonce>).`]
      : []),
    'Cách trả lời (bắt buộc): mỗi lượt bạn phải kết thúc bằng đúng MỘT khối mail cho intec, không thêm khối thứ hai:',
    '',
    REVIEW_MAIL_SHAPE,
    'Tóm tắt ≤1000 ký tự: điểm chặn, kèm file/dòng.',
    REVIEW_MAIL_CLOSE,
    '',
    '- kind="findings": còn điểm phải sửa; blocking là số điểm chặn (0 nếu không còn điểm chặn).',
    '- kind="verdict": kết luận cuối; nội dung bắt đầu bằng "pass" hoặc "fail".',
    'Chỉ một khối mỗi lượt, rồi dừng và chờ tin tiếp theo của intec. Không tự sửa file.',
  ].join('\n');
}

/** The instruction line that tells a party which nonce its next block has to carry. */
function nonceNote(nonce: string): string {
  return `Nonce của lượt này là ${nonce}: khối trả lời phải mang nonce="${nonce}".`;
}

const REVIEW_ONLY_NOTE = [
  'Bạn là reviewer thứ hai trong CÙNG worktree với worker. Chế độ chỉ đọc:',
  '- KHÔNG sửa, tạo hay xoá file; KHÔNG commit, push, đổi branch, không cài dependency.',
  '- Được đọc code, đọc git log/diff, chạy build/test chỉ đọc nếu cần.',
  '- Chỉ đọc trong repo: src/, tests/, plans/ và docs/; KHÔNG ls/cat/grep trong node_modules, dist,',
  '  build, .next hay coverage — guard của pi chặn những đường dẫn đó và làm hỏng cả lượt.',
  '- Cần API của một dependency thì dùng git diff / git show, hoặc đọc file trong src/,',
  '  không mở node_modules.',
  '- Không hỏi lại người: nếu thiếu thông tin, ghi vào findings.',
].join('\n');

/** Only the lead lines of the diff are quoted: the reviewer reads the rest itself. */
export function buildReviewPrompt(
  item: TodoItem,
  config: ResolvedReview,
  nonce?: string,
  attempt?: number,
): string {
  // The marker lets each session state its role from its own prompt text, without guessing.
  const role = attempt === undefined
    ? '[intec role=reviewer]'
    : `[intec role=reviewer todo=${item.id} attempt=${attempt}]`;
  // A resumed attempt gets the earlier findings, clearly labelled as history, never as a conclusion.
  const history = attempt !== undefined && attempt > 1 ? reviewHistorySection(item.review?.messages ?? []) : '';
  return [
    '/ak-cook', '',
    role, '',
    ...(nonce ? [reviewMarker(1, nonce), ''] : []),
    REVIEW_ONLY_NOTE, '',
    `Review thay đổi của worker cho todo #${item.id} (${item.name}).`,
    `Worktree: ${item.worktreePath ?? '(không có)'}`,
    `Branch của worker: ${item.branch ?? '(không rõ)'}`,
    'Đọc diff bằng: git fetch origin && git diff origin/dev...HEAD (đổi base nếu brief nói khác).',
    'Đọc thêm handoff/báo cáo trong plans/reports/ và brief gốc dưới đây.',
    '',
    `Số vòng tối đa: ${config.rounds}.`,
    '',
    'Brief gốc:',
    item.brief.trim(),
    '',
    ...(history ? [history, ''] : []),
    reviewMailProtocol(nonce),
  ].join('\n');
}

/**
 * Earlier mail quoted into a resumed review prompt. The budget stays small on purpose: the head of
 * each mail is kept intact and only the body is cut, so the reviewer can tell what was already
 * reported without treating a blocked attempt as the current verdict. Old nonces are hidden, and
 * the live nonce is printed only after this section.
 */
export function reviewHistorySection(mails: readonly TodoMail[], budget = REVIEW_HISTORY_BUDGET): string {
  if (mails.length === 0) return '';
  const head = [
    'Lịch sử từ các attempt trước (attempt trước đã `blocked` — chỉ để đối chiếu ngữ cảnh, KHÔNG coi là kết luận hiện tại; hãy tự kiểm tra lại worktree).',
    'Không dùng lại nonce nào trong lịch sử: chỉ nonce của lượt hiện tại (in ở cuối prompt) mới hợp lệ.',
  ].join('\n');
  const entries: string[] = [];
  // The budget covers the whole section, header included; the head of each mail is never cut.
  // `used` mirrors the rendered length: header, blank line, then one newline before each entry.
  let used = head.length + 2;
  // Newest first, so a tight budget keeps what the resumed reviewer most needs to know.
  for (let i = mails.length - 1; i >= 0; i--) {
    const mail = mails[i];
    const blocking = mail.blocking === undefined ? '' : ` (blocking=${mail.blocking})`;
    const label = `${mail.at} ${mail.from} ${mail.kind}${blocking}: `;
    const body = mail.text.replace(/nonce\s*=\s*"[^"]*"/g, 'nonce="[…đã ẩn…]"').replace(/\s+/g, ' ').trim();
    const separator = entries.length > 0 ? 1 : 0;
    const room = budget - used - separator - label.length;
    // Not even this mail's header fits: skip it, so a header is never the part that is cut.
    if (room < 0) continue;
    const kept = body.length <= room ? body : `${body.slice(0, Math.max(0, room - 1))}…`;
    entries.push(`${label}${kept}`);
    used += separator + label.length + kept.length;
  }
  if (entries.length === 0) return head;
  return [head, '', ...entries.reverse()].join('\n');
}

/** Asked of the reviewer from round 2 on, and whenever an existing reviewer is reused. */
export function buildReviewRequest(item: TodoItem, config: ResolvedReview, round: number, nonce?: string): string {
  return [
    ...(nonce ? [reviewMarker(round, nonce), nonceNote(nonce)] : []),
    `[review vòng ${round}/${config.rounds}] Kiểm lại worktree ${item.worktreePath ?? ''} (git diff origin/dev...HEAD).`,
    'Trả lời bằng đúng một khối mail như hướng dẫn: findings (kèm blocking) hoặc verdict pass/fail.',
  ].join('\n');
}

/** Findings forwarded to the worker; the worker answers with one mail block of its own. */
export function buildWorkerRequest(mail: ParsedMail, round: number, rounds: number, nonce?: string): string {
  const blocking = mail.blocking === undefined ? '' : ` (${mail.blocking} điểm chặn)`;
  return [
    ...(nonce ? [reviewMarker(round, nonce), nonceNote(nonce)] : []),
    `[review vòng ${round}/${rounds}] Reviewer gửi ${mail.kind}${blocking}:`,
    mail.text,
    '',
    'Sửa ngay trong worktree này nếu cần (không đổi branch, không push), rồi trả lời bằng đúng MỘT khối:',
    `${REVIEW_MAIL_OPEN} nonce="<nonce>" kind="fix">`,
    'Đã sửa gì, hoặc vì sao không cần sửa.',
    REVIEW_MAIL_CLOSE,
    'Nếu không phải sửa gì, dùng kind="answer" thay cho kind="fix".',
  ].join('\n');
}

/** The worker's confirmation after the reviewer passed. */
export function buildWorkerAck(mail: ParsedMail, nonce?: string, round?: number): string {
  const head = nonce ? [nonceNote(nonce)] : [];
  if (nonce && round) head.unshift(reviewMarker(round, nonce));
  return [
    ...head,
    '[review kết luận] Reviewer đã verdict pass:',
    mail.text,
    '',
    'Xác nhận bằng đúng MỘT khối:',
    `${REVIEW_MAIL_OPEN} nonce="<nonce>" kind="answer">`,
    'Đồng ý với kết luận, không còn việc phải làm.',
    REVIEW_MAIL_CLOSE,
  ].join('\n');
}

export interface ParsedMail {
  kind: TodoMailKind;
  text: string;
  blocking?: number;
}

export interface ParseMailOptions {
  /** Accept only blocks carrying exactly this nonce; the live review passes its round nonce. */
  nonce?: string;
}

/**
 * Every mail block in the text, in order. A terminal repaints, so the same block can appear
 * more than once; callers take the last one. Without options every well-formed block matches,
 * which keeps mail already stored in the queue readable.
 */
export function parseMailBlocks(text: string, options: ParseMailOptions = {}): ParsedMail[] {
  const out: ParsedMail[] = [];
  let from = 0;
  for (;;) {
    const open = text.indexOf(REVIEW_MAIL_OPEN, from);
    if (open < 0) break;
    const attrsEnd = text.indexOf('>', open);
    if (attrsEnd < 0) break;
    const close = text.indexOf(REVIEW_MAIL_CLOSE, attrsEnd);
    if (close < 0) break;
    const attrs = text.slice(open + REVIEW_MAIL_OPEN.length, attrsEnd);
    const body = text.slice(attrsEnd + 1, close).trim().slice(0, REVIEW_TEXT_MAX);
    from = close + REVIEW_MAIL_CLOSE.length;
    if (options.nonce !== undefined && /nonce\s*=\s*"([^"]*)"/.exec(attrs)?.[1] !== options.nonce) continue;
    const kind = /kind\s*=\s*"([a-z]+)"/.exec(attrs)?.[1] as TodoMailKind | undefined;
    if (!kind || !TODO_MAIL_KINDS.includes(kind) || !body) continue;
    const blocking = Number(/blocking\s*=\s*"(\d+)"/.exec(attrs)?.[1] ?? Number.NaN);
    out.push({ kind, text: body, ...(Number.isInteger(blocking) && blocking >= 0 ? { blocking } : {}) });
  }
  return out;
}

function verdictPassed(mail: ParsedMail): boolean {
  return mail.kind === 'verdict' && /^pass\b/i.test(mail.text.trim());
}

/** Where one party's reply is read from, and how far that read already got. */
interface ReviewTarget {
  sessionId: string | null;
  terminal: string | null;
  /** Needed to find pi's own session file for this party's worktree. */
  home: string;
  worktreePath: string | null;
  /** Next terminal line cursor; transcript reads ignore it. */
  cursor: number | null;
  /** Mail blocks already seen in the transcript, so an old reply is never a new answer. */
  seen: number;
  /** Party's session file chosen for this party; sticky, so a read never hops between sessions. */
  jsonl?: string | null;
  /** Text intec typed into this party's terminal, which identifies its session file. */
  text?: string | null;
  /** Every needle typed for this party, so its file stays identified after a round changes the text. */
  needles?: string[];
  /** Mail blocks already seen in that session file. */
  jsonlSeen?: number;
  /** Channel and source of the last read, recorded so `todo show` can name them. */
  via?: ReviewVia;
  source?: string | null;
}

interface MailRead {
  text: string;
  state: string | null;
  via: ReviewVia;
  /** Transcript session id, pi session file, or terminal handle the text came from. */
  source: string | null;
  cursor: number | null;
  /** JSONL only: message entries in the tail; a higher count than the last poll is real progress. */
  progress?: number;
  /** JSONL only: fingerprint of the newest real activity, which is what renews a wait. */
  progressKey?: string | null;
  /** JSONL only: every parsed entry, so the turn after the current prompt can be examined. */
  messages?: PiSessionMessage[];
}

/**
 * One Orca read that may exit non-zero on purpose: Orca answers `agent_no_transcript` with JSON on
 * stdout and status 1, so a throwing run must still hand back what it printed.
 */
function runTolerant(cmd: string, args: string[], run: OrcaRun): { status: number; stdout: string } {
  try {
    return { status: 0, stdout: run(cmd, args) };
  } catch (e) {
    const captured = (e as { stdout?: unknown }).stdout;
    const stdout = typeof captured === 'string' && captured.trim() ? captured : errorText(e);
    const status = Number((e as { status?: unknown }).status);
    return { status: Number.isInteger(status) ? status : 1, stdout };
  }
}

/** Orca's JSON, even when a wrapper prepended its own line to it. */
function parseOrcaJson(out: string, where: string): Record<string, unknown> {
  const raw = out.trim();
  const candidates = [raw, raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      return asRecord(JSON.parse(candidate), where);
    } catch {
      // try the slice around the first and last brace
    }
  }
  throw new Error(`${where} is not JSON: ${shorten(raw.replace(/\s+/g, ' '), 200)}`);
}

/** `orca agent read`; null when Orca has no transcript for this agent (pi today). */
function readTranscriptMail(sessionId: string, cmd: string, run: OrcaRun): MailRead | null {
  const out = runTolerant(cmd, ['agent', 'read', sessionId, '--limit', String(REVIEW_TRANSCRIPT_LIMIT), '--json'], run);
  let parsed: Record<string, unknown>;
  try {
    parsed = parseOrcaJson(out.stdout, 'orca agent read output');
  } catch (e) {
    throw new Error(`cannot read agent ${sessionId} with "${cmd} agent read" (exit ${out.status}): ${errorText(e)}`);
  }
  if (parsed.ok === false) {
    const code = obj(parsed.error).code;
    if (code === 'agent_no_transcript') return null;
    const label = typeof code === 'string' && code ? ` (${code})` : '';
    throw new Error(`cannot read agent ${sessionId}: ${errorMessageOf(parsed)}${label}`);
  }
  const result = obj(parsed.result);
  const entries = Array.isArray(result.entries) ? result.entries : [];
  const text = entries
    .map((entry) => obj(entry))
    .filter((entry) => entry.role === 'assistant')
    .map((entry) => (typeof entry.text === 'string' ? entry.text : ''))
    .filter(Boolean)
    .join('\n');
  return { text, state: typeof result.state === 'string' ? result.state : null, via: 'transcript', source: sessionId, cursor: null };
}

/** `orca terminal read --cursor`, which is the only readable channel for a pi terminal. */
function readTerminalMail(terminal: string, cursor: number | null, cmd: string, run: OrcaRun): MailRead {
  const args = ['terminal', 'read', '--terminal', terminal, '--limit', String(REVIEW_TERMINAL_ROWS)];
  if (cursor !== null) args.push('--cursor', String(cursor));
  args.push('--json');
  let out: string;
  try {
    out = run(cmd, args);
  } catch (e) {
    throw new Error(`cannot read terminal ${terminal}: ${errorText(e)}`);
  }
  const parsed = asRecord(JSON.parse(out), 'orca terminal read output');
  if (parsed.ok === false) throw new Error(`cannot read terminal ${terminal}: ${errorMessageOf(parsed)}`);
  const term = obj(obj(parsed.result).terminal);
  const tail = Array.isArray(term.tail) ? term.tail.filter((line): line is string => typeof line === 'string') : [];
  const next = typeof term.nextCursor === 'number' ? term.nextCursor : cursor;
  return { text: tail.join('\n'), state: null, via: 'terminal', source: terminal, cursor: next };
}

/**
 * The assistant turns of the worktree's pi session, which is the only readable channel for an agent
 * Orca has no transcript for. Null when pi never ran there, so the terminal stays the fallback.
 */
/**
 * The assistant turns of the worktree's pi session, which is the only readable channel for an agent
 * Orca has no transcript for. Null when no session file of this party is identified yet, so the
 * terminal stays the fallback instead of the other party's file being read by mistake.
 */
function readPiJsonlMail(target: ReviewTarget, peers: readonly ReviewTarget[] = []): MailRead | null {
  const read = readPiSessionMail(target.home, target.worktreePath, {
    sticky: target.jsonl ?? null,
    needles: target.needles ?? [],
    needle: target.text ? promptNeedle(target.text) : null,
    excludeFiles: peers.map((peer) => peer.jsonl ?? null).filter((file): file is string => Boolean(file)),
  });
  if (!read) return null;
  return {
    text: read.text,
    state: null,
    via: 'jsonl',
    source: read.file,
    cursor: null,
    progress: read.activityCount,
    progressKey: read.lastActivityKey,
    messages: read.messages,
  };
}

/**
 * A line of the text intec typed into one party, distinct from the text the other party receives:
 * the marker and nonce lines are shared, everything else is not. It tells the two sessions of one
 * worktree apart, so a worker's answer is never read as the reviewer's.
 */
function promptNeedle(text: string): string | null {
  const candidates: string[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed === '/ak-cook' || trimmed.startsWith('[intec-review vòng')) continue;
    if (trimmed.startsWith('Nonce của lượt này')) continue;
    candidates.push(trimmed.slice(0, 80));
  }
  // The role/round line names the party or the round itself, so it outranks any other line.
  const named = candidates.find((line) => line.startsWith('[intec role=') || line.startsWith('[review '));
  return named ?? candidates[0] ?? null;
}

/** Records the text typed into a party and every needle it has carried, so its file stays pinned. */
function noteTyped(target: ReviewTarget, text: string): void {
  target.text = text;
  const needle = promptNeedle(text);
  if (needle) target.needles = [...new Set([...(target.needles ?? []), needle])];
}

/**
 * One read, cheapest trustworthy channel first: the Orca transcript when it exists, then pi's own
 * session file, then the terminal screen. A channel that has nothing to show moves on instead of
 * failing, so a pi review needs neither a transcript nor a readable screen.
 */
function readReviewMail(
  target: ReviewTarget,
  cmd: string,
  run: OrcaRun,
  peers: readonly ReviewTarget[] = [],
): MailRead {
  if (target.sessionId) {
    const transcript = readTranscriptMail(target.sessionId, cmd, run);
    if (transcript) return transcript;
  }
  const jsonl = readPiJsonlMail(target, peers);
  if (jsonl) return jsonl;
  if (!target.terminal) throw new Error('no readable session file, no transcript and no terminal handle for this agent');
  return readTerminalMail(target.terminal, target.cursor, cmd, run);
}

/** `Atomics.wait` blocks this short-lived CLI pass; no timers are needed and nothing is async. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

interface ReviewTurn {
  pollMs: number;
  /** Idle ceiling of one wait: real activity of the waiting party pushes it forward. */
  timeoutMs: number;
  /** The furthest that extension may go, so a busy turn still ends. */
  hardCapMs: number;
  sleep: (ms: number) => void;
  now: () => number;
  /** Nonce of this review run: only a block carrying it counts as an answer. */
  nonce: string;
}

/** Terminal text is the screen, so everything before the request intec typed is echo, not reply. */
function afterMarker(text: string, marker: string): string {
  const at = text.lastIndexOf(marker);
  if (at < 0) return text;
  const lineEnd = text.indexOf('\n', at);
  return lineEnd < 0 ? '' : text.slice(lineEnd + 1);
}

/** Colour and cursor control change on a repaint without new content; they never count. */
function stripAnsi(text: string): string {
  const esc = String.fromCharCode(27);
  let out = '';
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== esc) {
      out += text[i];
      continue;
    }
    i += 1;
    if (text[i] !== '[') continue;
    i += 1;
    while (i < text.length && !/[@-~]/.test(text[i])) i += 1;
  }
  return out;
}

/**
 * The set of lines on screen, order-insensitive: a repaint of the same lines is the same screen, so
 * it never renews the idle deadline the way a genuinely new line does.
 */
function terminalSignature(text: string): string {
  return [...new Set(stripAnsi(text).split('\n').map((line) => line.trim()).filter(Boolean))].sort().join('\n');
}

/**
 * The mail of one round: only a block carrying this run's nonce counts, so a repainted or
 * partially scrolled prompt can never pass for an answer.
 */
function roundMail(text: string, nonce: string): ParsedMail[] {
  return parseMailBlocks(text, { nonce });
}

/** Whether the turn after the prompt already wrote this run's block, whatever its kind. */
function mailAfterPrompt(turnText: string, nonce: string): boolean {
  return roundMail(turnText, nonce).length > 0;
}

/**
 * The protocol reminder typed into a terminal whose turn ended without a mail block. It names the
 * live nonce but keeps the block shape as a placeholder, so an echo of this line can never be
 * parsed as an answer.
 */
function protocolReminder(nonce: string): string {
  return [
    `[intec] Bạn đã kết thúc lượt mà thiếu khối mail. Nonce hợp lệ của lượt này là ${nonce}.`,
    'Trả lời lại ngay bằng đúng MỘT khối, thay <nonce> bằng nonce trên:',
    `<intec-mail nonce="<nonce>" kind="findings|verdict|fix|answer">tóm tắt</intec-mail>`,
    'verdict phải bắt đầu bằng pass hoặc fail. Không thêm khối thứ hai.',
  ].join('\n');
}

/**
 * The reminder typed into a terminal whose pi turn ended abnormally (a guard hook refusing a path,
 * a cancelled turn, a length cut). It names the live nonce and sends the reviewer past the guarded
 * paths, while the block shape stays a placeholder so an echo is never parsed as an answer.
 */
function abnormalStopReminder(nonce: string, reason: string, errorMessage: string | null): string {
  const detail = errorMessage ? `: ${shorten(errorMessage, 200)}` : '';
  return [
    `[intec] Lượt vừa rồi kết thúc bất thường (stopReason "${reason}"${detail}). Đây là lời nhắc làm tiếp, không phải kết luận.`,
    `Nonce hợp lệ của lượt này là ${nonce}.`,
    'Nếu guard của pi chặn một đường dẫn, bỏ qua đường dẫn đó: chỉ đọc src/, tests/, plans/, docs/;',
    'không ls/cat/grep trong node_modules, dist, build, .next, coverage.',
    'Cần API của dependency thì dùng git diff / git show, hoặc đọc file trong src/.',
    'Trả lời lại ngay bằng đúng MỘT khối, thay <nonce> bằng nonce trên:',
    `<intec-mail nonce="<nonce>" kind="findings|verdict|fix|answer">tóm tắt</intec-mail>`,
    'verdict phải bắt đầu bằng pass hoặc fail. Không thêm khối thứ hai.',
  ].join('\n');
}

/** Blocks not consumed by an earlier poll; a terminal read is a screen, so it has none. */
function freshBlocks(target: ReviewTarget, read: MailRead, blocks: ParsedMail[]): ParsedMail[] {
  if (read.via === 'terminal') return blocks;
  if (read.via === 'jsonl') {
    if (target.jsonl !== read.source) {
      target.jsonl = read.source;
      target.jsonlSeen = 0;
    }
    const fresh = blocks.slice(target.jsonlSeen ?? 0);
    target.jsonlSeen = blocks.length;
    return fresh;
  }
  const fresh = blocks.slice(target.seen);
  target.seen = blocks.length;
  return fresh;
}

/**
 * Polls one agent until it prints a mail block. The wait is an idle timeout: only activity of this
 * party renews it, up to the turn's hard cap. A `pi` turn that ends with `stopReason: "stop"` and
 * no mail block is reminded of the protocol; an abnormal stop that names no retryable upstream
 * failure is reminded once more before it blocks, so a guard hook or a cancelled turn never costs
 * the whole review. Only a retryable provider failure waits on its own schedule, and its budget is
 * separate from the reminders.
 */
function awaitReviewMail(
  item: TodoItem,
  target: ReviewTarget,
  who: string,
  turn: ReviewTurn,
  cmd: string,
  run: OrcaRun,
  round: number,
  peers: readonly ReviewTarget[] = [],
): ParsedMail {
  const marker = reviewMarker(round, turn.nonce);
  const idleMs = turn.timeoutMs;
  const start = turn.now();
  const hardDeadline = start + turn.hardCapMs;
  let idleDeadline = start + idleMs;
  let progressSeen: number | null = null;
  let activitySeen: string | null = null;
  let screenSeen: string | null = null;
  let reminders = 0;
  let failures = 0;
  /** Upstream provider failures already waited out in this round. */
  let upstreamRetries = 0;
  const idleError = (): Error => new Error(
    `${who} of todo #${item.id} sent no review mail block with nonce ${turn.nonce} and showed no activity within`
    + ` ${Math.round(idleMs / 1000)}s (terminal ${target.terminal ?? 'none'}, round ${round})`,
  );
  const hardCapError = (): Error => new Error(
    `${who} of todo #${item.id} kept working until the hard cap ${Math.round(turn.hardCapMs / 1000)}s`
    + ` without a usable review mail (nonce ${turn.nonce}, round ${round})`,
  );
  /** A hard cap only has its own message when it is a real ceiling above the idle timeout. */
  const deadlineReached = (): Error | null => {
    const at = turn.now();
    if (turn.hardCapMs > idleMs && at >= hardDeadline) return hardCapError();
    return at >= idleDeadline ? idleError() : null;
  };
  for (;;) {
    let read: MailRead;
    try {
      read = readReviewMail(target, cmd, run, peers);
    } catch (e) {
      // A rotating file or a busy CLI is transient; only a run of failures is a blocked reason.
      failures += 1;
      if (failures >= REVIEW_READ_RETRIES) {
        throw new Error(`${who} of todo #${item.id} could not be read ${failures} times in a row: ${errorText(e)}`);
      }
      turn.sleep(turn.pollMs);
      const expired = deadlineReached();
      if (expired) throw expired;
      continue;
    }
    failures = 0;
    target.cursor = read.cursor;
    target.via = read.via;
    target.source = read.source;
    const body = read.via === 'terminal' ? afterMarker(read.text, marker) : read.text;
    const blocks = roundMail(body, turn.nonce);
    const busy = read.via === 'transcript' && read.state === 'working';
    if (!busy) {
      const fresh = freshBlocks(target, read, blocks);
      if (fresh.length) return fresh[fresh.length - 1];
    }

    // Only this party's own activity renews its wait; a long tool-run or a new message counts.
    let progressed = false;
    if (read.via === 'jsonl') {
      if (read.progressKey === undefined) {
        // A read that does not report a fingerprint falls back to the entry count of the tail.
        const count = read.progress ?? 0;
        if (progressSeen === null || count < progressSeen) progressSeen = count;
        else if (count > progressSeen) {
          progressSeen = count;
          progressed = true;
        }
      } else {
        // A fingerprint of the newest real activity: appending a summary or a draft does not
        // renew the wait, and the count no longer has to fit in one tail window.
        const key = read.progressKey;
        if (key === null) {
          // A rotated or truncated file has no activity to compare against; wait again from zero.
          activitySeen = null;
        } else if (activitySeen === null) {
          activitySeen = key;
        } else if (key !== activitySeen) {
          activitySeen = key;
          progressed = true;
        }
      }
    } else if (read.via === 'transcript') {
      progressed = read.state === 'working';
    } else {
      const screen = terminalSignature(body);
      if (screenSeen !== null && screen !== screenSeen) progressed = true;
      screenSeen = screen;
    }
    if (progressed) idleDeadline = Math.min(turn.now() + idleMs, hardDeadline);

    // A pi turn can end without the block: tell it so, instead of waiting out the whole idle window.
    if (read.via === 'jsonl' && read.messages) {
      const turnState = piTurnAfter(read.messages, marker);
      if (turnState && turnState.role === 'assistant') {
        const reason = turnState.stopReason;
        if (reason === 'aborted' || reason === 'error' || reason === 'length') {
          const failure = upstreamFailure(turnState.errorMessage);
          const detail = turnState.errorMessage ? `: ${shorten(turnState.errorMessage, REVIEW_ERROR_MAX)}` : '';
          const stopError = (suffix: string): Error => new Error(
            `${who} of todo #${item.id} ended its turn with stopReason "${reason}" before answering${detail}`
            + ` (nonce ${turn.nonce}, round ${round}${suffix})`,
          );
          // A provider hiccup (502/429/socket reset) is not a wrong answer: wait it out, up to the
          // cap, so a review does not end at the first transient failure of one upstream.
          if (failure?.retryable) {
            if (upstreamRetries < REVIEW_UPSTREAM_RETRIES) {
              upstreamRetries += 1;
              // The wait belongs to the provider, not to the turn's own idle budget: extend the idle
              // deadline so the retry is not read as an idle party, and keep the hard cap as it is.
              turn.sleep(upstreamRetryDelayMs(failure.retryAfterSeconds, upstreamRetries));
              idleDeadline = turn.now() + idleMs;
              continue;
            }
            throw stopError('');
          }
          // A guard hook, a cancelled turn or a length cut is not a wrong answer: remind it how to
          // continue, on the same budget the missing-mail reminder uses, and only block after that.
          if (reminders < REVIEW_PROTOCOL_REMINDERS && target.terminal) {
            reminders += 1;
            try {
              typeInto(
                item, target.terminal, abnormalStopReminder(turn.nonce, reason, turnState.errorMessage),
                cmd, run, 'the restart reminder',
              );
            } catch {
              throw new Error(`${who} of todo #${item.id} closed its terminal before answering (nonce ${turn.nonce}, round ${round})`);
            }
            idleDeadline = Math.min(turn.now() + idleMs, hardDeadline);
            turn.sleep(turn.pollMs);
            continue;
          }
          throw stopError(`, after ${reminders} reminder(s)`);
        }
        if (reason === 'stop' && !mailAfterPrompt(turnState.text, turn.nonce)) {
          // The file can be a poll behind the screen: read once more before deciding.
          try {
            const again = readReviewMail(target, cmd, run, peers);
            target.cursor = again.cursor;
            target.via = again.via;
            target.source = again.source;
            const againBody = again.via === 'terminal' ? afterMarker(again.text, marker) : again.text;
            const againBusy = again.via === 'transcript' && again.state === 'working';
            const againFresh = againBusy ? [] : freshBlocks(target, again, roundMail(againBody, turn.nonce));
            if (againFresh.length) return againFresh[againFresh.length - 1];
          } catch {
            // A failing re-read changes nothing: the reminder below is still the right next step.
          }
          if (reminders >= REVIEW_PROTOCOL_REMINDERS) {
            throw new Error(
              `${who} of todo #${item.id} ended its turn without <intec-mail> after ${REVIEW_PROTOCOL_REMINDERS} reminders`
              + ` (nonce ${turn.nonce}, round ${round})`,
            );
          }
          reminders += 1;
          if (!target.terminal) {
            throw new Error(`${who} of todo #${item.id} has no terminal to remind (nonce ${turn.nonce}, round ${round})`);
          }
          try {
            typeInto(item, target.terminal, protocolReminder(turn.nonce), cmd, run, 'the protocol reminder');
          } catch {
            throw new Error(`${who} of todo #${item.id} closed its terminal before answering (nonce ${turn.nonce}, round ${round})`);
          }
          idleDeadline = Math.min(turn.now() + idleMs, hardDeadline);
        }
      }
    }

    const expired = deadlineReached();
    if (expired) throw expired;
    turn.sleep(turn.pollMs);
  }
}

/**
 * How long one upstream retry waits: the provider's own `retry_after` when it names one, else a
 * doubling backoff. Neither may run past the two-minute cap, so a stuck provider cannot park a
 * review for ten minutes inside one round.
 */
function upstreamRetryDelayMs(retryAfterSeconds: number | null, retry: number): number {
  const requested = retryAfterSeconds === null ? 0 : retryAfterSeconds * 1000;
  const backoff = REVIEW_UPSTREAM_RETRY_BASE_MS * 2 ** Math.max(0, retry - 1);
  return Math.min(Math.max(requested, backoff), REVIEW_UPSTREAM_RETRY_CAP_MS);
}

function liveHandles(item: TodoItem, cmd: string, run: OrcaRun): string[] {
  return liveTerminals(item, cmd, run)
    .map((row) => (typeof row.handle === 'string' ? row.handle : null))
    .filter((handle): handle is string => Boolean(handle));
}

/** The single live terminal of a party; a second candidate is reported instead of guessed. */
function partyTerminal(item: TodoItem, exclude: string | null, cmd: string, run: OrcaRun, role: string): string {
  const skip = new Set([...reviewerHandles(item), ...(exclude ? [exclude] : [])]);
  const live = liveTerminals(item, cmd, run).filter((row) => !skip.has(row.handle as string));
  const own = live.filter((row) => row.agentIdentity === item.agent);
  if (own.length === 1) return own[0].handle as string;
  if (own.length === 0 && live.length === 1) return live[0].handle as string;
  const count = own.length || live.length;
  throw new Error(live.length === 0
    ? `todo #${item.id}: no live terminal for the ${role} in ${item.worktreePath}; open the worktree in Orca first`
    : `todo #${item.id}: ${count} terminals could be the ${role}; close the extra ones, then review again`);
}

/**
 * Best-effort close of the reviewer terminals an earlier attempt left behind: one worktree holding
 * several reviewers makes the worker itself ambiguous, and a closed one never answers again.
 */
function closeReviewerTerminals(
  item: TodoItem,
  handles: readonly string[],
  cmd: string,
  run: OrcaRun,
  log: (line: string) => void,
): void {
  for (const handle of handles) {
    try {
      const out = run(cmd, ['terminal', 'close', '--terminal', handle, '--json']);
      const parsed = out.trim() ? asRecord(JSON.parse(out), 'orca terminal close output') : {};
      if (parsed.ok === false) throw new Error(errorMessageOf(parsed));
    } catch (e) {
      // A terminal that is already gone is fine; the exclusion list still keeps it out of the way.
      log(`todo #${item.id}: không đóng được terminal reviewer ${handle} (attempt trước): ${errorText(e)}`);
    }
  }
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

/**
 * Closes a review that never concluded: `queued` and `running` become `idle`, the process pointers
 * go, and the mail/round/attempt history stays. Returns the state it replaced, or null when the
 * review was already settled (`agreed`, `blocked`, `idle`) or never existed.
 */
function settleOpenReview(item: TodoItem): ReviewState | null {
  const review = item.review;
  if (!review || (review.state !== 'queued' && review.state !== 'running')) return null;
  const previous = review.state;
  review.state = 'idle';
  delete review.pid;
  delete review.error;
  return previous;
}

/** An empty review record; `attempt` 0 means no run has claimed it yet. */
function blankReview(state: ReviewState = 'idle'): TodoReview {
  return { state, round: 0, attempt: 0, messages: [] };
}

/** `agreed`/`blocked` are terminal for their attempt; only a new attempt may move them. */
function isTerminalReview(review: Pick<TodoReview, 'state'>): boolean {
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
function patchReview(home: string, id: number, patch: ReviewPatch): TodoReview {
  return withLock(home, () => applyReviewPatch(home, id, patch));
}

/**
 * A conclusion (`agreed`, `blocked`) is the only record of how an attempt ended, so a queue lock
 * another command holds for a moment must not lose it: wait briefly, then give up loudly.
 */
function patchReviewRetry(home: string, id: number, patch: ReviewPatch, log?: (line: string) => void): TodoReview {
  return withLockRetry(home, () => applyReviewPatch(home, id, patch), log);
}

/**
 * Appends one mail and moves the review state in the same lock, so a tree is never half-written.
 * Mail from another attempt, or arriving after this attempt reached `agreed`/`blocked`, is dropped:
 * a late reply must never reopen a review that already concluded.
 */
function appendReviewMail(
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
function assertReviewable(item: TodoItem, verify: VerifyConfig | null): void {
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

/** The keys a reviewer model may come from, named when none of them has a value. */
export const REVIEW_MODEL_KEYS: readonly string[] = [
  'review.model (projects.yaml)', 'defaults.review.model', 'runner.model (projects.yaml)', 'defaults.model',
];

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

/** Sends whatever the review just made reportable, without waiting for the next 90s pass. */
function flushReviewNotifications(
  home: string,
  id: number,
  options: ReviewOptions,
  log: (line: string) => void,
): void {
  try {
    const queue = loadTodos(home);
    const events = pendingNotifications(queue).filter((event) => event.item.id === id);
    if (events.length === 0) return;
    const nowIso = new Date((options.now ?? Date.now)()).toISOString();
    notifyThreads(home, events, options, log, nowIso, resolveNotifyPrompt(queue));
  } catch (e) {
    log(`todo #${id}: không gửi được notify review ngay: ${errorText(e)} — lượt sau thử lại`);
  }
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
        return requireTodo(loadTodos(home), item.id);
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

/** The channel the last review reply was read on, or null when the queue never recorded one. */
export function reviewReadChannel(item: TodoItem): ReviewChannel | null {
  const channel = item.reviewChannel;
  if (!channel || !REVIEW_VIAS.includes(channel.via)) return null;
  return { via: channel.via, source: channel.source ?? null };
}

/** The tree `intec todo show` prints: the todo line, its worktree, notify, then the mail. */
/** Human label for a review state; `queued` reads as waiting, the rest keep their name. */
export function reviewStateLabel(state: ReviewState): string {
  return state === 'queued' ? 'Chờ review' : state;
}

/** The tree `intec todo show` prints: the todo line, its worktree, models, notify, then the mail. */
export function todoShowLines(
  item: TodoItem,
  queue?: Pick<TodoQueue, 'defaults'>,
  registry?: ProjectRegistry | null,
): string[] {
  const branch = item.branch ? `  branch ${item.branch}` : '';
  const lines = [
    `#${item.id}  ${item.name}  ${item.state}${branch}`,
    `     worktree ${item.worktreePath ?? '-'}`,
  ];
  // The models this todo would run with right now, not a snapshot taken when it was queued.
  const defaults = queue ?? {};
  const worker = resolveRunner(registry, item, defaults);
  const reviewer = resolveReviewer(registry, item, defaults);
  const effortOf = (value: string | null): string => (value ? ` effort ${value}` : '');
  lines.push(`     model   runner ${worker.model ?? '(chưa cấu hình)'}${effortOf(worker.effort)}`
    + `  ·  reviewer ${reviewer.model ?? '(chưa cấu hình)'}${effortOf(reviewer.effort)}`);
  if (item.verify) {
    const slot = item.verifySlot === undefined ? '' : `  slot ${item.verifySlot}`;
    const why = item.verify.reason ? `  — ${shorten(item.verify.reason, 120)}` : '';
    lines.push(`     verify  ${item.verify.state}${slot}${why}`);
    if (item.verify.log) lines.push(`        log ${item.verify.log}`);
    if (item.verifyOut) {
      const verdict = path.join(item.verifyOut, 'verdict.md');
      if (fs.existsSync(verdict)) lines.push(`        verdict ${verdict}`);
    }
  }
  if (item.notifyThread) lines.push(notifyShowLine(item, queue));
  if (item.pendingSend) {
    const why = item.pendingSend.reason ? ` — ${shorten(item.pendingSend.reason, 120)}` : '';
    lines.push(`     send    chờ slot từ ${item.pendingSend.at}${why}`);
    lines.push(`        ↳ ${shorten(item.pendingSend.text, 160)}`);
  }
  const review = item.review;
  if (!review) {
    lines.push('     review: -');
    return lines;
  }
  const resolved = resolveReview(item, defaults, registry);
  const who = ` · reviewer ${resolved.agent}${resolved.model ? `/${resolved.model}` : ''}`;
  const attempt = `attempt ${review.attempt}`;
  lines.push(`     └─ review  ${reviewStateLabel(review.state)}  (${attempt}, ${review.round} lượt${who})`);
  if (review.logPath) {
    const seen = review.lastSeenAt ? `  ·  seen ${review.lastSeenAt.slice(11, 19)}` : '';
    lines.push(`        log ${review.logPath}${review.pid === undefined ? '' : `  ·  pid ${review.pid}`}${seen}`);
  }
  const timeout = resolveTurnTimeoutSeconds(item, queue);
  const channel = reviewReadChannel(item);
  if (channel) {
    const source = channel.source ? `:${channel.source}` : ':';
    lines.push(`        ↳ đọc ${channel.via}${source}  ·  trần ${timeout}s/lượt`);
  } else {
    // A record written before the channel was kept has no honest answer, so none is invented.
    lines.push(`        ↳ đọc chưa ghi (thử transcript → jsonl → terminal)  ·  trần ${timeout}s/lượt`);
  }
  for (const mail of review.messages) {
    const time = new Date(mail.at).toTimeString().slice(0, 5);
    const blocking = mail.blocking === undefined ? '' : `${mail.blocking} blocking: `;
    lines.push(`        ${time} ${mail.from.padEnd(9)}${mail.kind.padEnd(9)}${blocking}${shorten(mail.text, 120)}`);
  }
  if (review.error) lines.push(`        ✗ ${review.error}`);
  if (review.state === 'queued') lines.push('        ⇒ chờ tiến trình review nền chạy');
  if (review.state === 'running') lines.push('        ⇒ reviewer đang chạy trong worktree của worker');
  if (review.state === 'agreed') lines.push('        ⇒ reviewer pass + worker xác nhận');
  if (review.state === 'blocked') lines.push('        ⇒ dừng: chạm trần vòng hoặc lỗi, cần người xem');
  return lines;
}

/** One line: where the reports go, how many tries failed, and whether the queue gave up. */
function notifyShowLine(item: TodoItem, queue?: Pick<TodoQueue, 'defaults'>): string {
  const attempts = item.notifyAttempts ?? 0;
  const max = queue ? resolveNotifyMaxAttempts(queue) : NOTIFY_DEFAULT_MAX_ATTEMPTS;
  const parts = [`thread ${item.notifyThread}`, `${attempts}/${max} lần thử`];
  if (item.notifyError) parts.push(`lỗi cuối: ${shorten(item.notifyError, 120)}`);
  if (item.notifyGaveUp) parts.push(`đã bỏ báo chat ${item.notifyGaveUp}`);
  return `     notify  ${parts.join(' · ')}`;
}
