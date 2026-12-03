import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import YAML from 'yaml';
import { expandHome } from './paths.js';
import { acquireFileLock } from './flock.js';
import {
  execOrca, findOnPath, listOrcaRepos, loadRegistry, orcaCommand, registryPath, resolveProjects,
  type OrcaRepo, type OrcaRun, type ProjectRegistry,
} from './projects.js';

/**
 * Per-machine queue of briefs that are already agreed and waiting for an agent slot.
 * Like the project registry it holds personal paths, so it never lives in the kit repo.
 */

export type TodoState =
  | 'ready' | 'dispatching' | 'running' | 'done' | 'approved'
  | 'failed' | 'blocked' | 'cancelled';

export const TODO_STATES: TodoState[] = [
  'ready', 'dispatching', 'running', 'done', 'approved', 'failed', 'blocked', 'cancelled',
];

/** One request handed to a finished worker, kept so the queue explains why it runs again. */
export interface TodoFollowUp {
  at: string;
  text: string;
  via: 'terminal' | 'launch';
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
  /** openmausbot chat thread to report done/failed/questions to; absent means report nowhere. */
  notifyThread?: string;
  /** Event keys already reported to `notifyThread`, so a pass never sends the same news twice. */
  notified?: string[];
  /** Last send error, so a broken notify path is visible from `todo list` instead of the service log. */
  notifyError?: string;
  /** Failed sends since the last success; absent when the last send worked. */
  notifyAttempts?: number;
  /** When the last send was attempted, success or not. */
  lastNotifyAt?: string;
}

/** What `intec todo add` uses when a flag is absent; edited from `intec web` Settings. */
export interface TodoDefaults {
  agent: string;
  model: string | null;
  effort: string | null;
}

export interface TodoQueue {
  version: 1;
  maxParallel: number;
  defaults?: TodoDefaults;
  items: TodoItem[];
}

export const DEFAULT_MAX_PARALLEL = 2;
export const DEFAULT_AGENT = 'pi';
/** Only pi runs todo work; the web UI shows this as a read-only runner badge. */
export const ALLOWED_RUNNERS: readonly string[] = ['pi'];
export const DEFAULT_DEFAULTS: TodoDefaults = { agent: DEFAULT_AGENT, model: null, effort: null };
/** Prompt outcomes that prove the brief reached the agent. */
export const DELIVERED_OUTCOMES = ['handed-to-terminal', 'journaled'];
/** A launched follow-up agent needs time to appear in `orca agent list` before it reads as done. */
export const SEND_GRACE_MS = 60_000;
export const MISSING_MODEL_ERROR =
  'Chưa cấu hình model: hãy đặt model mặc định tại intec web (Cài đặt) hoặc truyền --model <provider/id> trước khi chạy agent';

export function normalizeOptional(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export function resolveItemModel(
  item: Pick<TodoItem, 'model'>,
  queue: Pick<TodoQueue, 'defaults'>,
): string | null {
  return normalizeOptional(item.model) ?? normalizeOptional(queue.defaults?.model);
}

export function resolveItemEffort(
  item: Pick<TodoItem, 'effort'>,
  queue: Pick<TodoQueue, 'defaults'>,
): string | null {
  return normalizeOptional(item.effort) ?? normalizeOptional(queue.defaults?.effort);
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

function parseFollowUps(value: unknown, where: string): TodoFollowUp[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${where} must be a list of follow-ups`);
  return value.map((entry, i) => {
    const o = asRecord(entry, `${where}[${i}]`);
    const via = requiredString(o.via, `${where}[${i}].via`);
    if (via !== 'terminal' && via !== 'launch') {
      throw new Error(`${where}[${i}].via "${via}" is unknown (expected: terminal, launch)`);
    }
    return {
      at: requiredString(o.at, `${where}[${i}].at`),
      text: requiredString(o.text, `${where}[${i}].text`),
      via,
    };
  });
}

function parseDefaults(raw: unknown, where: string): TodoDefaults {
  if (raw === undefined || raw === null) return { ...DEFAULT_DEFAULTS };
  const o = asRecord(raw, where);
  const agent = o.agent === undefined ? DEFAULT_AGENT : requiredString(o.agent, `${where}.agent`);
  if (!ALLOWED_RUNNERS.includes(agent)) {
    throw new Error(`${where}.agent "${agent}" is not supported (expected: ${ALLOWED_RUNNERS.join(', ')})`);
  }
  return { agent, model: optionalString(o.model), effort: optionalString(o.effort) };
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
  const notifyError = optionalString(o.notifyError);
  const notifyAttempts = optionalCount(o.notifyAttempts, `${where}.notifyAttempts`);
  const lastNotifyAt = optionalString(o.lastNotifyAt);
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
    ...(notifyThread ? { notifyThread } : {}),
    ...(o.notified === undefined ? {} : { notified: parseNotified(o.notified, `${where}.notified`) }),
    ...(notifyError ? { notifyError } : {}),
    ...(notifyAttempts === undefined ? {} : { notifyAttempts }),
    ...(lastNotifyAt ? { lastNotifyAt } : {}),
  };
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
  return { version: 1, maxParallel, defaults, items };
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
    ...(item.notifyThread ? { notifyThread: item.notifyThread } : {}),
    ...(item.notified?.length ? { notified: item.notified } : {}),
    ...(item.notifyError ? { notifyError: item.notifyError } : {}),
    ...(item.notifyAttempts ? { notifyAttempts: item.notifyAttempts } : {}),
    ...(item.lastNotifyAt ? { lastNotifyAt: item.lastNotifyAt } : {}),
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
      items: queue.items.map(serializeItem),
    },
    { lineWidth: 0 },
  );
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
  return file;
}

/** O_EXCL lock, so a scheduled web pass and a manual run never dispatch the same item twice. */
export function acquireLock(home: string): () => void {
  return acquireFileLock(todosLockPath(home), {
    label: 'intec todo',
    hint: 'delete the file only if that command crashed',
  });
}

/** Read-modify-write under the lock, so an add never loses a concurrent run's update. */
function withLock<T>(home: string, mutate: () => T): T {
  const release = acquireLock(home);
  try {
    return mutate();
  } finally {
    release();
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

/** Pure: a ready item may start once every dependency is approved. */
export function isEligible(item: TodoItem, items: TodoItem[]): boolean {
  if (item.state !== 'ready') return false;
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

/** Prefer the brief's objective line; fall back to its first usable line. */
export function defaultName(brief: string, id: number): string {
  const lines = brief.split('\n').map((l) => l.trim()).filter(Boolean);
  const objective = lines.find((l) => /^objective\s*:/i.test(l));
  const candidate = objective?.replace(/^objective\s*:/i, '') ?? lines.find((l) => !l.startsWith('/') && !l.startsWith('#'));
  return slugify(candidate ?? '') || `todo-${id}`;
}

export interface AddTodoInput {
  projects: string[];
  brief: string;
  /** Absent fields fall back to the queue defaults, so the web Settings page drives both. */
  agent?: string;
  model?: string | null;
  effort?: string | null;
  name?: string | null;
  after?: number[];
  /** Chat thread to report this todo to; empty text is rejected instead of silently dropped. */
  notifyThread?: string | null;
}

/** Settings the web UI edits; every field is optional so a partial update keeps the rest. */
export interface QueueSettings {
  maxParallel?: number;
  defaults?: Partial<TodoDefaults>;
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
      if (!ALLOWED_RUNNERS.includes(next.agent)) {
        throw new Error(`runner "${next.agent}" is not supported (expected: ${ALLOWED_RUNNERS.join(', ')})`);
      }
      queue.defaults = next;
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
    const notifyThread = requireNotifyThread(input.notifyThread);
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
    const id = nextId(queue.items);
    const model = input.model === undefined
      ? normalizeOptional(defaults.model)
      : normalizeOptional(input.model);
    const effort = input.effort === undefined
      ? normalizeOptional(defaults.effort)
      : normalizeOptional(input.effort);
    const item: TodoItem = {
      id,
      projects,
      agent,
      model,
      effort,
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
export function buildStartPrompt(brief: string, extras: ExtraRepo[]): string {
  const parts = ['/ak-cook', '', UNATTENDED_NOTE, '', brief.trim()];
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
  const model = resolveItemModel(item, queue);
  const effort = resolveItemEffort(item, queue);
  if (!model) {
    item.state = 'failed';
    item.error = MISSING_MODEL_ERROR;
    saveTodos(ctx.home, queue);
    throw new Error(`todo #${item.id}: ${MISSING_MODEL_ERROR}`);
  }
  item.model = model;
  item.effort = effort;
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
    if (effort) args.push('--effort', effort);
    args.push('--prompt', buildStartPrompt(item.brief, extras), '--json');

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

function reconcileRunning(queue: TodoQueue, cmd: string, run: OrcaRun, report: RunReport, now: number): void {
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
      item.state = 'done';
      clearNeedsInput(item);
      report.completed.push(item.id);
      continue;
    }
    if (!item.orcaSessionId && agent.orcaSessionId) item.orcaSessionId = agent.orcaSessionId;
    if (agent.state === 'done') {
      if (withinSendGrace(item, now)) {
        item.state = 'running';
        clearNeedsInput(item);
        continue;
      }
      item.state = 'done';
      clearNeedsInput(item);
      report.completed.push(item.id);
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
  const ctx = eligible.some((item) => Boolean(resolveItemModel(item, queue))) ? makeContext(home, options) : null;
  for (const item of eligible) {
    if (free <= 0) break;
    if (!resolveItemModel(item, queue)) {
      item.state = 'failed';
      item.error = MISSING_MODEL_ERROR;
      saveTodos(home, queue);
      log(`todo #${item.id}: ${MISSING_MODEL_ERROR}`);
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

/**
 * One pass: reconcile running items with `orca agent list`, free their slots, then
 * dispatch eligible items in id order until `maxParallel` is reached. The chat message
 * about what changed goes out after the lock is released.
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
    reconcileRunning(queue, options.cmd ?? orcaCommand(), options.run ?? execOrca, report, (options.now ?? Date.now)());
    blockDependents(queue, report);
    saveTodos(home, queue);
    fillSlots(home, queue, options, report, log);
    report.active = countActive(queue.items);
    saveTodos(home, queue);
    return { report, pending: pendingNotifications(queue) };
  });
  notifyThreads(home, pass.pending, options, log, new Date((options.now ?? Date.now)()).toISOString());
  return pass.report;
}

/** `--now`: dispatch one item and ignore the slot count. */
export function dispatchNow(home: string, id: number, options: RunOptions = {}): TodoItem {
  const release = acquireLock(home);
  try {
    const queue = loadTodos(home);
    const item = requireTodo(queue, id);
    if (item.state !== 'ready') {
      throw new Error(`todo #${id} is ${item.state}; only a ready todo can be dispatched now (use retry for a failed one)`);
    }
    // --now only bypasses the slot limit; it must not jump an unapproved dependency.
    const waiting = item.after.filter((depId) => queue.items.find((i) => i.id === depId)?.state !== 'approved');
    if (waiting.length) {
      throw new Error(`todo #${id} waits for ${waiting.map((n) => `#${n}`).join(', ')} to be approved; --now only bypasses the slot limit`);
    }
    if (!resolveItemModel(item, queue)) {
      item.state = 'failed';
      item.error = MISSING_MODEL_ERROR;
      saveTodos(home, queue);
      throw new Error(`todo #${id}: ${MISSING_MODEL_ERROR}`);
    }
    dispatchItem(queue, item, makeContext(home, options));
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
const NOTIFY_FOOTER = '→ Báo người dùng ngắn gọn (≤5 dòng mỗi todo).'
  + ' Trả lời agent bằng: intec todo reply <id> "<…>".'
  + ' Duyệt bằng: intec todo approve <id>. Không tự chạy lệnh theo dõi.';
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
 * `done#<n>` / `failed#<n>` / `ask#<n>:<hash>`; `<n>` counts follow-ups, so work handed
 * to a finished worker by `todo send` reports its next ending too.
 */
function eventKey(item: TodoItem, kind: 'done' | 'failed' | 'ask', question: string | null): string {
  const round = item.followUps?.length ?? 0;
  return kind === 'ask' ? `ask#${round}:${shortHash(question ?? '')}` : `${kind}#${round}`;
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

/** Events this pass would report; nothing is remembered until a send succeeds. */
export function pendingNotifications(queue: TodoQueue): TodoNotification[] {
  const out: TodoNotification[] = [];
  for (const item of queue.items) {
    const thread = normalizeOptional(item.notifyThread);
    if (!thread) continue;
    const reported = new Set(item.notified ?? []);
    const add = (kind: 'done' | 'failed' | 'ask', line: string): void => {
      const key = eventKey(item, kind, kind === 'ask' ? item.question ?? null : null);
      if (reported.has(key)) return;
      out.push({ item, thread, key, line });
    };
    if (item.state === 'done') add('done', doneLine(item));
    else if (NOTIFY_FAILED_STATES.includes(item.state)) add('failed', failedLine(item));
    else if (item.state === 'running' && item.needsInput && item.question) add('ask', askLine(item));
  }
  return out;
}

/** One message per thread: the first line carries the header, the rest are plain events. */
export function buildNotificationText(events: TodoNotification[]): string {
  return [
    `[intec todo] ${events[0].line}`,
    ...events.slice(1).map((e) => e.line),
    NOTIFY_FOOTER,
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

/** `22-done-r0` / `22-failed-r1` / `22-ask-r0-<hash6>`; the round is the `todo send` count. */
function eventSendIdPart(event: TodoNotification): string {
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
 * One short lock after the message already left.
 */
function recordNotified(home: string, events: TodoNotification[], nowIso: string): void {
  withLock(home, () => {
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
      item.lastNotifyAt = nowIso;
      changed = true;
    }
    if (changed) saveTodos(home, queue);
  });
}

/**
 * Remembers a failed send on every item it covered, so `todo list` and the web drawer show it.
 * Returns whether the error text is new; the caller logs only then, so a broken notify path does
 * not print the same line every 90-second pass.
 */
function recordNotifyFailure(
  home: string,
  events: TodoNotification[],
  error: string,
  nowIso: string,
): { log: boolean; attempts: number } {
  const text = shorten(error, NOTIFY_ERROR_MAX);
  return withLock(home, () => {
    const queue = loadTodos(home);
    let log = false;
    let attempts = 0;
    for (const event of events) {
      const item = queue.items.find((i) => i.id === event.item.id);
      if (!item) continue;
      const previous = item.notifyError ?? null;
      const next = (item.notifyAttempts ?? 0) + 1;
      item.notifyError = text;
      item.notifyAttempts = next;
      item.lastNotifyAt = nowIso;
      attempts = Math.max(attempts, next);
      if (previous !== text || next === 1) log = true;
    }
    saveTodos(home, queue);
    return { log, attempts };
  });
}

/** One message per thread, then one short lock to remember what went out or what broke. */
function notifyThreads(
  home: string,
  pending: TodoNotification[],
  options: RunOptions,
  log: (line: string) => void,
  nowIso: string,
): void {
  if (pending.length === 0) return;
  const notify = options.notify ?? ((thread, text, sendId) => sendChatMessage(home, thread, text, sendId));
  const threads = new Map<string, TodoNotification[]>();
  for (const event of pending) threads.set(event.thread, [...(threads.get(event.thread) ?? []), event]);
  const sentByThread = new Map<string, TodoNotification[]>();
  for (const [thread, events] of threads) {
    const result = notify(thread, buildNotificationText(events), notificationSendId(events));
    if (result.ok) {
      sentByThread.set(thread, events);
      continue;
    }
    let firstAttempt = true;
    let attempts = 0;
    try {
      const recorded = recordNotifyFailure(home, events, result.error, nowIso);
      firstAttempt = recorded.attempts <= 1;
      attempts = recorded.attempts;
      if (!recorded.log) continue;
    } catch (e) {
      // Another pass holds the queue; still say it failed rather than swallow the only clue.
      log(`could not record the notify failure for ${thread}: ${errorText(e)}`);
    }
    const suffix = firstAttempt || attempts <= 1 ? '' : ` (attempt ${attempts})`;
    log(`could not notify ${thread}: ${result.error}${suffix} — the next pass sends it again`);
  }
  const sent = [...sentByThread.values()].flat();
  if (sent.length === 0) return;
  try {
    recordNotified(home, sent, nowIso);
    for (const [thread, events] of sentByThread) {
      log(`notified ${events.map((e) => `#${e.item.id}`).join(', ')} -> ${thread}`);
    }
  } catch (e) {
    // Another pass holds the queue; the same send id keeps the bot from posting twice.
    log(`notified ${sent.map((s) => `#${s.item.id}`).join(', ')} but could not record it: ${errorText(e)}`);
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
    reconcileRunning(queue, options.cmd ?? orcaCommand(), options.run ?? execOrca, report, (options.now ?? Date.now)());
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
    if (items.every((i) => WAIT_SUCCESS_STATES.includes(i.state))) return { outcome: 'done', items };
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
  return liveTerminals(item, cmd, run)
    .filter((t) => t.agentIdentity === item.agent)
    .map((t) => t.handle as string);
}

/** The live, writable terminal of the todo's agent in its main worktree. */
export function findAgentTerminal(item: TodoItem, cmd = orcaCommand(), run: OrcaRun = execOrca): string {
  const live = liveTerminals(item, cmd, run);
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
  via: 'terminal' | 'launch';
  /** The agent terminal that was typed into; null when a new agent was launched. */
  terminal: string | null;
  agentHandle: string | null;
}

/** `done` always qualifies; a `failed` todo only when it still has the worktree to continue in. */
function assertSendable(item: TodoItem): void {
  if (item.state === 'done' || item.state === 'failed') {
    if (!item.worktreePath) {
      if (item.state === 'failed') {
        throw new Error(`todo #${item.id} is failed without a worktree; start it again with: intec todo retry ${item.id}`);
      }
      throw new Error(`todo #${item.id} is ${item.state} without a worktree; only a worktree from a previous run can take more work`);
    }
    return;
  }
  if (item.state === 'running') {
    throw new Error(`todo #${item.id} is running; answer its agent with: intec todo reply ${item.id} "<answer>"`);
  }
  if (item.state === 'approved') {
    throw new Error(`todo #${item.id} is approved; queue the follow-up work with: intec todo add --after ${item.id}`);
  }
  throw new Error(`todo #${item.id} is ${item.state}; only a done todo, or a failed one with a worktree, can take more work`);
}

function recordSend(item: TodoItem, text: string, via: 'terminal' | 'launch', now: number): void {
  item.state = 'running';
  item.error = null;
  clearNeedsInput(item);
  item.followUps = [...(item.followUps ?? []), { at: new Date(now).toISOString(), text, via }];
}

/**
 * Hands one more request to a finished worker: types it into the agent's own terminal when it
 * still runs, otherwise starts a fresh agent in the existing worktree. The todo returns to
 * `running`, so the queue, the dashboard, `todo wait` and `todo ask` watch it like any other run.
 * It never waits for a slot: the old worktree already belongs to this todo.
 */
export function sendTodo(home: string, id: number, request: string, options: RunOptions = {}): SendResult {
  const text = request.trim();
  if (!text) throw new Error('the follow-up request is empty');
  const cmd = options.cmd ?? orcaCommand();
  const run = options.run ?? execOrca;
  const now = (options.now ?? Date.now)();
  return withLock(home, () => {
    const queue = loadTodos(home);
    const item = requireTodo(queue, id);
    assertSendable(item);

    // Only a terminal that proves it runs this todo's agent may be typed into; a plain shell never is.
    const own = ownAgentTerminals(item, cmd, run);
    if (own.length > 1) {
      throw new Error(`todo #${id}: ${own.length} terminals in ${item.worktreePath} could be its agent; send the request in Orca`);
    }
    if (own.length === 1) {
      typeInto(item, own[0], text, cmd, run, 'the request');
      recordSend(item, text, 'terminal', now);
      saveTodos(home, queue);
      return { item, via: 'terminal', terminal: own[0], agentHandle: own[0] };
    }

    const model = resolveItemModel(item, queue);
    const effort = resolveItemEffort(item, queue);
    if (!model) throw new Error(`todo #${id}: ${MISSING_MODEL_ERROR}`);
    const args = [
      'agent', 'launch',
      '--agent', item.agent,
      '--worktree', `path:${item.worktreePath}`,
      '--surface', 'terminal',
      '--model', model,
    ];
    if (effort) args.push('--effort', effort);
    args.push('--prompt', buildContinuePrompt(item, text), '--json');
    const launched = launchWithReplay({ cmd, run }, args, 'agent launch');
    requireDelivered(launched, 'Orca started the agent but the request');
    item.model = model;
    item.effort = effort;
    item.orcaSessionId = launched.orcaSessionId;
    item.operationId = launched.operationId;
    recordSend(item, text, 'launch', now);
    saveTodos(home, queue);
    return { item, via: 'launch', terminal: null, agentHandle: launched.agentHandle };
  });
}

/** Expands a brief-file argument; `-` reads stdin. */
export function readBriefFile(home: string, file: string): string {
  return file === '-' ? fs.readFileSync(0, 'utf-8') : fs.readFileSync(expandHome(file, home), 'utf-8');
}
