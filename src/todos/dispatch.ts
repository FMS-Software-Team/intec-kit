import fs from "node:fs";
import path from "node:path";
import { persistBundlesForCompleted, tryPersistEvidenceBundle } from "../evidence-bundle.js";
import type { PreviewProjectConfig } from "../preview-config.js";
import { blankPreviewData, recordPhaseTransitionTiming } from "../preview-lifecycle.js";
import { isQueuePausedFor, projectPreviewConfigOf, runPreviewPass } from "../preview.js";
import { findPiSessionByFirstPrompt, } from "../pi-session.js";
import { defaultProcDeps, pidsForTerminal, rssMbOfPids, stopProcessTree, type ProcDeps } from "../proc-tree.js";
import {
  execOrca, orcaCommand, resolveProjects, stopPolicyOf, type OrcaRun, type ProjectRegistry,
} from "../projects.js";
import {pickVerifySlot, runVerifyPlan, verifyEnv, verifyOutDir, writeVerifyLog,
  type VerifyConfig, type VerifyPlanResult,
} from "../verify.js";
import {
  BUILTIN_SKILL_MISS_REFRESH_MS, DEFAULT_MAX_PARALLEL, FALLBACK_SKILL, STOP_TREE_GRACE_MS, type AdmissionReason, type RunOptions,
  type TodoItem, type TodoQueue, type TodoState,
} from "./types.js";
import {
  acquireLock, acquireTodoLock, blockingDependency, clearNeedsInput, 
  errorText, isEligible, loadTodos, normalizeOptional,
  requireTodo, resolveNotifyPrompt, resolveRunner, resolveSkill, saveTodos,
  sendableNow, sleepSync, todosPath, warnLegacyModelFields, withLock,
  type ResolvedSkill,
} from "./store.js";
import {
  NEEDS_INPUT_AGENT_STATES, admissionFor, buildStartPrompt, capacityContext,
  clearStaleVerifyMarkers, countActive, defaultGitStatus, findAgent, launchWithReplay, listAgents, makeContext, ownAgentTerminals, registryFor, requireDelivered, sessionMarkerOf,
  skillCatalogueLoader, type SkillLookup,
  sessionNonceOf, verifyConfigOf, verifyDeps, withinSendGrace,
  type AgentRow, type DispatchContext, type ExtraRepo, type WorktreeChanges, type WorktreeLaunch,
} from "./orca.js";
import { notifyThreads, pendingNotifications } from "./notify.js";
import { ciGateBlocks, ciGateBlocksOf, pollTodoCi } from "./ci.js";
import { stopLegacyReviewers } from "./legacy-review.js";
import { deliverSend, type SendContext } from "./interact.js";
import { skillNameOf } from "./skill-spec.js";
import type { SkillCatalogue } from "../dashboard/skills.js";
import { expandHome } from "../paths.js";
import { loadRegistry } from "../projects.js";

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


export interface WorkerSkillChoice {
  /** `<name> [--arg …]` the worker is started with. */
  spec: string;
  /** Reasons to look twice that do not stop the run; recorded on the todo's `warning`. */
  warnings: string[];
}

const SKILL_SOURCE_LABEL: Record<ResolvedSkill['source'], string> = {
  todo: '--skill của todo',
  project: 'runner.skill của dự án',
  defaults: 'defaults.skill',
  builtin: 'skill mặc định',
};

/**
 * Checks the resolved skill against pi's catalogue for the project directory before anything is
 * spawned. A skill a person configured and pi does not have fails the todo; the built-in default
 * falls back to {@link FALLBACK_SKILL}. A catalogue that cannot be read never blocks: the worker
 * still starts, with a warning. The catalogue was read (and refreshed when a cached list missed
 * the skill) before the queue lock, by {@link prefetchSkillCatalogues}; this only looks it up.
 * A directory that was not read this pass has no answer at all: the caller defers the todo.
 */
export function chooseWorkerSkill(
  resolved: ResolvedSkill,
  cwd: string,
  lookup: SkillLookup,
  todoId: number,
): WorkerSkillChoice {
  const name = skillNameOf(resolved.spec);
  const catalogue = lookup(cwd);
  if (!catalogue) {
    // dispatchItem defers such a todo before getting here; reaching it is a bug, never a silent pass.
    throw new Error(`catalogue skill của ${cwd} chưa được đọc trước khi giao todo #${todoId}`);
  }
  const found = catalogue.skills.find((skill) => skill.name === name);
  if (!found && catalogue.error) {
    return {
      spec: resolved.spec,
      warnings: [`không kiểm được skill "${name}" trong catalogue pi (${catalogue.error}); vẫn chạy /skill:${resolved.spec}`],
    };
  }
  if (!found) {
    if (resolved.source === 'builtin') {
      const warnings = [`skill mặc định "${name}" chưa cài trong pi ở ${cwd}; chạy /skill:${FALLBACK_SKILL} thay thế`];
      const fallback = skillNameOf(FALLBACK_SKILL);
      if (!catalogue.skills.some((skill) => skill.name === fallback)) {
        warnings.push(`cả "${fallback}" cũng không có trong catalogue pi ở ${cwd}: worker sẽ không nạp được skill nào; `
          + 'cài intec-kit (hoặc đặt runner.skill/defaults.skill) cho pi');
      }
      return { spec: FALLBACK_SKILL, warnings };
    }
    throw new Error(`skill "${name}" (${SKILL_SOURCE_LABEL[resolved.source]}) không có trong catalogue pi ở ${cwd}; `
      + `cài skill hoặc sửa cấu hình rồi chạy lại: intec todo retry ${todoId}`);
  }
  const warnings: string[] = [];
  if (found.scope === 'project') {
    warnings.push(`skill "${name}" lấy từ ${found.path ?? '.pi/skills của dự án'} (scope project), che bản cài chung cùng tên nếu có`);
  }
  return { spec: resolved.spec, warnings };
}

/** The directory pi lists skills in for a todo: its main project's, or null when it is not registered. */
function skillCwdOf(registry: ProjectRegistry, item: TodoItem, home: string): string | null {
  const entry = registry.sessions.find((session) => session.name === item.projects[0]);
  return entry ? path.resolve(expandHome(entry.cwd, home)) : null;
}

/** The skills the todos of one project directory resolve to, split by what a miss costs. */
interface WantedSkills {
  /** Set by a person; a miss fails the todo, so a cached list is always checked against pi. */
  configured: Set<string>;
  /** The built-in default, when a todo falls through to it; a miss only falls back. */
  builtin: string | null;
}

/**
 * Whether a cached list must be asked of pi again before it decides a dispatch. A missing
 * configured skill always asks (it may have been installed since). A missing built-in default
 * asks only once the list is {@link BUILTIN_SKILL_MISS_REFRESH_MS} old: on a machine without it
 * every pass would otherwise start pi for seconds just to fall back again. The fallback itself
 * matters only when the default is missing, and the same rule covers it.
 */
function cachedListIsStale(catalogue: SkillCatalogue, wanted: WantedSkills, now: number): boolean {
  const has = (name: string): boolean => catalogue.skills.some((skill) => skill.name === name);
  if ([...wanted.configured].some((name) => !has(name))) return true;
  if (!wanted.builtin || has(wanted.builtin)) return false;
  const age = now - Date.parse(catalogue.fetchedAt);
  return !(Number.isFinite(age) && age >= 0 && age < BUILTIN_SKILL_MISS_REFRESH_MS);
}

/**
 * Reads, without the queue lock, the skill catalogue of every project directory the todos picked
 * from an unlocked read of the queue may be dispatched in: once per directory, and once more,
 * fresh, when a cached list lacks a skill one of them resolves to (see {@link cachedListIsStale}).
 * pi is never started while the lock is held; the lock-holding dispatch only looks the answer up.
 * A queue or registry that cannot be read here yields an empty lookup: the locked pass reports
 * that error itself.
 */
export function prefetchSkillCatalogues(
  home: string,
  options: RunOptions,
  pick: (queue: TodoQueue) => TodoItem[],
  log: (line: string) => void = () => {},
): SkillLookup {
  const byCwd = new Map<string, SkillCatalogue>();
  const lookup: SkillLookup = (cwd) => byCwd.get(path.resolve(cwd)) ?? null;
  let queue: TodoQueue;
  let registry: ProjectRegistry | null;
  try {
    queue = loadTodos(home);
    registry = loadRegistry(home);
  } catch (e) {
    log(`không đọc trước được catalogue skill: ${errorText(e)}`);
    return lookup;
  }
  if (!registry) return lookup;
  const wanted = new Map<string, WantedSkills>();
  for (const item of pick(queue)) {
    const cwd = skillCwdOf(registry, item, home);
    if (!cwd) continue;
    const skills = wanted.get(cwd) ?? { configured: new Set<string>(), builtin: null };
    const resolved = resolveSkill(registry, item, queue);
    if (resolved.source === 'builtin') skills.builtin = skillNameOf(resolved.spec);
    else skills.configured.add(skillNameOf(resolved.spec));
    wanted.set(cwd, skills);
  }
  const load = skillCatalogueLoader(home, options);
  const now = (options.now ?? Date.now)();
  for (const [cwd, skills] of wanted) {
    let catalogue = load(cwd, false);
    if (catalogue.cached && !catalogue.error && cachedListIsStale(catalogue, skills, now)) catalogue = load(cwd, true);
    byCwd.set(cwd, catalogue);
  }
  return lookup;
}

/**
 * One dispatch path for both `run` and `--now`. Throws after recording a failure. Returns why the
 * todo was left untouched for the next pass, or null once it is dispatched: a todo added or edited
 * after the skill catalogues were read has no checked catalogue, and starting it unchecked would
 * break "a skill pi does not have never spawns a worker".
 */
function dispatchItem(queue: TodoQueue, item: TodoItem, ctx: DispatchContext): string | null {
  const skillCwd = skillCwdOf(ctx.registry, item, ctx.home);
  if (skillCwd && !ctx.skills(skillCwd)) {
    return `todo #${item.id}: catalogue skill của ${skillCwd} chưa được đọc ở lượt này (todo vừa thêm hoặc sửa); `
      + 'giữ ready, giao ở lượt sau';
  }
  const effective = resolveRunner(ctx.registry, item, queue);
  // The configured model is only the default the agent starts on: none configured means the
  // agent's own default, and the person may switch models inside the agent at any time.
  const model = effective.model;
  // A trace of the run that is starting; the next run resolves again, so this never locks it.
  item.model = model;
  item.effort = effective.effort;
  item.state = 'dispatching';
  item.error = null;
  item.warning = null;
  item.ranSkill = null;
  saveTodos(ctx.home, queue);
  try {
    const resolved = resolveProjects(ctx.registry, item.projects, ctx.home, ctx.repos);
    // Before any worktree exists: a skill pi cannot load must fail the todo, not start a worker.
    const skill = chooseWorkerSkill(resolveSkill(ctx.registry, item, queue), resolved[0].cwd, ctx.skills, item.id);
    item.warning = skill.warnings.length ? skill.warnings.join('; ') : null;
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
      // Kept as soon as it exists, so a later failure still lets retry/close clean it up.
      item.worktrees = extras.map((e) => e.path);
    }

    const main = resolved[0];
    const args = [
      'worktree', 'create',
      '--repo', `id:${main.repoId}`,
      '--name', item.name,
      '--no-parent',
      '--agent', item.agent,
    ];
    if (model) args.push('--model', model);
    if (effective.effort) args.push('--effort', effective.effort);
    // A project that stops finished workers gets a marker in the prompt, so the worker's own
    // session can be told apart from every subagent and fixer sharing the worktree.
    const marker = stopPolicyOf(ctx.registry, item.projects[0]).stopAfterDone ? sessionMarkerOf(item) : undefined;
    const previewBase = projectPreviewConfigOf(ctx.registry, item)?.base;
    args.push('--prompt', buildStartPrompt(item.brief, extras, marker, { skill: skill.spec, previewBase }), '--json');
    // What this run starts with, kept so a later config edit cannot rewrite it.
    item.ranSkill = skill.spec;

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
  return null;
}

export interface RunReport {
  maxParallel: number;
  active: number;
  completed: number[];
  interrupted: number[];
  blocked: number[];
  dispatched: number[];
}


/**
 * Records the worker's own session once, matched by the marker in its opening prompt. A subagent or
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
  agent: AgentRow | undefined,
  gitStatus: (worktree: string) => string,
): string | null {
  if (item.needsInput) return 'agent đang chờ người trả lời';
  if (item.pendingSend) return 'còn request chờ gửi';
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
 * a person can answer or a file can appear during the grace.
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
    const blocker = stopBlocker(item, findAgent(agents, item.worktreePath ?? ''), ctx.gitStatus);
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
      const again = stopBlocker(item, findAgent(fresh, item.worktreePath ?? ''), ctx.gitStatus);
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
  previewOf: (item: TodoItem) => PreviewProjectConfig | null;
  gitStatus: (worktree: string) => string;
  now: number;
  /** The registry as this pass read it, so the lifecycle policy comes from the same snapshot. */
  registry: ProjectRegistry | null;
  /** Set when the registry itself is broken: nothing can be decided, so nothing counts as done. */
  registryError?: string | null;
}

function finishContext(home: string, options: RunOptions, log: (line: string) => void): FinishContext {
  const read = registryFor(home, log);
  return {
    verifyOf: (item) => verifyConfigOf(read.registry, item),
    previewOf: (item) => projectPreviewConfigOf(read.registry, item),
    gitStatus: options.gitStatus ?? defaultGitStatus,
    now: (options.now ?? Date.now)(),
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
  const previewCfg = finish.previewOf(item);
  if (previewCfg || item.preview) {
    if (finish.verifyOf(item) && item.verify?.state !== 'passed') {
      item.state = 'work-done';
      item.error = null;
      report.completed.push(item.id);
      return;
    }
    const nowIso = new Date(finish.now).toISOString();
    if (item.preview) {
      item.preview.phases = recordPhaseTransitionTiming(item.preview.phases, 'fixing', 'linting', nowIso);
      item.preview.phase = 'linting';
      delete item.preview.workerPid;
    } else {
      item.preview = {
        ...blankPreviewData(previewCfg?.maxTestRounds ?? 3),
        phase: 'linting',
        phases: { lint: { startedAt: nowIso } },
      };
    }
    item.state = 'work-done';
    item.error = null;
    report.completed.push(item.id);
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
  skills: SkillLookup,
): void {
  if (isQueuePausedFor(queue)) return;
  let free = Math.max(0, queue.maxParallel - countActive(queue.items));
  if (free <= 0) return;
  const eligible = queue.items
    .filter((item) => isEligible(item, queue.items) && !isQueuePausedFor(queue, item.projects[0]))
    .sort((a, b) => ((b.priority ?? 0) - (a.priority ?? 0)) || (a.id - b.id));
  if (eligible.length === 0) return;
  const ctx = makeContext(home, options, skills);
  const capacity = capacityContext(home, options, log);
  for (const item of eligible) {
    if (free <= 0) break;
    warnLegacyModelFields(home, item, log);
    const admission = admissionFor(capacity, queue, item);
    if (!admission.ok) {
      // A full slot list just stops this pass; a cpu or disk shortfall is a wait state that the
      // next `todo run` retries, not a failure of the todo (R13b).
      if (admission.reason === 'over-slot') break;
      queueAsWaiting(home, queue, item, admission, log);
      continue;
    }
    try {
      const deferred = dispatchItem(queue, item, ctx);
      if (deferred) {
        log(deferred);
        continue;
      }
      report.dispatched.push(item.id);
      free--;
    } catch (e) {
      log(errorText(e));
    }
  }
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

/**
 * One pass: reconcile running items with `orca agent list`, free their slots, then
 * dispatch eligible items in id order until `maxParallel` is reached. Afterwards the project's
 * own verify commands run for every `work-done` todo whose capacity gate allows it. The chat message
 * about what changed goes out after the lock.
 */
export function runQueue(home: string, options: RunOptions = {}): RunReport {
  const log = options.log ?? (() => {});
  if (!fs.existsSync(todosPath(home))) {
    log(`no todo queue at ${todosPath(home)} — add one with: intec todo add --brief-file <f> --project <a>`);
    return {
      maxParallel: DEFAULT_MAX_PARALLEL, active: 0, completed: [], interrupted: [], blocked: [], dispatched: [],
    };
  }
  // pi takes seconds to list skills, so every catalogue this pass may need is read before the lock.
  const skills = prefetchSkillCatalogues(home, options, (queue) => (isQueuePausedFor(queue) ? [] : queue.items
    .filter((item) => isEligible(item, queue.items) && !isQueuePausedFor(queue, item.projects[0]))), log);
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
    // A reviewer an older intec started has nobody left to conclude it; stop it before it writes.
    stopLegacyReviewers(home, queue, options.cmd ?? orcaCommand(), options.run ?? execOrca, log);
    blockDependents(queue, report);
    // A worker that finished keeps its agent only until its project says it may go: record which
    // session it is, then stop it once the grace and the worktree agree.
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
    fillSlots(home, queue, options, report, log, skills);
    report.active = countActive(queue.items);
    saveTodos(home, queue);
    persistBundlesForCompleted(home, queue, report.completed, now);
    return { report, pending: pendingNotifications(queue, (item) => ciGateBlocks(finish.registry, item)), notifyPrompt: resolveNotifyPrompt(queue), toVerify: verifiableIds(queue) };
  });
  notifyThreads(home, pass.pending, options, log, new Date((options.now ?? Date.now)()).toISOString(), pass.notifyPrompt);
  // CI is read from the provider CLIs, so it never runs while the queue lock is held.
  pollTodoCi(home, options, log);

  // A verify never holds the queue lock while its commands run.
  for (const id of pass.toVerify) {
    try {
      const outcome = verifyTodo(home, id, { ...options, log });
      if (outcome.ran && outcome.item.state === 'done') pass.report.completed.push(id);
    } catch (e) {
      log(`todo #${id}: verify lỗi: ${errorText(e)}`);
    }
  }
  const hasPreviewWork = loadTodos(home).items.some((i) => Boolean(i.preview));
  if (hasPreviewWork || options.preview) {
    try {
      const previewRes = runPreviewPass(home, { ...options.preview, now: options.now, log });
      for (const bid of previewRes.blocked) {
        if (!pass.report.blocked.includes(bid)) pass.report.blocked.push(bid);
      }
    } catch (e) {
      log(`preview pass lỗi: ${errorText(e)}`);
    }
  }
  return pass.report;
}

/** Todos whose worker finished but the project's verify step has not concluded yet. */
export function verifiableIds(queue: TodoQueue): number[] {
  return queue.items
    .filter((i) => i.state === 'work-done' || i.state === 'verify-queued')
    .filter((i) => Boolean(i.worktreePath))
    .filter((i) => !(i.preview && i.verify?.state === 'passed'))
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
    if (item.state === 'done') tryPersistEvidenceBundle({ home, item, queue });
    return item;
  });
  log(`todo #${id}: verify ${plan.state}${plan.reason ? ` — ${plan.reason}` : ''}`);
  return { item: finished, ran: true };
}

/** What `--now` did with the todo. */
export interface DispatchNowResult {
  item: TodoItem;
  /** Why the todo was left for a later pass instead of started now; null once it is dispatched. */
  deferred: string | null;
}

/** `--now`: dispatch one item ahead of the queue; it still waits for a free slot and resources. */
export function dispatchNow(home: string, id: number, options: RunOptions = {}): DispatchNowResult {
  const log = options.log ?? (() => {});
  const skills = prefetchSkillCatalogues(home, options, (queue) => queue.items.filter((item) => item.id === id), log);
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
      return { item, deferred: item.error ?? `chờ tài nguyên (${admission.reason})` };
    }
    warnLegacyModelFields(home, item, log);
    const deferred = dispatchItem(queue, item, makeContext(home, options, skills));
    if (deferred) {
      log(deferred);
      return { item, deferred };
    }
    log(`dispatched #${id} via --now`);
    return { item, deferred: null };
  } finally {
    release();
  }
}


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
    persistBundlesForCompleted(home, queue, report.completed, (options.now ?? Date.now)());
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
    if (items.every((i) => WAIT_SUCCESS_STATES.includes(i.state) && !i.pendingSend && !ciGateBlocksOf(home, i))) {
      return { outcome: 'done', items };
    }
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
