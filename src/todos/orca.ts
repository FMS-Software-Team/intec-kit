import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { memoryEstimator, type AgentMemoryKey, type MemoryEstimate } from "../memory.js";
import {
  execOrca, listOrcaRepos, loadRegistry, orcaCommand, registryPath, resolvePiExecutable,
  type OrcaRepo, type OrcaRun, type ProjectRegistry,
} from "../projects.js";
import {
  VERIFY_COST_DEFAULTS, capacityOf, defaultStatfs, diskGate, execDocker,
  spawnCommandRunner, 
  type Capacity, type CommandRunner, type DiskGate, type DockerRun, type StatfsFn,
  type VerifyConfig, type VerifyCost,
} from "../verify.js";
import {
  DEFAULT_SKILL, DELIVERED_OUTCOMES, SEND_GRACE_MS, type Admission, type AdmissionSnapshot, type RunOptions,
  type TodoItem, type TodoQueue,
} from "./types.js";
import {
  asRecord, errorMessageOf, errorText, obj, resolveRunner, saveTodos, text,
} from "./store.js";
import { legacyReviewerOf } from "./legacy-review.js";
import { explicitPiAgentDir, loadSkills, type SkillCatalogue } from "../dashboard/skills.js";
import { skillCommandLine } from "./skill-spec.js";

export interface AgentRow {
  orcaSessionId?: string | null;
  state?: string | null;
  worktreeId?: string | null;
  agent?: string | null;
  lastAssistantMessage?: string | null;
}

/** Orca states that mean the agent stopped for a person; which one appears depends on the agent. */
export const NEEDS_INPUT_AGENT_STATES: readonly string[] = ['blocked', 'waiting'];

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

export interface WorktreeRemoval {
  ok: boolean;
  /** Orca's proof about the local branch (`deleted`, `preserved`, …); null when it reported none. */
  branchDeleteOutcome: string | null;
  /** Orca refused because the checkout still has uncommitted or untracked work. */
  uncommitted: boolean;
  /** The path no longer exists in Orca; the removal counts as done. */
  missing?: boolean;
  error: string | null;
}

/** Orca's answer when the worktree was already removed by hand or pruned. */
function isWorktreeNotFound(parsed: Record<string, unknown>, message: string): boolean {
  const code = text(obj(parsed.error).code);
  return code === 'worktree_not_found' || /worktree not found\b/i.test(message);
}

/**
 * Text Orca prints when it refuses a removal over local work. It raises a plain Error for this
 * case (no error code), so the message is the only thing that tells it apart from other failures.
 * Each signal is matched on its own, so a reworded sentence still reads as "local work here".
 */
const DIRTY_WORKTREE_PATTERNS: readonly RegExp[] = [
  /uncommitted/i,
  /untracked/i,
  /containing submodules cannot be moved or removed/i,
];

export function isDirtyWorktreeRefusal(message: string): boolean {
  return DIRTY_WORKTREE_PATTERNS.some((pattern) => pattern.test(message));
}

/** `orca worktree rm` for one path; the branch is only attempted when the caller does not keep it. */
export function worktreeRemovalArgs(
  worktreePath: string,
  opts: { force?: boolean; keepBranch?: boolean } = {},
): string[] {
  return [
    'worktree', 'rm', '--worktree', `path:${worktreePath}`,
    ...(opts.force ? ['--force'] : []),
    ...(opts.keepBranch ? [] : ['--delete-branch']),
    '--json',
  ];
}

/** The JSON object a command printed, even when git's own stderr came first. */
function lastJsonObject(raw: string): Record<string, unknown> | null {
  const parse = (text: string): Record<string, unknown> | null => {
    try {
      const parsed: unknown = JSON.parse(text);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : null;
    } catch {
      return null;
    }
  };
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const whole = parse(trimmed);
  if (whole) return whole;
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  return start >= 0 && end > start ? parse(trimmed.slice(start, end + 1)) : null;
}

/** The removal a raw reply describes, or null when the text carries no JSON at all. */
function readWorktreeRemoval(raw: string): WorktreeRemoval | null {
  const parsed = lastJsonObject(raw);
  if (!parsed) return null;
  if (parsed.ok === false) {
    const message = errorMessageOf(parsed);
    if (isWorktreeNotFound(parsed, message)) {
      return { ok: true, branchDeleteOutcome: null, uncommitted: false, missing: true, error: null };
    }
    return { ok: false, branchDeleteOutcome: null, uncommitted: isDirtyWorktreeRefusal(message), error: message };
  }
  const result = obj(parsed.result ?? parsed);
  return {
    ok: true,
    branchDeleteOutcome: text(result.branchDeleteOutcome) ?? (result.branchDeleted === true ? 'deleted' : null),
    uncommitted: false,
    error: null,
  };
}

/** Reads one `worktree rm --json` reply; a reply without JSON is an older host that just worked. */
export function parseWorktreeRemoval(raw: string): WorktreeRemoval {
  return readWorktreeRemoval(raw) ?? { ok: true, branchDeleteOutcome: null, uncommitted: false, error: null };
}

/** The three strings `execFileSync` attaches to a failed command, without its command-line prefix. */
function commandOutput(e: unknown): { stderr: string; stdout: string; message: string } {
  const o = (e && typeof e === 'object' ? e : {}) as { stderr?: unknown; stdout?: unknown; message?: unknown };
  const asText = (value: unknown): string => {
    if (typeof value === 'string') return value.trim();
    if (value instanceof Uint8Array) return Buffer.from(value).toString('utf-8').trim();
    return '';
  };
  const message = asText(o.message)
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('Command failed:'))
    .join('\n')
    .trim();
  return { stderr: asText(o.stderr), stdout: asText(o.stdout), message };
}

/** Never throws: a refusal is a value, because one failed worktree must not stop the others. */
export function removeWorktree(
  cmd: string,
  run: OrcaRun,
  worktreePath: string,
  opts: { force?: boolean; keepBranch?: boolean } = {},
): WorktreeRemoval {
  try {
    return parseWorktreeRemoval(run(cmd, worktreeRemovalArgs(worktreePath, opts)));
  } catch (e) {
    // A refused removal may still print its JSON; take the first reply that carries one.
    const output = commandOutput(e);
    for (const raw of [output.stderr, output.stdout, output.message]) {
      const reply = readWorktreeRemoval(raw);
      if (reply) return reply;
    }
    const error = output.stderr || output.message;
    if (/worktree not found\b/i.test(error)) {
      return { ok: true, branchDeleteOutcome: null, uncommitted: false, missing: true, error: null };
    }
    return { ok: false, branchDeleteOutcome: null, uncommitted: isDirtyWorktreeRefusal(error), error };
  }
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

export interface StartPromptOptions {
  /** `<name> [--arg …]` the worker starts with; the built-in default when absent. */
  skill?: string;
  /**
   * Base branch of the project's preview PR; set only when the project runs intec's preview,
   * which turns a draft PR ready once the preview passes.
   */
  previewBase?: string;
}

/**
 * Where the worker works and how it may go faster, whatever skill it runs. The worktree line
 * exists because a skill that sets up its own worktree would leave intec watching an empty one.
 */
export function workerContextLines(options: { previewBase?: string } = {}): string[] {
  return [
    'Ngữ cảnh worker:',
    '- Dùng worktree và branch hiện tại mà intec đã tạo cho todo này; không tạo worktree hay branch mới.',
    ...(options.previewBase
      ? [`- Nếu mở PR thì mở PR dạng draft nhắm vào \`${options.previewBase}\`; intec chuyển PR sang ready sau khi preview pass.`]
      : []),
    '- pi-subagents: dùng subagent `scout` dò code trước khi sửa; tách việc độc lập cho subagent `worker` khi các file không chồng nhau;',
    '  chạy subagent `reviewer` (ngữ cảnh mới) soát thay đổi trước khi báo xong.',
  ];
}

/**
 * The skill command first (`/skill:<name> [args]`, the only form pi loads a skill from), the
 * unattended-run note and the worker context, then the brief and the extra worktrees it may edit.
 */
export function buildStartPrompt(
  brief: string,
  extras: ExtraRepo[],
  marker?: string,
  options: StartPromptOptions = {},
): string {
  const parts = [
    skillCommandLine(options.skill ?? DEFAULT_SKILL), '', UNATTENDED_NOTE, '',
    ...workerContextLines({ previewBase: options.previewBase }),
  ];
  // Only a project that stops finished workers needs a marker: it is how the worker's own session
  // is later told apart from every subagent and fixer that shares the worktree.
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

/** The skill catalogue of one project directory, already in memory. */
/** The catalogue read for `cwd` before the lock, or null when this pass did not read that directory. */
export type SkillLookup = (cwd: string) => SkillCatalogue | null;

export interface DispatchContext {
  home: string;
  cmd: string;
  run: OrcaRun;
  registry: ProjectRegistry;
  repos: OrcaRepo[];
  /** The skills pi would load in `cwd`, read before the queue lock was taken. */
  skills: SkillLookup;
}

/**
 * Reads the skills pi would load in `cwd`: cached, or asked of pi when `refresh` is set or the
 * cache is stale. It may start pi for seconds, so it is only called while no queue lock is held.
 */
export function skillCatalogueLoader(home: string, options: RunOptions): (cwd: string, refresh: boolean) => SkillCatalogue {
  return (cwd, refresh) => loadSkills({
    home, cwd, refresh, run: options.skillRun, agentDir: explicitPiAgentDir(home),
    command: options.piCommand || process.env.INTEC_PI_COMMAND || resolvePiExecutable() || 'pi',
  });
}

export function makeContext(home: string, options: RunOptions, skills: SkillLookup): DispatchContext {
  const registry = loadRegistry(home);
  if (!registry) {
    throw new Error(`no project registry at ${registryPath(home)} — add projects with: intec project add <name> --cwd <path>`);
  }
  const cmd = options.cmd ?? orcaCommand();
  const run = options.run ?? execOrca;
  return { home, cmd, run, registry, repos: listOrcaRepos(cmd, run), skills };
}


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

export function registryFor(home: string, log: (line: string) => void): RegistryRead {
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
export function admissionFor(
  capacity: CapacityContext,
  queue: Pick<TodoQueue, 'maxParallel' | 'items'> & Partial<Pick<TodoQueue, 'defaults'>>,
  item: TodoItem,
  mode: 'dispatch' | 'verify' = 'dispatch',
): Admission {
  const needMb = mode === 'verify'
    ? 0
    : estimateForAgent(queue, item, capacity.registry, capacity.estimate).mb;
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
export function clearStaleVerifyMarkers(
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
 * The memory the worker of this todo is expected to peak at. A verify starts no agent and therefore
 * needs nothing.
 */
export function estimateForAgent(
  queue: Pick<TodoQueue, 'items'> & Partial<Pick<TodoQueue, 'defaults'>>,
  item: TodoItem,
  registry: ProjectRegistry | null,
  estimate: (key: AgentMemoryKey) => MemoryEstimate,
): MemoryEstimate {
  const project = item.projects[0] ?? null;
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
      total += estimateForAgent(queue, item, registry, estimator).mb;
    }
  }
  return total;
}

export function capacityContext(home: string, options: RunOptions, log: (line: string) => void): CapacityContext {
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

export interface VerifyDeps {
  runner: CommandRunner;
  docker: DockerRun;
  statfs: StatfsFn;
  gitStatus: (worktree: string) => string;
  log: (line: string) => void;
}

/** The real worktree check; `plans/` untracked output is allowed because every worker writes it. */
export function defaultGitStatus(worktree: string): string {
  return execFileSync('git', ['-C', worktree, 'status', '--porcelain'], {
    encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000,
  });
}

export function verifyDeps(options: RunOptions, log: (line: string) => void): VerifyDeps {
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


/** Runs an Orca mutation, and replays it once with the same operation id when the reply is lost. */
export function launchWithReplay(ctx: Pick<DispatchContext, 'cmd' | 'run'>, args: string[], label: string): WorktreeLaunch {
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


/** Prompt outcomes that prove an Orca launch reached the agent. */
export function requireDelivered(launched: WorktreeLaunch, subject: string): void {
  if (launched.promptOutcome && DELIVERED_OUTCOMES.includes(launched.promptOutcome)) return;
  throw new Error(
    `${subject} did not reach the agent (prompt.outcome: ${launched.promptOutcome ?? 'missing'})`
    + (launched.receiptDetail ? ` — ${launched.receiptDetail}` : ''),
  );
}

/** A done or vanished agent frees its slot; a follow-up gets SEND_GRACE_MS to appear first. */
export function withinSendGrace(item: TodoItem, now: number): boolean {
  const last = item.followUps?.at(-1);
  if (!last) return false;
  const at = Date.parse(last.at);
  return Number.isFinite(at) && now - at < SEND_GRACE_MS;
}


export interface TerminalRow {
  handle?: unknown;
  connected?: unknown;
  writable?: unknown;
  agentIdentity?: unknown;
}

/** Live, writable terminals in the todo's main worktree; a closed or read-only one is skipped. */
export function liveTerminals(item: TodoItem, cmd: string, run: OrcaRun): TerminalRow[] {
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
export function ownAgentTerminals(item: TodoItem, cmd: string, run: OrcaRun): string[] {
  const reviewer = reviewerHandles(item);
  return liveTerminals(item, cmd, run)
    .filter((t) => !reviewer.includes(t.handle as string))
    .filter((t) => t.agentIdentity === item.agent)
    .map((t) => t.handle as string);
}

/**
 * Terminals an older intec opened for its reviewer: the same agent in the same worktree, so until
 * the next `todo run` closes them they must never be mistaken for the worker.
 */
function reviewerHandles(item: TodoItem): string[] {
  return legacyReviewerOf(item)?.terminals ?? [];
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
export function typeInto(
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
