import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { expandHome } from './paths.js';
import {
  execOrca, listOrcaRepos, loadRegistry, orcaCommand, registryPath, resolveProjects,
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

/** O_EXCL lock, so a timer tick and a manual run never dispatch the same item twice. */
export function acquireLock(home: string): () => void {
  const file = todosLockPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let fd: number;
  try {
    fd = fs.openSync(file, 'wx', 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`another intec todo command holds ${file}; retry in a moment (delete the file only if that command crashed)`);
    }
    throw e;
  }
  fs.writeSync(fd, `${process.pid}\n`);
  fs.closeSync(fd);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    fs.rmSync(file, { force: true });
  };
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
  const parsed = asRecord(JSON.parse(raw), 'orca worktree create output');
  if (parsed.ok === false) throw new Error(errorMessageOf(parsed));
  const result = obj(parsed.result ?? parsed);
  const worktree = obj(result.worktree);
  const launch = obj(result.launch);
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

/** `/ak-cook` first, then the brief, then the extra worktrees the agent may edit. */
export function buildStartPrompt(brief: string, extras: ExtraRepo[]): string {
  const parts = ['/ak-cook', '', brief.trim()];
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

function createWorktree(ctx: DispatchContext, args: string[]): WorktreeLaunch {
  const attempt = (extra: string[]): WorktreeLaunch => {
    const out = ctx.run(ctx.cmd, [...args, ...extra]);
    if (!out.trim()) throw new Error(`${ctx.cmd} worktree create returned no output`);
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
        created = createWorktree(ctx, [
          'worktree', 'create',
          '--repo', `id:${project.repoId}`,
          '--name', item.name,
          '--no-parent', '--setup', 'skip', '--json',
        ]);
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

    const launched = createWorktree(ctx, args);
    item.worktrees = extras.map((e) => e.path);
    item.worktreePath = launched.worktreePath;
    item.branch = launched.branch;
    item.orcaSessionId = launched.orcaSessionId;
    item.operationId = launched.operationId;
    if (!launched.worktreePath) throw new Error('Orca returned no worktree path for the main repo');
    if (!launched.promptOutcome || !DELIVERED_OUTCOMES.includes(launched.promptOutcome)) {
      throw new Error(
        `Orca created the worktree but the brief did not reach the agent (prompt.outcome: ${launched.promptOutcome ?? 'missing'})`
        + (launched.receiptDetail ? ` — ${launched.receiptDetail}` : ''),
      );
    }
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

/** A done or vanished agent frees its slot; blocked/waiting still holds one. */
function reconcileRunning(queue: TodoQueue, cmd: string, run: OrcaRun, report: RunReport): void {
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
      item.state = 'done';
      report.completed.push(item.id);
      continue;
    }
    if (!item.orcaSessionId && agent.orcaSessionId) item.orcaSessionId = agent.orcaSessionId;
    if (agent.state === 'done') {
      item.state = 'done';
      report.completed.push(item.id);
    } else {
      item.state = 'running';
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
 * dispatch eligible items in id order until `maxParallel` is reached.
 */
export function runQueue(home: string, options: RunOptions = {}): RunReport {
  const log = options.log ?? (() => {});
  if (!fs.existsSync(todosPath(home))) {
    log(`no todo queue at ${todosPath(home)} — add one with: intec todo add --brief-file <f> --project <a>`);
    return {
      maxParallel: DEFAULT_MAX_PARALLEL, active: 0, completed: [], interrupted: [], blocked: [], dispatched: [],
    };
  }
  const release = acquireLock(home);
  try {
    const queue = loadTodos(home);
    const report: RunReport = {
      maxParallel: queue.maxParallel, active: 0, completed: [], interrupted: [], blocked: [], dispatched: [],
    };
    reconcileRunning(queue, options.cmd ?? orcaCommand(), options.run ?? execOrca, report);
    blockDependents(queue, report);
    saveTodos(home, queue);
    fillSlots(home, queue, options, report, log);
    report.active = countActive(queue.items);
    saveTodos(home, queue);
    return report;
  } finally {
    release();
  }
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
// systemd user timer

export const TIMER_INTERVAL = '90s';

export function timerPaths(home: string): { dir: string; servicePath: string; timerPath: string } {
  const dir = path.join(home, '.config', 'systemd', 'user');
  return {
    dir,
    servicePath: path.join(dir, 'intec-todo.service'),
    timerPath: path.join(dir, 'intec-todo.timer'),
  };
}

function quoteUnit(value: string): string {
  return /[\s"'\\]/.test(value) ? `"${value.replace(/(["\\])/g, '\\$1')}"` : value;
}

function findExecutable(name: string): string | null {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // keep looking
    }
  }
  return null;
}

/**
 * The timer runs in a systemd user session whose PATH often lacks ~/.local/bin, so the
 * service pins the Orca executable it can actually run.
 */
export function resolveOrcaExecutable(explicit?: string | null): string | null {
  const wanted = explicit ?? process.env.ORCA_CLI_COMMAND ?? 'orca-ide';
  return path.isAbsolute(wanted) ? wanted : findExecutable(wanted);
}

export function renderTimerUnits(node: string, cli: string, orca?: string | null): { service: string; timer: string } {
  const service = [
    '[Unit]',
    'Description=intec todo queue dispatcher',
    '',
    '[Service]',
    'Type=oneshot',
    ...(orca ? [`Environment=ORCA_CLI_COMMAND=${orca}`] : []),
    `ExecStart=${quoteUnit(node)} ${quoteUnit(cli)} todo run`,
    '',
  ].join('\n');
  const timer = [
    '[Unit]',
    'Description=intec todo queue timer',
    '',
    '[Timer]',
    `OnBootSec=${TIMER_INTERVAL}`,
    `OnUnitActiveSec=${TIMER_INTERVAL}`,
    'Unit=intec-todo.service',
    '',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ].join('\n');
  return { service, timer };
}

function defaultCliPath(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.js');
}

function runSystemctl(args: string[]): void {
  try {
    execFileSync('systemctl', ['--user', ...args], { stdio: ['ignore', 'inherit', 'inherit'] });
  } catch (e) {
    throw new Error(`systemctl --user ${args.join(' ')} failed: ${errorText(e)}`);
  }
}

export interface TimerInstallOptions {
  home: string;
  dryRun?: boolean;
  node?: string;
  cli?: string;
  /** Orca executable for the unit; null omits the variable, undefined resolves it. */
  orca?: string | null;
  log?: (line: string) => void;
  systemctl?: (args: string[]) => void;
}

export interface TimerResult {
  servicePath: string;
  timerPath: string;
  service: string;
  timer: string;
  wrote: boolean;
  enabled: boolean;
}

/** Both timer commands render the same units, with the Orca executable resolved once. */
function timerPlan(options: TimerInstallOptions) {
  const orca = options.orca === null ? null : resolveOrcaExecutable(options.orca);
  const units = renderTimerUnits(options.node ?? process.execPath, options.cli ?? defaultCliPath(), orca);
  return { orca, units, paths: timerPaths(options.home) };
}

export function installTimer(options: TimerInstallOptions): TimerResult {
  const log = options.log ?? (() => {});
  const { orca, units, paths } = timerPlan(options);
  const { dir, servicePath, timerPath } = paths;
  const base = { servicePath, timerPath, ...units };
  if (!orca) {
    log('warning: orca-ide was not found on PATH; the unit has no ORCA_CLI_COMMAND, so the timer may not find Orca');
  }
  if (options.dryRun) return { ...base, wrote: false, enabled: false };

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(servicePath, units.service);
  fs.writeFileSync(timerPath, units.timer);

  // A test home has no systemd user session behind it; install the files only.
  if (path.resolve(options.home) !== path.resolve(os.homedir())) {
    log(`--home differs from ${os.homedir()}, so systemctl was skipped; units are in ${dir}`);
    return { ...base, wrote: true, enabled: false };
  }
  const systemctl = options.systemctl ?? runSystemctl;
  systemctl(['daemon-reload']);
  systemctl(['enable', '--now', 'intec-todo.timer']);
  return { ...base, wrote: true, enabled: true };
}

export function removeTimer(options: TimerInstallOptions): TimerResult & { removed: boolean } {
  const log = options.log ?? (() => {});
  const { units, paths } = timerPlan(options);
  const { dir, servicePath, timerPath } = paths;
  const base = { servicePath, timerPath, ...units };
  const existed = fs.existsSync(servicePath) || fs.existsSync(timerPath);
  if (options.dryRun) return { ...base, wrote: false, enabled: false, removed: false };

  const systemctl = options.systemctl ?? runSystemctl;
  const realHome = path.resolve(options.home) === path.resolve(os.homedir());
  if (realHome && fs.existsSync(timerPath)) {
    try {
      systemctl(['disable', '--now', 'intec-todo.timer']);
    } catch (e) {
      log(errorText(e));
    }
  }
  fs.rmSync(servicePath, { force: true });
  fs.rmSync(timerPath, { force: true });
  if (realHome) systemctl(['daemon-reload']);
  else log(`--home differs from ${os.homedir()}, so systemctl was skipped; units removed from ${dir}`);
  return { ...base, wrote: existed, enabled: false, removed: existed };
}

/** Expands a brief-file argument; `-` reads stdin. */
export function readBriefFile(home: string, file: string): string {
  return file === '-' ? fs.readFileSync(0, 'utf-8') : fs.readFileSync(expandHome(file, home), 'utf-8');
}
