import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { expandHome } from './paths.js';
import { acquireFileLock } from './flock.js';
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
  /** The agent stopped for a person (Orca state blocked/waiting); set by each reconcile pass. */
  needsInput?: boolean;
  /** The agent's last message while it waits, so the question can be read without Orca. */
  question?: string | null;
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
    ...(o.needsInput === true ? { needsInput: true, question: optionalString(o.question) } : {}),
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
      clearNeedsInput(item);
      report.completed.push(item.id);
      continue;
    }
    if (!item.orcaSessionId && agent.orcaSessionId) item.orcaSessionId = agent.orcaSessionId;
    if (agent.state === 'done') {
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
    reconcileRunning(queue, options.cmd ?? orcaCommand(), options.run ?? execOrca, report);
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

/** The live, writable terminal of the todo's agent in its main worktree. */
export function findAgentTerminal(item: TodoItem, cmd = orcaCommand(), run: OrcaRun = execOrca): string {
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
  const live = (Array.isArray(rows) ? rows as TerminalRow[] : [])
    .filter((t) => typeof t.handle === 'string' && t.connected !== false && t.writable !== false);
  const own = live.filter((t) => t.agentIdentity === item.agent);
  const pick = own.length === 1 ? own[0] : own.length === 0 && live.length === 1 ? live[0] : null;
  if (!pick) {
    throw new Error(live.length === 0
      ? `todo #${item.id}: no live terminal in ${item.worktreePath}; open the workspace in Orca first`
      : `todo #${item.id}: ${own.length || live.length} terminals in ${item.worktreePath} could be the agent; answer it in Orca`);
  }
  return pick.handle as string;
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
    throw new Error(`todo #${id} is ${item.state}; only a running todo has an agent to answer`);
  }
  const terminal = findAgentTerminal(item, cmd, run);
  let out: string;
  try {
    out = run(cmd, ['terminal', 'send', '--terminal', terminal, '--text', text, '--enter', '--wait-submit', '10', '--json']);
  } catch (e) {
    throw new Error(`could not send the answer to todo #${id}: ${errorText(e)}`);
  }
  if (out.trim()) {
    const parsed = asRecord(JSON.parse(out), 'orca terminal send output');
    if (parsed.ok === false) throw new Error(`could not send the answer to todo #${id}: ${errorMessageOf(parsed)}`);
  }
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

/** Expands a brief-file argument; `-` reads stdin. */
export function readBriefFile(home: string, file: string): string {
  return file === '-' ? fs.readFileSync(0, 'utf-8') : fs.readFileSync(expandHome(file, home), 'utf-8');
}
