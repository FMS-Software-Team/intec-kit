import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import YAML from "yaml";
import { expandHome } from "../paths.js";
import { acquireFileLock } from "../flock.js";
import { parsePreviewData, serializePreviewData, type QueuePausedState } from "../preview-lifecycle.js";
import type { ProjectEntry, ProjectRegistry } from "../projects.js";
import { migrateLegacyReview, parseLegacyReviewer } from "./legacy-review.js";
import { parseOptionalSkillSpec } from "./skill-spec.js";
import {
  ALLOWED_RUNNERS, DEFAULT_AGENT, DEFAULT_DEFAULTS, DEFAULT_MAX_PARALLEL, DEFAULT_SKILL,
  DEFAULT_NOTIFY_PROMPT, NOTIFY_DEFAULT_MAX_ATTEMPTS,
  NOTIFY_LOCK_RETRY_INTERVAL_MS, NOTIFY_LOCK_RETRY_MS, NOTIFY_MAX_ATTEMPTS,
  NOTIFY_MIN_ATTEMPTS,
  TIMER_INTERVAL_DEFAULT, TIMER_INTERVAL_MAX, TIMER_INTERVAL_MIN,
  TODO_STATES, VERIFY_RUN_STATES,
  type CiState, type NotifyConfig, type TodoAgentSession, type TodoCi, type TodoClosedWorktree,
  type TodoDefaults, type TodoFollowUp, type TodoItem, type TodoPr, type TodoQueue,
  type TodoState, type TodoTimer, type TodoVerifyResult, type VerifyRunState,
} from "./types.js";

export function normalizeOptional(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/** Agent/model/effort/skill a run will actually use; resolved from config every time it is needed. */
export interface EffectiveModel {
  agent: string;
  model: string | null;
  effort: string | null;
  /** `<name> [--arg …]` the worker prompt starts with. */
  skill: string;
}

/** Where the resolved skill came from; only the built-in default may fall back to another skill. */
export type SkillSource = 'todo' | 'project' | 'defaults' | 'builtin';

export interface ResolvedSkill {
  spec: string;
  source: SkillSource;
}

/**
 * Skill resolution: the todo's own `skill` → `project.runner.skill` → `defaults.skill` →
 * {@link DEFAULT_SKILL}. Read at dispatch time, so editing the config changes the next run.
 */
export function resolveSkill(
  registry: ProjectRegistry | null | undefined,
  item: Pick<TodoItem, 'projects'> & Partial<Pick<TodoItem, 'skill'>>,
  queue: Pick<TodoQueue, 'defaults'>,
): ResolvedSkill {
  const own = normalizeOptional(item.skill);
  if (own) return { spec: own, source: 'todo' };
  const project = normalizeOptional(projectOf(registry, item)?.runner?.skill);
  if (project) return { spec: project, source: 'project' };
  const defaults = normalizeOptional(queue.defaults?.skill);
  if (defaults) return { spec: defaults, source: 'defaults' };
  return { spec: DEFAULT_SKILL, source: 'builtin' };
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
 * The item's own `model`/`effort` are only a trace of the last run and never lock a new one;
 * only a skill the person pinned on the todo wins over the project (see {@link resolveSkill}).
 */
export function resolveRunner(
  registry: ProjectRegistry | null | undefined,
  item: Pick<TodoItem, 'projects'> & Partial<Pick<TodoItem, 'skill'>>,
  queue: Pick<TodoQueue, 'defaults'>,
): EffectiveModel {
  const runner = projectOf(registry, item)?.runner ?? {};
  const defaults = queue.defaults ?? DEFAULT_DEFAULTS;
  return {
    agent: normalizeOptional(runner.agent) ?? normalizeOptional(defaults.agent) ?? DEFAULT_AGENT,
    model: normalizeOptional(runner.model) ?? normalizeOptional(defaults.model),
    effort: normalizeOptional(runner.effort) ?? normalizeOptional(defaults.effort),
    skill: resolveSkill(registry, item, queue).spec,
  };
}


const LEGACY_MODEL_WARNED = new Set<string>();

/**
 * `model`/`effort` used to be copied onto the todo; they are ignored now. One line per todo, because
 * a queue full of old items must not flood every pass.
 */
export function warnLegacyModelFields(home: string, item: TodoItem, log: (line: string) => void): void {
  const fields: string[] = [];
  if (normalizeOptional(item.model)) fields.push('model');
  if (normalizeOptional(item.effort)) fields.push('effort');
  if (fields.length === 0) return;
  const key = `${home}\u0000${item.id}`;
  if (LEGACY_MODEL_WARNED.has(key)) return;
  LEGACY_MODEL_WARNED.add(key);
  log(`todo #${item.id}: bỏ qua ${fields.join(', ')} (legacy) — model/effort đọc từ projects.yaml (runner:) và defaults lúc chạy`);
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

/** Only the fields the YAML actually carries, so an untouched queue gains no empty block. */
function parsePr(raw: unknown, where: string): TodoPr | undefined {
  if (raw === undefined || raw === null) return undefined;
  const o = asRecord(raw, where);
  const provider = requiredString(o.provider, `${where}.provider`);
  if (provider !== 'github' && provider !== 'gitlab') {
    throw new Error(`${where}.provider "${provider}" is unknown (expected: github, gitlab)`);
  }
  const number = o.number;
  if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0) {
    throw new Error(`${where}.number must be a positive integer`);
  }
  return {
    url: requiredString(o.url, `${where}.url`),
    number,
    provider,
    host: requiredString(o.host, `${where}.host`),
    repo: requiredString(o.repo, `${where}.repo`),
  };
}

/** `CI_STATES` order is not implied by the file: an unknown value is a typo worth reporting. */
const CI_STATES: readonly CiState[] = ['pending', 'green', 'red', 'none'];

function parseCi(raw: unknown, where: string): TodoCi | undefined {
  if (raw === undefined || raw === null) return undefined;
  const o = asRecord(raw, where);
  const state = requiredString(o.state, `${where}.state`) as CiState;
  if (!CI_STATES.includes(state)) {
    throw new Error(`${where}.state "${state}" is unknown (expected: ${CI_STATES.join(', ')})`);
  }
  const failed = optionalStringList(o.failed, `${where}.failed`);
  const sha = optionalString(o.sha);
  const checkedAt = optionalString(o.checkedAt);
  const graceUntil = optionalString(o.graceUntil);
  const reason = optionalString(o.reason);
  const failures = optionalCount(o.failures, `${where}.failures`);
  return {
    state,
    sha,
    failed,
    checkedAt,
    ...(graceUntil ? { graceUntil } : {}),
    ...(reason ? { reason } : {}),
    ...(o.infra === true ? { infra: true } : {}),
    ...(failures === undefined ? {} : { failures }),
    ...(o.merged === true ? { merged: true } : {}),
  };
}

/** Only the fields the YAML actually carries, so an untouched queue gains no empty block. */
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

export function parseDefaults(raw: unknown, where: string): TodoDefaults {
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
  const skill = parseOptionalSkillSpec(o.skill, `${where}.skill`);
  return {
    agent,
    model: optionalString(o.model),
    effort: optionalString(o.effort),
    ...(notifyThread ? { notifyThread } : {}),
    ...(notifyPrompt ? { notifyPrompt } : {}),
    ...(skill ? { skill } : {}),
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

/**
 * The keys `review`, `reviewConfig`, `reviewChannel` and `reviewOrcaSessionId` of an older queue are
 * read only by `migrateLegacyReview` and are never written back.
 */
function parseItem(raw: unknown, where: string): TodoItem {
  const o = asRecord(raw, where);
  const item = parseItemFields(o, where);
  migrateLegacyReview(o, item);
  return item;
}

function parseItemFields(o: Record<string, unknown>, where: string, onWarn?: (msg: string) => void): TodoItem {
  const id = o.id;
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) throw new Error(`${where}.id must be a positive integer`);
  const state = requiredString(o.state, `${where}.state`) as TodoState;
  if (!TODO_STATES.includes(state)) {
    throw new Error(`${where}.state "${state}" is unknown (expected: ${TODO_STATES.join(', ')})`);
  }
  const notifyThread = optionalString(o.notifyThread);
  const notifyError = optionalString(o.notifyError);
  const notifyAttempts = optionalCount(o.notifyAttempts, `${where}.notifyAttempts`);
  const lastNotifyAt = optionalString(o.lastNotifyAt);
  const notifyGaveUp = optionalString(o.notifyGaveUp);
  const notifyGaveUpKey = optionalString(o.notifyGaveUpKey);
  const pr = parsePr(o.pr, `${where}.pr`);
  const ci = parseCi(o.ci, `${where}.ci`);
  const ciFixRounds = optionalCount(o.ciFixRounds, `${where}.ciFixRounds`);
  const lastFixSha = optionalString(o.lastFixSha);
  const prRequests = optionalCount(o.prRequests, `${where}.prRequests`);
  const prRequestSending = optionalCount(o.prRequestSending, `${where}.prRequestSending`);
  const ciForceApprovedBy = optionalString(o.ciForceApprovedBy);
  const ciForceReason = optionalString(o.ciForceReason);
  const verify = o.verify === undefined ? null : parseVerifyResult(o.verify, `${where}.verify`);
  const verifySlot = o.verifySlot === undefined ? undefined : optionalCount(o.verifySlot, `${where}.verifySlot`);
  const verifyOut = optionalString(o.verifyOut);
  const session = o.session === undefined ? null : parseAgentSession(o.session, `${where}.session`);
  const stopEligibleAt = optionalString(o.stopEligibleAt);
  const stoppedAt = optionalString(o.stoppedAt);
  const priority = typeof o.priority === 'number' && Number.isFinite(o.priority) ? o.priority : undefined;
  const preview = parsePreviewData(o.preview, `${where}.preview`, onWarn);
  const closedAt = optionalString(o.closedAt);
  const closed = parseClosed(o.closed, `${where}.closed`);
  const orphanWorktrees = optionalStringList(o.orphanWorktrees, `${where}.orphanWorktrees`);
  const skill = parseOptionalSkillSpec(o.skill, `${where}.skill`);
  // Written by intec itself at dispatch; read loosely so a hand edit never blocks the queue.
  const ranSkill = optionalString(o.ranSkill);
  const warning = optionalString(o.warning);
  const legacyReviewer = parseLegacyReviewer(o.legacyReviewer);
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
    ...(pr ? { pr } : {}),
    ...(ci ? { ci } : {}),
    ...(ciFixRounds === undefined ? {} : { ciFixRounds }),
    ...(lastFixSha ? { lastFixSha } : {}),
    ...(prRequests === undefined ? {} : { prRequests }),
    ...(prRequestSending === undefined ? {} : { prRequestSending }),
    ...(ciForceApprovedBy ? { ciForceApprovedBy } : {}),
    ...(ciForceReason ? { ciForceReason } : {}),
    ...(verify ? { verify } : {}),
    ...(verifySlot === undefined ? {} : { verifySlot }),
    ...(verifyOut ? { verifyOut } : {}),
    ...(session ? { session } : {}),
    ...(stopEligibleAt ? { stopEligibleAt } : {}),
    ...(stoppedAt ? { stoppedAt } : {}),
    ...(priority === undefined ? {} : { priority }),
    ...(closedAt ? { closedAt } : {}),
    ...(closed.length ? { closed } : {}),
    ...(orphanWorktrees.length ? { orphanWorktrees } : {}),
    ...(preview ? { preview } : {}),
    ...(skill ? { skill } : {}),
    ...(ranSkill ? { ranSkill } : {}),
    ...(warning ? { warning } : {}),
    ...(legacyReviewer ? { legacyReviewer } : {}),
  };
}

/**
 * {@link parseItem} for readers that must never lose a todo the strict parser refuses: an unknown
 * state (written by a newer intec) is kept as it is, missing required text gets a placeholder, and
 * a field that does not parse is dropped with a warning. Every other field is read exactly as the
 * store reads it, so a reader that saves the queue back writes no less than `loadTodos` would.
 * Returns null, with a warning, for an entry without a usable id.
 */
export function parseItemTolerant(raw: unknown, where: string, onWarn: (msg: string) => void = () => {}): TodoItem | null {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  if (!o || typeof o.id !== 'number' || !Number.isInteger(o.id) || o.id <= 0) {
    onWarn(`${where} missing valid numeric id`);
    return null;
  }
  const rawState = typeof o.state === 'string' ? o.state : 'ready';
  const knownState = TODO_STATES.includes(rawState as TodoState);
  if (!knownState) onWarn(`${where} (#${o.id}) has unknown state "${rawState}"`);
  const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
  // Values the strict parser always accepts; everything else is read from the entry itself.
  const core: Record<string, unknown> = {
    id: o.id,
    state: knownState ? rawState : 'ready',
    agent: nonEmpty(o.agent) ? o.agent : DEFAULT_AGENT,
    name: nonEmpty(o.name) ? o.name : `todo-${o.id}`,
    brief: nonEmpty(o.brief) ? o.brief : '-',
    projects: Array.isArray(o.projects) ? o.projects.filter((p): p is string => typeof p === 'string') : [],
    after: Array.isArray(o.after) ? o.after.filter((n): n is number => Number.isInteger(n) && (n as number) > 0) : [],
  };
  let item: TodoItem;
  const warnings: string[] = [];
  try {
    item = parseItemFields({ ...o, ...core }, where, (msg) => warnings.push(msg));
    for (const msg of warnings) onWarn(msg);
  } catch {
    // Find the fields that fail on their own; only those are dropped.
    const fields: Record<string, unknown> = { ...core };
    let rawSkill: string | undefined;
    for (const [key, value] of Object.entries(o)) {
      if (key in core) continue;
      try {
        parseItemFields({ ...core, [key]: value }, where);
        fields[key] = value;
      } catch (e) {
        // A skill the person pinned is kept as written: dropping it would silently run the
        // configured skill after the next save. The strict reader still refuses it, so dispatch
        // reports the bad value instead of running it.
        if (key === 'skill' && typeof value === 'string') {
          rawSkill = value;
          onWarn(`${errorText(e)}; kept as written`);
        } else {
          onWarn(`${errorText(e)}; field ignored`);
        }
      }
    }
    try {
      item = parseItemFields(fields, where, onWarn);
    } catch (e) {
      onWarn(`${errorText(e)}; keeping only the core fields`);
      item = parseItemFields(core, where);
    }
    if (rawSkill !== undefined) item.skill = rawSkill;
  }
  item.state = rawState as TodoState;
  item.brief = typeof o.brief === 'string' ? o.brief : '';
  migrateLegacyReview(o, item);
  return item;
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
export function parseTimer(raw: unknown, where: string): TodoTimer {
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

export function parsePaused(raw: unknown): QueuePausedState | undefined {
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
    ...(item.orphanWorktrees?.length ? { orphanWorktrees: item.orphanWorktrees } : {}),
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
    ...(item.pr ? { pr: item.pr } : {}),
    ...(item.ci ? { ci: item.ci } : {}),
    ...(item.ciFixRounds ? { ciFixRounds: item.ciFixRounds } : {}),
    ...(item.lastFixSha ? { lastFixSha: item.lastFixSha } : {}),
    ...(item.prRequests ? { prRequests: item.prRequests } : {}),
    ...(item.prRequestSending === undefined ? {} : { prRequestSending: item.prRequestSending }),
    ...(item.ciForceApprovedBy ? { ciForceApprovedBy: item.ciForceApprovedBy } : {}),
    ...(item.ciForceReason ? { ciForceReason: item.ciForceReason } : {}),
    ...(item.verify ? { verify: item.verify } : {}),
    ...(item.verifySlot === undefined ? {} : { verifySlot: item.verifySlot }),
    ...(item.verifyOut ? { verifyOut: item.verifyOut } : {}),
    ...(item.session ? { session: item.session } : {}),
    ...(item.stopEligibleAt ? { stopEligibleAt: item.stopEligibleAt } : {}),
    ...(item.stoppedAt ? { stoppedAt: item.stoppedAt } : {}),
    ...(item.priority === undefined ? {} : { priority: item.priority }),
    ...(item.preview ? { preview: serializePreviewData(item.preview) } : {}),
    ...(item.skill ? { skill: item.skill } : {}),
    ...(item.ranSkill ? { ranSkill: item.ranSkill } : {}),
    ...(item.warning ? { warning: item.warning } : {}),
    ...(item.legacyReviewer ? { legacyReviewer: item.legacyReviewer } : {}),
  };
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
 * A notify record runs after the news already exists, so it waits a moment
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

/** `Atomics.wait` blocks this short-lived CLI pass; no timers are needed and nothing is async. */
export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}


