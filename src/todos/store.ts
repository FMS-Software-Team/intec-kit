import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import YAML from "yaml";
import { expandHome } from "../paths.js";
import { acquireFileLock } from "../flock.js";
import { parsePreviewData, serializePreviewData, type QueuePausedState } from "../preview-lifecycle.js";
import type { ProjectEntry, ProjectRegistry } from "../projects.js";
import {
  ALLOWED_RUNNERS, DEFAULT_AGENT, DEFAULT_DEFAULTS, DEFAULT_MAX_PARALLEL,
  DEFAULT_NOTIFY_PROMPT, MISSING_MODEL_ERROR, NOTIFY_DEFAULT_MAX_ATTEMPTS,
  NOTIFY_LOCK_RETRY_INTERVAL_MS, NOTIFY_LOCK_RETRY_MS, NOTIFY_MAX_ATTEMPTS,
  NOTIFY_MIN_ATTEMPTS, REVIEW_DEFAULT_ROUNDS,
  REVIEW_DEFAULT_TURN_TIMEOUT_S, REVIEW_HARD_CAP_MS, REVIEW_MAX_MAX_PARALLEL,
  REVIEW_MAX_ROUNDS, REVIEW_MAX_TURN_TIMEOUT_S, REVIEW_MIN_HARD_CAP_MS,
  REVIEW_MIN_MAX_PARALLEL, REVIEW_MIN_ROUNDS, REVIEW_MIN_TURN_TIMEOUT_S,
  REVIEW_STATES, REVIEW_TEXT_MAX, REVIEW_VIAS,
  TIMER_INTERVAL_DEFAULT, TIMER_INTERVAL_MAX, TIMER_INTERVAL_MIN,
  TODO_MAIL_KINDS, TODO_STATES, VERIFY_RUN_STATES,
  type NotifyConfig, type ReviewChannel, type ReviewConfig, type ReviewState,
  type ReviewVia, type TodoAgentSession, type TodoClosedWorktree, type TodoDefaults,
  type TodoFollowUp, type TodoItem, type TodoMail, type TodoMailKind, type TodoQueue,
  type TodoReview, type TodoState, type TodoTimer, type TodoVerifyResult, type VerifyRunState,
} from "./types.js";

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


export function asRecord(value: unknown, where: string): Record<string, unknown> {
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

function parseClosed(value: unknown, where: string): TodoClosedWorktree[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${where} must be a list of removed worktrees`);
  return value.map((entry, i) => {
    const o = asRecord(entry, `${where}[${i}]`);
    return {
      path: requiredString(o.path, `${where}[${i}].path`),
      branchDeleteOutcome: optionalString(o.branchDeleteOutcome),
    };
  });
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

export function parseReviewRounds(value: unknown, where: string, min = REVIEW_MIN_ROUNDS): number {
  if (typeof value !== 'number' || !Number.isInteger(value)
    || value < min || value > REVIEW_MAX_ROUNDS) {
    throw new Error(`${where} must be an integer between ${min} and ${REVIEW_MAX_ROUNDS}`);
  }
  return value;
}

/** A turn ceiling outside 60..7200 is a typo, so it is rejected instead of quietly replaced. */
export function parseTurnTimeoutSeconds(value: unknown, where: string): number {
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
export function parseMaxParallelReviews(value: unknown, where: string): number {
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
export function normalizeNotifyPrompt(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** The prompt text to render: the user's one-liner, or the built-in default when none is set. */
export function notifyPromptTemplate(value: unknown): string {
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
  const priority = typeof o.priority === 'number' && Number.isFinite(o.priority) ? o.priority : undefined;
  const preview = parsePreviewData(o.preview, `${where}.preview`);
  const closedAt = optionalString(o.closedAt);
  const closed = parseClosed(o.closed, `${where}.closed`);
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
    ...(priority === undefined ? {} : { priority }),
    ...(closedAt ? { closedAt } : {}),
    ...(closed.length ? { closed } : {}),
    ...(preview ? { preview } : {}),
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

function parsePaused(raw: unknown): QueuePausedState | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const global = o.global === true;
  const projects = Array.isArray(o.projects)
    ? o.projects.filter((p): p is string => typeof p === 'string' && Boolean(p.trim()))
    : [];
  if (!global && projects.length === 0) return undefined;
  return { ...(global ? { global: true } : {}), ...(projects.length ? { projects } : {}) };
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
  const paused = parsePaused(raw.paused);
  return {
    version: 1,
    maxParallel,
    defaults,
    items,
    ...(timer && Object.keys(timer).length ? { timer } : {}),
    ...(paused ? { paused } : {}),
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
    ...(item.closedAt ? { closedAt: item.closedAt } : {}),
    ...(item.closed?.length ? { closed: item.closed } : {}),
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
    ...(item.priority === undefined ? {} : { priority: item.priority }),
    ...(item.preview ? { preview: serializePreviewData(item.preview) } : {}),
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

/** Temp file + fsync + rename, so a killed run or ENOSPC never leaves a half-written queue. */
export function saveTodos(home: string, queue: TodoQueue): string {
  const file = todosPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const paused = queue.paused && (queue.paused.global || queue.paused.projects?.length) ? queue.paused : undefined;
  const text = YAML.stringify(
    {
      version: queue.version,
      maxParallel: queue.maxParallel,
      defaults: queue.defaults ?? DEFAULT_DEFAULTS,
      ...(queue.timer && Object.keys(queue.timer).length ? { timer: queue.timer } : {}),
      ...(paused ? { paused } : {}),
      items: queue.items.map(serializeItem),
    },
    { lineWidth: 0 },
  );
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  let closed = false;
  try {
    fs.writeFileSync(fd, text, 'utf-8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    closed = true;
    fs.renameSync(tmp, file);
  } catch (e) {
    if (!closed) {
      try { fs.closeSync(fd); } catch { /* the write error is the one worth reporting */ }
    }
    try { fs.rmSync(tmp, { force: true }); } catch { /* a leftover temp file must not mask the real error */ }
    throw e;
  }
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
export function withLock<T>(home: string, mutate: () => T, log?: (line: string) => void): T {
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
export function withLockRetry<T>(home: string, mutate: () => T, log?: (line: string) => void): T {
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

export function requireTodo(queue: TodoQueue, id: number): TodoItem {
  const item = queue.items.find((i) => i.id === id);
  if (!item) throw new Error(`no todo #${id} in the queue`);
  return item;
}


export function clearNeedsInput(item: TodoItem): void {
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


export function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function text(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

export function errorMessageOf(parsed: Record<string, unknown>): string {
  const err = parsed.error;
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') {
    const o = err as Record<string, unknown>;
    if (typeof o.message === 'string') return o.message;
    return JSON.stringify(err);
  }
  return `Orca returned ok:false${parsed.message ? `: ${String(parsed.message)}` : ''}`;
}


export function todoLockPath(home: string, id: number): string {
  return path.join(home, '.config', 'intec', `todo-${id}.lock`);
}

export function acquireTodoLock(home: string, id: number, log: (line: string) => void): () => void {
  return acquireFileLock(todoLockPath(home, id), {
    label: `intec todo #${id}`,
    hint: 'delete the file only if that command crashed',
    stealIfDead: true,
    log,
  });
}

/** A queued request may only go out while the todo could still accept a send at all. */
export function sendableNow(item: TodoItem): boolean {
  if (item.preview && (item.preview.phase === 'fixing' || item.preview.phase === 'testing')
    && (item.state === 'work-done' || item.state === 'done')) {
    return Boolean(item.worktreePath);
  }
  return (item.state === 'done' || item.state === 'failed') && Boolean(item.worktreePath);
}

export function shorten(value: string, max: number): string {
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function shortHash(value: string, chars = 8): string {
  return createHash('sha1').update(value).digest('hex').slice(0, chars);
}

/** Review enablement stays on the queue, so notifications read the same source as the dispatcher. */
export function reviewEnabled(item: TodoItem, queue: Pick<TodoQueue, 'defaults'>): boolean {
  // One source of truth with the dispatcher: the queue master switch also silences `done` news.
  return resolveReview(item, queue).enabled;
}


/** A new attempt is unverified work: the old conclusion must never make it `done` (R8). */
export function clearVerifyResult(item: TodoItem): void {
  item.verify = undefined;
  item.verifySlot = undefined;
  item.verifyOut = undefined;
}

/** Expands a brief-file argument; `-` reads stdin. */
export function readBriefFile(home: string, file: string): string {
  return file === '-' ? fs.readFileSync(0, 'utf-8') : fs.readFileSync(expandHome(file, home), 'utf-8');
}

/** One review at a time per todo, without holding the queue lock while Orca works. */
export function reviewLockPath(home: string, id: number): string {
  return path.join(home, '.config', 'intec', `review-${id}.lock`);
}

/** `Atomics.wait` blocks this short-lived CLI pass; no timers are needed and nothing is async. */
export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}


/**
 * Closes a review that never concluded: `queued` and `running` become `idle`, the process pointers
 * go, and the mail/round/attempt history stays. Returns the state it replaced, or null when the
 * review was already settled (`agreed`, `blocked`, `idle`) or never existed.
 */
export function settleOpenReview(item: TodoItem): ReviewState | null {
  const review = item.review;
  if (!review || (review.state !== 'queued' && review.state !== 'running')) return null;
  const previous = review.state;
  review.state = 'idle';
  delete review.pid;
  delete review.error;
  return previous;
}

/** The keys a reviewer model may come from, named when none of them has a value. */
export const REVIEW_MODEL_KEYS: readonly string[] = [
  'review.model (projects.yaml)', 'defaults.review.model', 'runner.model (projects.yaml)', 'defaults.model',
];
