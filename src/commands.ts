import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { AgentId, KitManifest, PiPackageEntry } from './types.js';
import { adapters, ALL_AGENTS } from './agents.js';
import { csvFlag } from './args.js';
import { loadManifest, saveManifest, destName } from './manifest.js';
import { configPath, loadConfig } from './config.js';
import { planAgent, applyPlan, type ApplyOptions, type Planned } from './sync.js';
import { applyPackages, packageSource, parseSource, planPackages, type PackageRow } from './packages.js';
import { renderTable } from './table.js';
import { previewLabel } from './preview.js';
import { planCoolifyOnboarding, renderPlan } from './onboarding.js';
import { LOCKFILE_NAME } from './lockfile.js';
import {
  findOnPath, listOrcaRepos, loadRegistry, registryPath, resolveOrcaExecutable, resolveProjects,
  saveRegistry, validateName, type ProjectRegistry,
} from './projects.js';
import { expandHome, globalPrefix } from './paths.js';
import {
  addTodo, approveTodo, cancelTodo, dispatchNow, loadTodos, probeNotifyThread, readBriefFile, requireTodo,
  replyTodo, resolveReviewer, resolveRunner, resolveTimer, retryTodo, reviewTodo, runQueue, sendTodo,
  startReviewAttempt,
  runPreviewPass, testTodo,
  todosNeedingInput, todosPath, todoShowLines, unblockTodo, updateQueueSettings, verifyConfigOf, verifyTodo,
  waitForTodos, REVIEW_DEFAULT_ROUNDS, REVIEW_MAX_ROUNDS, REVIEW_MAX_TURN_TIMEOUT_S, REVIEW_MIN_ROUNDS,
  REVIEW_MIN_TURN_TIMEOUT_S, TIMER_INTERVAL_MAX, TIMER_INTERVAL_MIN,
  WAIT_SUCCESS_STATES, type ReviewConfig, type TimerPatch, type TodoDefaults, type TodoItem, type TodoQueue,
  type WaitOutcome,
} from './todos.js';
import {
  QA_LABEL, applyReap, capacityOf, diskGate, execDocker, listStackContainers, pickVerifySlot, planReap,
  qaContainers, reapLine, suspectedOrphanStacks, verifyOutDir, type StackContainer,
} from './verify.js';
import { DEFAULT_HOST, DEFAULT_PORT, modeFromEnv, startWebServer, type Log, type WebServerHandle } from './dashboard/server.js';
import { assertPublicHosts } from './dashboard/authority.js';
import { loadAuth, promptNewPassword, setPassword, webConfigPath } from './dashboard/auth.js';
import {
  START_TIMEOUT_MS, STOP_TIMEOUT_MS, clearWebState, daemonStatus, displayHost, fetchHealth, followLog,
  isLoopback, pidAlive, readLog, readWebState, startDetached, stopDetached, waitForStopped, webLockPath,
  webLogPath, webStatePath, type WebState,
} from './dashboard/daemon.js';
import {
  installService, refreshService, runServiceCommand, serviceContext, serviceInstalled, servicePlan,
  serviceStatus, uninstallService, type CommandRunner, type ServicePlan,
} from './dashboard/service.js';
import { acquireFileLock } from './flock.js';
import { loadModels } from './dashboard/models.js';
import {
  parseSetupOptions, probeTools, runSetup, type SetupActions,
} from './setup.js';

export interface Ctx {
  kitRoot: string;
  home: string;
  bundled: boolean;
}

const PACKAGE_NAME = '@fms-software-team/intec-kit';

/** Commands that rewrite the kit itself only make sense in a git checkout. */
function requireCheckout(ctx: Ctx, cmd: string): void {
  if (ctx.bundled) {
    throw new Error(`${cmd} edits the kit and needs a git checkout of intec-kit; this kit comes from the installed package at ${ctx.kitRoot}`);
  }
}

const cfgFile = (ctx: Ctx) => configPath(ctx.kitRoot, ctx.bundled, ctx.home);

function selectedAdapters(ctx: Ctx, agentFlag?: string[]) {
  const config = loadConfig(cfgFile(ctx));
  const all = adapters(config.agents);
  const list = agentFlag
    ? all.filter((a) => agentFlag.includes(a.id))
    : all;
  if (agentFlag) {
    for (const id of agentFlag) {
      if (!ALL_AGENTS.includes(id as AgentId)) {
        throw new Error(`unknown agent "${id}" (expected: ${ALL_AGENTS.join(', ')})`);
      }
    }
  }
  return list.filter((a) => a.detect(ctx.home));
}

function baseOpts(ctx: Ctx, flags: Record<string, string | boolean>): Omit<ApplyOptions, 'adapter'> {
  return {
    kitRoot: ctx.kitRoot,
    manifest: loadManifest(ctx.kitRoot),
    home: ctx.home,
    only: flags.skill && typeof flags.skill === 'string'
      ? new Set(flags.skill.split(',').map((s) => s.trim()))
      : undefined,
    force: flags.force === true,
    dryRun: flags['dry-run'] === true,
  };
}

function actionLabel(p: Planned, dryRun: boolean): string {
  if (p.action === 'skip') return 'skip';
  return dryRun ? `would-${p.action}` : p.action;
}

function printPlan(agent: string, plan: Planned[], dryRun: boolean): { applied: number; skipped: number } {
  const rows = plan.map((p) => [
    p.type,
    p.dest,
    p.status,
    actionLabel(p, dryRun),
    p.note ?? '',
  ]);
  console.log(`\n${agent}`);
  console.log(renderTable(['type', 'name', 'status', 'action', 'note'], rows));
  return {
    applied: plan.filter((p) => p.action !== 'skip').length,
    skipped: plan.filter((p) => p.action === 'skip').length,
  };
}

interface PackageSummary {
  installed: number;
  blocked: number;
  failed: number;
}

function packageState(entry: PiPackageEntry): string {
  const ref = packageSource(entry);
  if (ref.extensions !== undefined) return 'filtered';
  const parsed = parseSource(ref.source);
  return parsed.version === undefined ? 'plain' : `pinned ${parsed.version}`;
}

function packageAction(row: PackageRow, dryRun: boolean): string {
  if (row.action === 'skip') return 'skip';
  return dryRun ? 'would-install' : 'install';
}

function printPackages(rows: PackageRow[], dryRun: boolean): void {
  console.log('\npi packages');
  console.log(renderTable(['type', 'name', 'status', 'action', 'note'], rows.map((row) => [
    'package',
    row.name,
    row.status,
    packageAction(row, dryRun),
    row.note,
  ])));
}

/** Read the machine's packages, print them and install the missing ones. */
function syncPackages(
  ctx: Ctx,
  manifest: KitManifest,
  agentRoot: string,
  dryRun: boolean,
): PackageSummary & { declared: number } {
  const rows = planPackages({ home: ctx.home, manifest });
  const summary = { installed: 0, blocked: 0, failed: 0, declared: rows.length };
  if (rows.length === 0) return summary;
  printPackages(rows, dryRun);
  if (dryRun) return summary;
  for (const result of applyPackages(rows, { agentRoot })) {
    if (result.status === 'installed') summary.installed++;
    else if (result.status === 'blocked') summary.blocked++;
    else if (result.status === 'failed') summary.failed++;
    if (result.status === 'blocked' || result.status === 'failed') {
      console.log(`  ${result.status === 'failed' ? '✗' : '!'} ${result.name}: ${result.note}`);
    }
  }
  return summary;
}

export function init(ctx: Ctx): void {
  const file = cfgFile(ctx);
  const config = loadConfig(file);
  const all = adapters(config.agents);
  const rows = all.map((a) => [
    a.id,
    a.detect(ctx.home) ? 'found' : 'not found',
    a.lockDir(ctx.home),
  ]);
  console.log(renderTable(['agent', 'status', 'root'], rows));
  if (fs.existsSync(file)) {
    console.log(`\n${file} already exists`);
  } else {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ agents: {} }, null, 2)}\n`);
    console.log(`\nwrote ${file} — edit to override dirs or disable agents`);
  }
}

export function list(ctx: Ctx): void {
  const m = loadManifest(ctx.kitRoot);
  const packages = m.piPackages ?? [];
  const count = `${m.resources.length} resources${packages.length ? `, ${packages.length} pi packages` : ''}`;
  console.log(`${m.name} v${m.version} — ${count} (${ctx.bundled ? 'package' : 'checkout'}: ${ctx.kitRoot})`);
  const rows = m.resources.map((r) => [
    r.type,
    r.path,
    destName(r),
    (r.targets ?? ALL_AGENTS).join(','),
    fs.existsSync(path.join(ctx.kitRoot, r.path)) ? 'ok' : 'MISSING',
  ]);
  console.log(renderTable(['type', 'path', 'installAs', 'targets', 'source'], rows));
  if (packages.length === 0) return;
  console.log('\npi packages');
  console.log(renderTable(['package', 'source', 'state'], packages.map((entry) => {
    const ref = packageSource(entry);
    return [parseSource(ref.source).name, ref.source, packageState(entry)];
  })));
}

export function status(ctx: Ctx, flags: Record<string, string | boolean>): void {
  const manifest = loadManifest(ctx.kitRoot);
  const opts = baseOpts(ctx, flags);
  for (const a of selectedAdapters(ctx, csvFlag(flags.agent))) {
    const { plan } = planAgent({ ...opts, manifest, adapter: a });
    printPlan(a.id, plan, true);
    if (a.id === 'pi') {
      const rows = planPackages({ home: ctx.home, manifest });
      if (rows.length) printPackages(rows, true);
    }
    const lock = path.join(a.lockDir(ctx.home), LOCKFILE_NAME);
    if (!fs.existsSync(lock)) console.log(`  (no ${LOCKFILE_NAME} yet)`);
  }
}

export function install(ctx: Ctx, flags: Record<string, string | boolean>): void {
  const opts = baseOpts(ctx, flags);
  const manifest = opts.manifest;
  const active = selectedAdapters(ctx, csvFlag(flags.agent));
  console.log(`${manifest.name} v${manifest.version}${opts.dryRun ? ' — DRY RUN' : ''}`);
  let totalApplied = 0, totalPruned = 0, totalSkipped = 0;
  const packages = { installed: 0, blocked: 0, failed: 0, declared: 0 };
  for (const a of active) {
    const o = { ...opts, adapter: a };
    const { plan, lockEntries } = planAgent(o);
    printPlan(a.id, plan, !!opts.dryRun);
    if (!opts.dryRun) {
      const r = applyPlan(o, plan, lockEntries);
      totalApplied += r.applied; totalPruned += r.pruned; totalSkipped += r.skipped;
    }
    // `--skill` filters resources, so it switches the package section off as well.
    if (a.id === 'pi' && typeof flags.skill !== 'string') {
      const summary = syncPackages(ctx, manifest, a.lockDir(ctx.home), !!opts.dryRun);
      packages.installed += summary.installed;
      packages.blocked += summary.blocked;
      packages.failed += summary.failed;
      packages.declared += summary.declared;
    }
  }
  if (!opts.dryRun) {
    const parts = [`${totalApplied} applied`, `${totalPruned} pruned`, `${totalSkipped} skipped`];
    if (packages.declared > 0) {
      parts.push(`${packages.installed} packages installed`, `${packages.blocked} blocked`, `${packages.failed} failed`);
    }
    console.log(`\n${parts.join(', ')}.`);
  }
  if (packages.failed > 0) process.exitCode = 1;
}

export function update(ctx: Ctx, flags: Record<string, string | boolean>): void {
  if (ctx.bundled) {
    updatePackage(ctx, flags);
    return;
  }
  if (flags['no-pull'] !== true && flags['dry-run'] !== true) {
    // Untracked files (e.g. local reports) cannot be lost by a fast-forward; git refuses on a clash itself.
    const dirty = execSync('git status --porcelain --untracked-files=no', { cwd: ctx.kitRoot, encoding: 'utf-8' }).trim();
    if (dirty) {
      throw new Error('kit repo has uncommitted changes — commit/stash before `intec update` (or use --no-pull)');
    }
    console.log('git pull --ff-only');
    execSync('git pull --ff-only', { cwd: ctx.kitRoot, stdio: 'inherit' });
  }
  install(ctx, flags);
}

const packageVersion = (root: string): string =>
  (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8')) as { version: string }).version;

/** Flags that `install` understands, forwarded to the freshly installed CLI. */
function installArgs(flags: Record<string, string | boolean>): string[] {
  const out: string[] = [];
  for (const key of ['agent', 'skill', 'home']) if (typeof flags[key] === 'string') out.push(`--${key}`, flags[key] as string);
  if (flags.force === true) out.push('--force');
  return out;
}

/**
 * Installs the latest published package over this one, then runs `install` in a new
 * process so the new CLI code applies the new kit; this process still holds the old code.
 */
function updatePackage(ctx: Ctx, flags: Record<string, string | boolean>): void {
  const prefix = globalPrefix(ctx.kitRoot);
  const npmArgs = ['install', '-g', '--prefix', prefix, `${PACKAGE_NAME}@latest`];
  const before = packageVersion(ctx.kitRoot);
  if (flags['dry-run'] === true) {
    console.log(`dry run — would run: npm ${npmArgs.join(' ')}\nthen install the updated kit; preview below uses the current ${before}`);
    install(ctx, flags);
    return;
  }
  console.log(`npm ${npmArgs.join(' ')}`);
  execFileSync('npm', npmArgs, { stdio: 'inherit', shell: process.platform === 'win32' });
  const after = packageVersion(ctx.kitRoot);
  console.log(before === after ? `${PACKAGE_NAME} already at ${after}` : `${PACKAGE_NAME} ${before} -> ${after}`);
  execFileSync(process.execPath, [path.join(ctx.kitRoot, 'dist', 'cli.js'), 'install', ...installArgs(flags)], { stdio: 'inherit' });
}

export function remove(ctx: Ctx, flags: Record<string, string | boolean>, positional: string[]): void {
  const name = positional[0];
  if (!name) throw new Error('usage: intec remove <name>');
  requireCheckout(ctx, 'remove');
  if (flags.agent !== undefined) throw new Error('remove changes the global manifest; --agent is not supported');
  const manifest = loadManifest(ctx.kitRoot);
  const removed = manifest.resources.filter((r) => destName(r) === name || r.path === name);
  if (removed.length === 0) throw new Error(`"${name}" not in manifest`);
  const dryRun = flags['dry-run'] === true;
  console.log(`removing ${name}: ${removed.length} manifest resource(s)${dryRun ? ' — DRY RUN' : ''}`);
  manifest.resources = manifest.resources.filter((r) => !removed.includes(r));
  if (!dryRun) saveManifest(ctx.kitRoot, manifest);
  const opts = { ...baseOpts(ctx, flags), manifest };
  const names = new Set(removed.map(destName));
  for (const a of selectedAdapters(ctx, undefined)) {
    const o = { ...opts, adapter: a, only: names };
    const { plan, lockEntries } = planAgent(o);
    for (const p of plan) {
      if (names.has(p.dest)) {
        console.log(`  ${a.id}: ${p.status} ${p.destPath || '(unsupported)'} ${p.note ?? ''}`);
      }
    }
    if (dryRun) continue;
    applyPlan(o, plan, lockEntries);
  }

  // --delete-source also removes the kit-side directory.
  for (const resource of removed) {
    const srcDir = path.join(ctx.kitRoot, resource.path);
    if (flags['delete-source'] === true) {
      if (!dryRun && fs.existsSync(srcDir)) fs.rmSync(srcDir, { recursive: true, force: true });
      console.log(`  source ${dryRun ? 'would delete' : 'deleted'}: ${srcDir}`);
    } else {
      console.log(`  source kept: ${srcDir} (--delete-source to remove)`);
    }
  }
  console.log(dryRun ? 'dry run — nothing changed' : `removed ${name}`);
}

const SKILL_TEMPLATE = `---
name: {{NAME}}
description: "TODO — one line, what it does and when to trigger."
---

# {{NAME}}

TODO: instructions.
`;

export function newSkill(ctx: Ctx, flags: Record<string, string | boolean>, positional: string[]): void {
  const name = positional[0];
  if (!name || !/^[a-z0-9][a-z0-9-]*$/.test(name)) {
    throw new Error('usage: intec new <name>  (lowercase-kebab)');
  }
  requireCheckout(ctx, 'new');
  const type = typeof flags.type === 'string' ? flags.type : 'skill';
  if (type !== 'skill' && type !== 'agent' && type !== 'rule') {
    throw new Error('intec new supports skill, agent, or rule; extensions require executable package sources');
  }
  const group = type === 'skill' ? 'skills' : `${type}s`;
  const dir = path.join(ctx.kitRoot, group, name);
  if (flags['dry-run'] === true) {
    console.log(`dry run — would create ${dir} and register in kit.manifest.json`);
    return;
  }
  if (fs.existsSync(dir)) throw new Error(`${dir} already exists`);
  fs.mkdirSync(dir, { recursive: true });
  if (type === 'skill') {
    fs.writeFileSync(path.join(dir, 'SKILL.md'), SKILL_TEMPLATE.replaceAll('{{NAME}}', name));
  } else {
    fs.writeFileSync(path.join(dir, `${name}.md`), `# ${name}\n\nTODO\n`);
  }
  const manifest = loadManifest(ctx.kitRoot);
  manifest.resources.push({
    type,
    path: path.relative(ctx.kitRoot, dir).split(path.sep).join('/'),
  });
  saveManifest(ctx.kitRoot, manifest);
  console.log(`created ${dir} and registered in kit.manifest.json`);
}



const PROJECT_USAGE = 'usage: intec project list|add <name> --cwd <path> [--role dev]|remove <name>|resolve <name[,name]> [--json]';

/** Registry commands are per-machine and work from any directory, not only the kit repo. */
export function project(home: string, flags: Record<string, string | boolean>, positional: string[]): void {
  const [sub, name] = positional;
  const json = flags.json === true;
  const file = registryPath(home);
  switch (sub) {
    case 'list': {
      const reg = loadRegistry(home);
      if (json) {
        console.log(JSON.stringify(reg?.sessions ?? [], null, 2));
        return;
      }
      if (!reg) {
        console.log(`no registry at ${file} — create one with: intec project add <name> --cwd <path>`);
        return;
      }
      const rows = reg.sessions.map((e) => [
        e.name, e.cwd, e.role, fs.existsSync(expandHome(e.cwd, home)) ? 'ok' : 'MISSING',
      ]);
      console.log(file);
      console.log(renderTable(['name', 'cwd', 'role', 'cwd state'], rows));
      return;
    }
    case 'add': {
      validateName(name);
      const cwd = typeof flags.cwd === 'string' ? flags.cwd : '';
      if (!cwd) throw new Error('intec project add requires --cwd <path>');
      if (!fs.existsSync(expandHome(cwd, home)) && flags.force !== true) {
        throw new Error(`${cwd} does not exist (use --force to register it anyway)`);
      }
      const reg: ProjectRegistry = loadRegistry(home) ?? { version: 1, sessions: [] };
      if (reg.sessions.some((e) => e.name === name)) throw new Error(`"${name}" already exists in ${file}`);
      reg.sessions.push({ name, cwd, role: typeof flags.role === 'string' ? flags.role : 'dev' });
      if (flags['dry-run'] === true) {
        console.log(`dry run — would add "${name}" to ${file}`);
        return;
      }
      saveRegistry(home, reg);
      console.log(`added "${name}" to ${file}`);
      return;
    }
    case 'remove': {
      validateName(name);
      const reg = loadRegistry(home);
      if (!reg || !reg.sessions.some((e) => e.name === name)) throw new Error(`"${name}" is not in ${file}`);
      reg.sessions = reg.sessions.filter((e) => e.name !== name);
      if (flags['dry-run'] === true) {
        console.log(`dry run — would remove "${name}" from ${file}`);
        return;
      }
      saveRegistry(home, reg);
      console.log(`removed "${name}" from ${file}`);
      return;
    }
    case 'resolve': {
      const names = csvFlag(name) ?? [];
      if (names.length === 0) throw new Error('usage: intec project resolve <name[,name]> [--json]');
      const reg = loadRegistry(home);
      if (!reg) throw new Error(`no registry at ${file}`);
      const resolved = resolveProjects(reg, names, home, listOrcaRepos());
      if (json) {
        console.log(JSON.stringify(resolved, null, 2));
        return;
      }
      console.log(renderTable(
        ['name', 'cwd', 'role', 'orca repo id', 'base'],
        resolved.map((r) => [r.name, r.cwd, r.role, r.repoId, r.baseRef ?? '(repo default)']),
      ));
      return;
    }
    default:
      throw new Error(PROJECT_USAGE);
  }
}

const TODO_USAGE = `usage: intec todo <command>

commands:
  add                   queue a settled brief: --brief-file <f>|- --project a[,b]
                        [--agent pi] [--name <name>]
                        [--after 1,2] [--notify-thread <id>] [--now] [--verify]
                        [--review] [--review-rounds <1-${REVIEW_DEFAULT_ROUNDS}>] [--review-agent <id>]
                        model/effort không truyền ở đây: khai runner:/review: trong
                        ~/.config/intec/projects.yaml hoặc đặt defaults ở intec web (Cài đặt)
  verify <id>           run the project's own verify: up/health/seed/test/down in the worker's
                        worktree, QA_* env, exit code decides (--json, --dry-run prints the plan)
  test <id>             one AI tester run against the todo's Coolify preview; the queue owns the
                        verdict and the evidence, and a stale --round is a no-op
  stack list            QA stacks (intec.qa=1) plus containers that look like forgotten stacks;
                        read only, nothing is ever removed by this command
  stack reap [--apply]  dry run by default: print the stacks the five reaper conditions pick;
                        --apply removes them (only containers labelled intec.qa=1)
  list                  queued work (--json, --all includes approved/cancelled)
  ask                   running agents waiting for you, with their question (--json)
  show <id>             one todo as a tree: state, branch, worktree and the review mail
  review <id>           run the two-session review now: one reviewer beside the worker
                        in the same worktree, exchanging mail until both agree;
                        opens a new attempt (--attempt <n> is the settled child's claim)
                        and runs it detached by default, so closing this terminal is safe
                        [--review-timeout <giây>] [--wait] (--wait keeps it in this process)
  reply <id> <answer>   type the answer into that agent's terminal and submit it
                        (or --text-file <f>|-)
  send <id> <request>   hand more work to a done/failed worker and run it again: types
                        into its live agent terminal, or launches an agent in its worktree
                        (or --text-file <f>|-); with no free slot the request waits on the
                        todo and the next: intec todo run sends it — --replace swaps the
                        request already waiting
  run                   one pass: reconcile running agents, then dispatch to fill slots;
                        reports done/failed/questions to each --notify-thread, one
                        message per thread; after defaults.notify.maxAttempts failures
                        (1..10, default 3) the event is marked notifyGaveUp and not retried;
                        then one step of each Coolify project's preview flow (push, draft PR,
                        preview build, AI test, review, PR ready)
  timer show            print the dispatch schedule: seconds between passes and the run window
  timer set             change it: [--interval <${TIMER_INTERVAL_MIN}-${TIMER_INTERVAL_MAX}>] [--window <HH:MM-HH:MM>|off]
                        (off or an empty window means 24/7; the next pass picks it up)
  notify-test           check the notify setup without sending: --thread <id> runs
                        openmausbot send --dry-run and prints the CLI and send id
  retry <id>            requeue a failed todo
  cancel <id>           cancel a ready/failed/blocked/done todo
  approve <id>          mark a done todo reviewed+merged, unlocking its dependents
  unblock <id>          requeue a blocked todo
  wait <id[,id]>        block until the todos finish: exit 0 done/approved,
                        2 failed/cancelled/blocked, 3 timeout, 4 an agent waits for you
                        [--timeout <s>] [--interval <s>] [--ignore-input] [--json]`;

function optionalFlag(flags: Record<string, string | boolean>, key: string): string | null {
  const value = flags[key];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function parseTodoId(value: string | undefined, usage: string): number {
  if (!value) throw new Error(usage);
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new Error(`todo id must be a positive integer, got "${value}"`);
  return id;
}

function parseAfter(value: string | boolean | undefined): number[] {
  if (typeof value !== 'string' || !value.trim()) return [];
  return value.split(',').map((part) => {
    const id = Number(part.trim());
    if (!Number.isInteger(id) || id <= 0) throw new Error(`--after expects todo ids, got "${part.trim()}"`);
    return id;
  });
}

function parseReviewRoundsFlag(value: string | null): number | undefined {
  if (!value) return undefined;
  const rounds = Number(value);
  if (!Number.isInteger(rounds) || rounds < REVIEW_MIN_ROUNDS || rounds > REVIEW_MAX_ROUNDS) {
    throw new Error(`--review-rounds must be an integer between ${REVIEW_MIN_ROUNDS} and ${REVIEW_MAX_ROUNDS}, got "${value}"`);
  }
  return rounds;
}

/** `--review-timeout` is per run; the stored default lives in `defaults.review.turnTimeoutSeconds`. */
function parseReviewTimeoutFlag(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (!Number.isInteger(seconds) || seconds < REVIEW_MIN_TURN_TIMEOUT_S || seconds > REVIEW_MAX_TURN_TIMEOUT_S) {
    throw new Error(`--review-timeout must be an integer number of seconds between ${REVIEW_MIN_TURN_TIMEOUT_S} and ${REVIEW_MAX_TURN_TIMEOUT_S}, got "${value}"`);
  }
  return seconds;
}

/** `--attempt` names the claim a detached child was spawned for; a person never needs it. */
function parseAttemptFlag(value: string | null): number | undefined {
  if (!value) return undefined;
  const attempt = Number(value);
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new Error(`--attempt must be a positive integer, got "${value}"`);
  }
  return attempt;
}

/** Model and effort are resolved at run time, so `todo add` refuses to pin them per todo. */
const RUN_MODEL_FLAGS: readonly string[] = ['model', 'effort', 'review-model', 'review-effort'];

function rejectRunModelFlags(flags: Record<string, string | boolean>): void {
  const named = RUN_MODEL_FLAGS.filter((key) => flags[key] !== undefined);
  if (named.length === 0) return;
  throw new Error(`intec todo add không nhận ${named.map((key) => `--${key}`).join(', ')}: `
    + 'model/effort được resolve lúc chạy từ ~/.config/intec/projects.yaml (runner:/review:) '
    + 'và defaults — khai ở đó hoặc ở intec web → Cài đặt');
}

/** Only flags the caller passed are stored; `--review` turns it on, `--review=off` turns it off. */
function reviewConfigFromFlags(flags: Record<string, string | boolean>): ReviewConfig | undefined {
  const rounds = parseReviewRoundsFlag(optionalFlag(flags, 'review-rounds'));
  const agent = optionalFlag(flags, 'review-agent');
  const model = optionalFlag(flags, 'review-model');
  const effort = optionalFlag(flags, 'review-effort');
  const raw = flags.review;
  let enabled: boolean | undefined;
  if (raw === true) enabled = true;
  else if (raw === 'off' || raw === 'false') enabled = false;
  if (enabled === undefined && rounds === undefined && !agent && !model && !effort) return undefined;
  return {
    ...(enabled === undefined ? {} : { enabled }),
    ...(rounds === undefined ? {} : { rounds }),
    ...(agent ? { agent } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}

function todoAdd(home: string, flags: Record<string, string | boolean>): void {
  const file = optionalFlag(flags, 'brief-file');
  if (!file) throw new Error(`intec todo add requires --brief-file <f>|-\n\n${TODO_USAGE}`);
  rejectRunModelFlags(flags);
  const review = reviewConfigFromFlags(flags);
  const item = addTodo(home, {
    projects: csvFlag(flags.project) ?? [],
    brief: readBriefFile(home, file),
    // Absent flags stay undefined so the queue defaults from `intec web` Settings apply.
    agent: optionalFlag(flags, 'agent') ?? undefined,
    name: optionalFlag(flags, 'name'),
    after: parseAfter(flags.after),
    // Kept raw so a blank value is rejected instead of silently dropping the thread.
    notifyThread: typeof flags['notify-thread'] === 'string' ? flags['notify-thread'] : undefined,
    review,
  });
  const { registry } = readRegistry(home);
  const queue = loadTodos(home);
  const effective = resolveRunner(registry, item, queue);
  const modelNote = effective.model
    ? ` (runner ${effective.model}${effective.effort ? `, effort ${effective.effort}` : ''})`
    : '';
  console.log(`todo #${item.id} added: ${item.name} [${item.projects.join(',')}]${modelNote} — ${item.state}`);
  if (flags.verify === true) console.log(`  verify: ${verifyNote(home, item)}`);
  if (item.notifyThread) console.log(`  reports to chat thread ${item.notifyThread} when it ends or asks`);
  if (!effective.model) {
    console.log('warning: chưa cấu hình model; todo sẽ không chạy cho tới khi khai runner.model trong ~/.config/intec/projects.yaml hoặc đặt defaults.model ở intec web (Cài đặt)');
  }
  if (flags.now !== true) {
    console.log('queued; intec web dispatches it at the next 90s pass (or run: intec todo run)');
    return;
  }
  const sent = dispatchNow(home, item.id, { log: (line) => console.log(line) });
  console.log(`dispatched #${sent.id} → ${sent.worktreePath ?? '(no path)'} (${sent.agent}${sent.branch ? `, ${sent.branch}` : ''})`);
}

/** Every notify field is explicit, so a script sees them even before the first report. */
function withNotifyState(item: TodoItem, queue: TodoQueue, registry: ProjectRegistry | null): Record<string, unknown> {
  return {
    ...item,
    verify: item.verify ?? null,
    verifySlot: item.verifySlot ?? null,
    verifyOut: item.verifyOut ?? null,
    notifyThread: item.notifyThread ?? null,
    notified: item.notified ?? [],
    notifyError: item.notifyError ?? null,
    notifyAttempts: item.notifyAttempts ?? 0,
    lastNotifyAt: item.lastNotifyAt ?? null,
    notifyGaveUp: item.notifyGaveUp ?? null,
    notifyGaveUpKey: item.notifyGaveUpKey ?? null,
    // A follow-up waiting for a slot, so a script sees the queue instead of only its absence.
    pendingSend: item.pendingSend ?? null,
    // The effective models of the next run, so a script never re-implements the precedence.
    runner: resolveRunner(registry, item, queue),
    reviewer: resolveReviewer(registry, item, queue),
  };
}

/** The registry as the CLI sees it: a broken file is reported, never read as "no verify block". */
function readRegistry(home: string): { registry: ProjectRegistry | null; error: string | null } {
  try {
    return { registry: loadRegistry(home), error: null };
  } catch (e) {
    return { registry: null, error: e instanceof Error ? e.message : String(e) };
  }
}

/** `--verify` states an intent; only a project that declares the block actually runs it. */
function verifyNote(home: string, item: TodoItem): string {
  const { registry, error } = readRegistry(home);
  if (error) return `registry không đọc được: ${error}`;
  const config = verifyConfigOf(registry, item);
  if (!config) return `dự án "${item.projects[0]}" chưa khai verify: trong projects.yaml — bỏ qua bước verify`;
  return `${config.kind} · test "${config.test}" chạy sau khi worker xong`;
}

function todoVerify(home: string, arg: string | undefined, flags: Record<string, string | boolean>): void {
  const id = parseTodoId(arg, 'usage: intec todo verify <id> [--dry-run] [--json]');
  if (flags['dry-run'] === true) {
    verifyDryRun(home, id);
    return;
  }
  const outcome = verifyTodo(home, id, { log: (line) => console.log(line) });
  const item = outcome.item;
  if (!outcome.ran && !item.verify) {
    console.log(`#${id}: dự án chưa khai verify: — không có gì để chạy`);
    return;
  }
  if (flags.json === true) {
    console.log(JSON.stringify({
      id: item.id, state: item.state, verify: item.verify ?? null, verifySlot: item.verifySlot ?? null,
      verifyOut: item.verifyOut ?? null, error: item.error,
    }, null, 2));
    return;
  }
  for (const line of todoShowLines(item, loadTodos(home), readRegistry(home).registry)) console.log(line);
  if (item.verify?.state !== 'passed') process.exitCode = 1;
}

/**
 * Prints the plan and runs nothing: the ceiling, the port slot, the disk gate and every command
 * the project declared. For a `kind: none` project it says so, because "no stack" is a decision.
 */
function verifyDryRun(home: string, id: number): void {
  const item = requireTodo(loadTodos(home), id);
  const { registry, error } = readRegistry(home);
  if (error) {
    console.log(`#${id}: registry không đọc được: ${error}`);
    process.exitCode = 1;
    return;
  }
  const config = verifyConfigOf(registry, item);
  if (!config) {
    console.log(`#${id}: dự án "${item.projects[0]}" chưa khai verify: — không có gì để chạy`);
    return;
  }
  const capacity = capacityOf(registry ?? {});
  console.log(diskGate(capacity.disk_floor_gb, { docker: execDocker }).detail);
  const usedSlots = loadTodos(home).items
    .filter((i) => i.id !== id && i.verify?.state === 'running' && typeof i.verifySlot === 'number')
    .map((i) => i.verifySlot as number);
  const slot = pickVerifySlot({ ports: config.ports, capacity, usedSlots });
  console.log(`#${id} ${item.name} · ${config.kind} · worktree ${item.worktreePath ?? '-'}`);
  if (config.kind === 'none') console.log('không có stack, dùng test đơn vị');
  else console.log(`${config.kind}: up → health → seed → test${config.warm ? '' : ' → down'}`);
  for (const step of ['up', 'health', 'seed', 'test', 'down'] as const) {
    const command = config[step];
    if (command) console.log(`  ${step}: ${command}`);
  }
  const outDir = verifyOutDir(home, id, new Date());
  console.log(`  slot ${slot ?? '(hết slot)'} · QA_PROJECT ${config.namespace}-${slot ?? '?'} · out ${outDir}`);
  console.log('dry-run: chưa chạy lệnh nào');
}

/** Read-only by default; only containers that carry `intec.qa=1` can ever be removed. */
function todoStack(home: string, flags: Record<string, string | boolean>, args: string[]): void {
  const action = args[0];
  const usage = 'usage: intec todo stack list | intec todo stack reap [--apply]';
  if (action !== 'list' && action !== 'reap') throw new Error(usage);
  const { registry, error } = readRegistry(home);
  if (error) console.log(`registry không đọc được, dùng capacity mặc định: ${error}`);
  const capacity = capacityOf(registry ?? {});
  const docker = execDocker;
  const listed = listStackContainers(docker);
  if (listed.error) {
    console.log(`docker: ${listed.error}`);
    process.exitCode = 1;
    return;
  }
  const gate = diskGate(capacity.disk_floor_gb, { docker });
  console.log(gate.detail);
  const containers = listed.containers;
  const running = containers.filter((c) => c.state === 'running');
  const qa = qaContainers(containers);
  if (action === 'list') {
    console.log(`${containers.length} container, ${running.length} đang chạy, ${qa.length} có nhãn ${QA_LABEL}=1`);
    console.log('QA stacks (chỉ những container này mới có thể bị reaper dọn):');
    console.log(renderTable(['name', 'state', 'image', 'todo', 'age'], qa.map(stackRow)));
    const suspects = suspectedOrphanStacks(containers);
    console.log(`nghi stack bỏ quên (không có nhãn, ${suspects.length}) — chỉ để đọc, không bao giờ tự dọn:`);
    console.log(renderTable(['name', 'state', 'image', 'compose project', 'age'], suspects.map((c) => [
      c.name, c.state, c.image, c.labels['com.docker.compose.project'] ?? '-', c.status || c.createdAt,
    ])));
    return;
  }
  const queue = fs.existsSync(todosPath(home)) ? loadTodos(home) : null;
  const todoState = (id: number): string | null => queue?.items.find((i) => i.id === id)?.state ?? null;
  const plan = planReap({
    containers, capacity, todoState, now: Date.now(), freeDiskGb: gate.freeGb,
  });
  if (plan.length === 0) {
    console.log('không có stack QA nào cần dọn');
    return;
  }
  for (const candidate of plan) console.log(reapLine(candidate));
  if (flags.apply !== true) {
    console.log(`dry-run: ${plan.length} stack sẽ dọn, chưa xoá gì (thêm --apply để dọn thật)`);
    return;
  }
  const result = applyReap(plan, docker);
  for (const name of result.reaped) console.log(`đã dọn: ${name}`);
  for (const failure of result.failed) console.log(`không dọn được ${failure.name}: ${failure.error}`);
  if (result.failed.length) process.exitCode = 1;
}

function stackRow(container: StackContainer): string[] {
  const todo = container.labels['intec.todo'] ?? '-';
  return [container.name, container.state, container.image, todo, container.status || container.createdAt];
}

function todoList(home: string, flags: Record<string, string | boolean>): void {
  const queue = loadTodos(home);
  const { registry } = readRegistry(home);
  const items = flags.all === true
    ? queue.items
    : queue.items.filter((i) => i.state !== 'approved' && i.state !== 'cancelled');
  if (flags.json === true) {
    console.log(JSON.stringify({
      version: queue.version,
      maxParallel: queue.maxParallel,
      items: items.map((item) => withNotifyState(item, queue, registry)),
    }, null, 2));
    return;
  }
  const active = queue.items.filter((i) => i.state === 'running').length;
  console.log(`${todosPath(home)} — ${queue.items.length} item(s), slots ${active}/${queue.maxParallel}`);
  if (items.length === 0) {
    console.log('  (nothing to show)');
    return;
  }
  console.log(renderTable(
    ['id', 'state', 'projects', 'name', 'model', 'after', 'worktree', 'verify', 'review', 'send', 'notify', 'note'],
    items.map((i) => [
      `#${i.id}`,
      todoStateCell(i),
      i.projects.join(','),
      i.name,
      // Runner model of the next run; a reviewer that uses the same one adds nothing.
      resolveRunner(registry, i, queue).model ?? '-',
      i.after.map((n) => `#${n}`).join(' ') || '-',
      i.worktreePath ?? '-',
      i.verify ? `${i.verify.state}${i.verifySlot === undefined ? '' : `@${i.verifySlot}`}` : '-',
      reviewStateLabel(i.review?.state ?? null),
      // A follow-up waiting for a slot; the next `todo run` sends it.
      i.pendingSend ? `chờ ${clockOf(i.pendingSend.at)}` : '-',
      // A short marker only; the full error stays in the note column and in list --json.
      notifyMarker(i),
      i.state === 'running' && i.needsInput ? `intec todo ask / reply ${i.id}` : i.error ?? '',
    ]),
  ));
}

/** The state cell: a preview substate rides beside the top-level state, nothing else changes. */
function todoStateCell(item: TodoItem): string {
  const label = previewLabel(item.preview);
  if (item.preview) return label ? `${item.state} (${label})` : item.state;
  return item.state === 'running' && item.needsInput ? 'running (chờ bạn)' : item.state;
}

/** Local wall-clock HH:MM of a queue timestamp; an unparsable one prints no time at all. */
function clockOf(iso: string): string {
  const at = Date.parse(iso);
  return Number.isFinite(at) ? new Date(at).toTimeString().slice(0, 5) : '?';
}

/** Table cell for the review column: absent means no review, `queued` reads as waiting. */
function reviewStateLabel(state: string | null): string {
  if (!state) return '-';
  return state === 'queued' ? 'cho-review' : state;
}

/** One table cell: `bỏ` once the queue gave up, `!<attempts>` while it still retries, `-` otherwise. */
function notifyMarker(item: TodoItem): string {
  if (item.notifyGaveUp) return 'bỏ';
  if (item.notifyError) return `!${item.notifyAttempts ?? 1}`;
  return '-';
}

function todoShow(home: string, arg: string | undefined): void {
  const id = parseTodoId(arg, 'usage: intec todo show <id>');
  const queue = loadTodos(home);
  const { registry } = readRegistry(home);
  for (const line of todoShowLines(requireTodo(queue, id), queue, registry)) console.log(line);
}

/**
 * The manual entry point: ignores `review.enabled` but still refuses a todo that is running.
 * Detached by default, because a review outlives the terminal that asked for it; `--wait` keeps
 * the old foreground behaviour for a person who wants the tree printed in place.
 */
function todoReview(home: string, arg: string | undefined, flags: Record<string, string | boolean>): void {
  const usage = 'usage: intec todo review <id> [--wait] [--review-timeout <giây>] [--attempt <n>]';
  const id = parseTodoId(arg, usage);
  const seconds = parseReviewTimeoutFlag(optionalFlag(flags, 'review-timeout'));
  const attempt = parseAttemptFlag(optionalFlag(flags, 'attempt'));
  const runFlags = {
    log: (line: string) => console.log(line),
    ...(seconds === undefined ? {} : { reviewTimeoutMs: seconds * 1000 }),
    ...(attempt === undefined ? {} : { attempt }),
  };
  if (flags.wait === true) {
    const item = reviewTodo(home, id, runFlags);
    const review = item.review;
    console.log(`review #${item.id}: ${review?.state ?? 'idle'} attempt ${review?.attempt ?? 0} — ${review?.messages.length ?? 0} mail, ${review?.round ?? 0} round(s)`);
    for (const line of todoShowLines(item, loadTodos(home), readRegistry(home).registry)) console.log(line);
    return;
  }
  const started = startReviewAttempt(home, id, runFlags);
  if (started.pid === null) {
    const reason = started.item.review?.error ?? 'không spawn được tiến trình review';
    console.log(`review #${id}: blocked attempt ${started.attempt} — ${reason}`);
    console.log(`  log ${started.logPath}`);
    process.exitCode = 1;
    return;
  }
  console.log(`review #${id}: queued attempt ${started.attempt} (pid ${started.pid}) — chạy nền, đóng terminal vẫn tiếp tục`);
  console.log(`  log ${started.logPath}`);
  console.log(`  xem: intec todo show ${id}`);
}

function todoAsk(home: string, flags: Record<string, string | boolean>): void {
  const json = flags.json === true;
  const items = todosNeedingInput(home, { log: (line) => console.error(line) });
  if (json) {
    console.log(JSON.stringify({
      items: items.map((i) => ({
        id: i.id, name: i.name, question: i.question ?? null, worktreePath: i.worktreePath, orcaSessionId: i.orcaSessionId,
      })),
    }, null, 2));
    return;
  }
  if (items.length === 0) {
    console.log('không có agent nào đang chờ bạn');
    return;
  }
  for (const i of items) {
    console.log(`#${i.id} ${i.name} — ${i.worktreePath ?? '(no worktree)'}`);
    const question = i.question ?? '(Orca không gửi kèm tin nhắn cuối; đọc bằng: orca agent read orca_session_id:<id>)';
    console.log(question.split('\n').map((line) => `  ${line}`).join('\n'));
    if (i.orcaSessionId) console.log(`  ↳ xem thêm: orca agent read orca_session_id:${i.orcaSessionId} --limit 5`);
    console.log(`  ↳ trả lời: intec todo reply ${i.id} "<câu trả lời>"`);
    console.log('');
  }
}

function todoReply(home: string, flags: Record<string, string | boolean>, args: string[]): void {
  const usage = 'usage: intec todo reply <id> <answer> | intec todo reply <id> --text-file <f>|-';
  const id = parseTodoId(args[0], usage);
  const file = optionalFlag(flags, 'text-file');
  const inline = args.slice(1).join(' ');
  if (file && inline.trim()) throw new Error(`give the answer inline or with --text-file, not both\n\n${usage}`);
  const answer = file ? readBriefFile(home, file) : inline;
  if (!answer.trim()) throw new Error(usage);
  const { item, terminal } = replyTodo(home, id, answer);
  console.log(`replied to #${item.id} (${item.name}) via ${terminal}`);
}

function todoSend(home: string, flags: Record<string, string | boolean>, args: string[]): void {
  const usage = 'usage: intec todo send <id> <request> | intec todo send <id> --text-file <f>|- [--replace]';
  const id = parseTodoId(args[0], usage);
  const file = optionalFlag(flags, 'text-file');
  const inline = args.slice(1).join(' ');
  if (file && inline.trim()) throw new Error(`give the request inline or with --text-file, not both\n\n${usage}`);
  const request = file ? readBriefFile(home, file) : inline;
  if (!request.trim()) throw new Error(usage);
  const result = sendTodo(home, id, request, { replace: flags.replace === true });
  if (result.via === 'queued') {
    const pending = result.item.pendingSend;
    console.log(`todo #${result.item.id}: ${pending?.reason ?? 'chưa có slot'} — queued, sẽ gửi khi có slot`);
    console.log(`  từ ${pending?.at ?? 'bây giờ'}; gửi lại để thay bằng --replace`);
    console.log(`  lượt todo run kế tiếp gửi nó; xem hàng chờ: intec todo show ${result.item.id}`);
    return;
  }
  const where = result.via === 'terminal'
    ? `typed into its agent (${result.terminal})`
    : `started a new ${result.item.agent} agent in ${result.item.worktreePath ?? '(no worktree)'}`;
  console.log(`sent to #${result.item.id} (${result.item.name}) — ${where}`);
  console.log(`  state → ${result.item.state}`);
  if (result.item.review?.reopen) {
    console.log(`  review blocked → đã mở lại attempt kế tiếp; chạy: intec todo review ${result.item.id}`);
  }
  console.log(`  follow it with: intec todo wait ${result.item.id}`);
}

/** `intec todo notify-test`: proves the notify path works without posting a message. */
function todoNotifyTest(home: string, flags: Record<string, string | boolean>): void {
  const thread = optionalFlag(flags, 'thread');
  if (!thread) throw new Error('usage: intec todo notify-test --thread <chat-thread-id>');
  const probe = probeNotifyThread(home, thread);
  console.log(`thread: ${thread}`);
  console.log(`openmausbot: ${probe.cli ?? '(not found)'}`);
  console.log(`send-id: ${probe.sendId}`);
  if (probe.output) console.log(probe.output.split('\n').map((line) => `  ${line}`).join('\n'));
  if (!probe.ok) {
    console.log('notify: FAILED — nothing was sent');
    process.exitCode = 1;
    return;
  }
  console.log('notify: dry-run ok — nothing was sent');
}

async function todoRun(home: string): Promise<void> {
  const report = runQueue(home, { log: (line) => console.log(line) });
  const queue = loadTodos(home);
  for (const id of report.dispatched) {
    const item = queue.items.find((i) => i.id === id);
    if (item) {
      console.log(`  dispatched #${id} → ${item.worktreePath ?? '(no path)'} (${item.agent}${item.branch ? `, ${item.branch}` : ''})`);
    }
  }
  if (report.completed.length) console.log(`  done: ${report.completed.map((n) => `#${n}`).join(', ')}`);
  if (report.blocked.length) console.log(`  blocked: ${report.blocked.map((n) => `#${n}`).join(', ')}`);
  if (report.interrupted.length) {
    console.log(`  interrupted: ${report.interrupted.map((n) => `#${n}`).join(', ')} — check Orca, then retry`);
  }
  console.log(`slots: ${report.active}/${report.maxParallel}`);
  // The preview flow talks HTTP, so it runs after the synchronous dispatch part of the pass.
  const preview = await runPreviewPass(home, { log: (line) => console.log(line) });
  if (preview.advanced.length) console.log(`  preview: ${preview.advanced.map((n) => `#${n}`).join(', ')}`);
}

/** One tester run; the detached child the queue spawned calls exactly this. */
function todoTest(home: string, arg: string | undefined, flags: Record<string, string | boolean>): void {
  const usage = 'usage: intec todo test <id> [--round <n>]';
  const id = parseTodoId(arg, usage);
  const rawRound = optionalFlag(flags, 'round');
  const round = rawRound === null ? undefined : Number(rawRound);
  if (round !== undefined && (!Number.isInteger(round) || round <= 0)) {
    throw new Error(`--round must be a positive integer, got "${rawRound}"`);
  }
  const item = testTodo(home, id, { round, log: (line) => console.log(line) });
  const queue = loadTodos(home);
  for (const line of todoShowLines(item, queue, readRegistry(home).registry)) console.log(line);
}

/** `intec todo timer`: the dispatch schedule the `intec web` runner reads on every pass. */
function todoTimer(home: string, flags: Record<string, string | boolean>, args: string[]): void {
  const usage = `usage: intec todo timer <show|set>
  show                  print the dispatch schedule
  set                   [--interval <${TIMER_INTERVAL_MIN}-${TIMER_INTERVAL_MAX}>] [--window <HH:MM-HH:MM>|off]`;
  const [action] = args;
  if (action === 'show') {
    const timer = resolveTimer(loadTodos(home).timer);
    console.log(`file: ${todosPath(home)}`);
    console.log(`interval: ${timer.intervalSeconds}s`);
    console.log(`window: ${timer.window ?? '24/7'}`);
    return;
  }
  if (action !== 'set') throw new Error(usage);
  const rawInterval = optionalFlag(flags, 'interval');
  const rawWindow = optionalFlag(flags, 'window');
  if (rawInterval === null && rawWindow === null) throw new Error(usage);
  const patch: TimerPatch = {};
  if (rawInterval !== null) {
    const intervalSeconds = Number(rawInterval);
    if (!Number.isInteger(intervalSeconds)
      || intervalSeconds < TIMER_INTERVAL_MIN || intervalSeconds > TIMER_INTERVAL_MAX) {
      throw new Error(`--interval must be an integer between ${TIMER_INTERVAL_MIN} and ${TIMER_INTERVAL_MAX} seconds, got "${rawInterval}"`);
    }
    patch.intervalSeconds = intervalSeconds;
  }
  // `off` is the only way to pass an empty value, since an empty flag is a parse error.
  if (rawWindow !== null) patch.window = rawWindow.toLowerCase() === 'off' ? null : rawWindow;
  const timer = resolveTimer(updateQueueSettings(home, { timer: patch }).timer);
  console.log(`timer saved: interval ${timer.intervalSeconds}s, window ${timer.window ?? '24/7'}`);
}

function todoStateChange(home: string, sub: string, arg: string | undefined): void {
  const id = parseTodoId(arg, `usage: intec todo ${sub} <id>`);
  let item: TodoItem;
  if (sub === 'retry') item = retryTodo(home, id);
  else if (sub === 'cancel') item = cancelTodo(home, id);
  else item = unblockTodo(home, id);
  console.log(`${sub}: #${item.id} → ${item.state}`);
  if (sub === 'retry') console.log('  the next run dispatches it when a slot frees');
}

function todoApprove(home: string, arg: string | undefined): void {
  const id = parseTodoId(arg, 'usage: intec todo approve <id>');
  const { item, unlocked } = approveTodo(home, id);
  console.log(`approved #${item.id} (${item.name}) — reviewed and merged`);
  for (const next of unlocked) console.log(`  unlocked #${next.id} (${next.name}) — ready to dispatch`);
}

/** Exit codes `todo wait` returns, so a coordinator can branch without parsing output. */
export const WAIT_EXIT_CODES: Record<WaitOutcome, number> = { done: 0, failed: 2, timeout: 3, 'needs-input': 4 };

function secondsFlag(flags: Record<string, string | boolean>, key: string): number | undefined {
  const value = optionalFlag(flags, key);
  if (value === null) return undefined;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) throw new Error(`--${key} expects seconds (>= 0), got "${value}"`);
  return seconds * 1000;
}

async function todoWait(home: string, flags: Record<string, string | boolean>, args: string[]): Promise<void> {
  const usage = 'usage: intec todo wait <id[,id]> [--timeout <s>] [--interval <s>] [--json]';
  const ids = args.flatMap((a) => a.split(',')).map((s) => s.trim()).filter(Boolean).map((s) => parseTodoId(s, usage));
  if (ids.length === 0) throw new Error(usage);
  const json = flags.json === true;
  const timeoutMs = secondsFlag(flags, 'timeout');
  const intervalMs = secondsFlag(flags, 'interval');
  const result = await waitForTodos(home, ids, {
    timeoutMs,
    intervalMs,
    ignoreInput: flags['ignore-input'] === true,
    // JSON mode prints one document at the end; progress goes to stderr so stdout stays parseable.
    log: (line) => (json ? console.error(line) : console.log(line)),
    onChange: json ? undefined : (item, previous) => {
      const note = item.error ? ` — ${item.error}` : '';
      console.log(`#${item.id} ${item.name}: ${previous ? `${previous} → ` : ''}${item.state}${note}`);
    },
  });
  if (json) {
    console.log(JSON.stringify({
      outcome: result.outcome,
      items: result.items.map((i) => ({
        id: i.id, name: i.name, state: i.state, error: i.error, worktreePath: i.worktreePath, branch: i.branch,
        needsInput: i.needsInput === true, question: i.question ?? null,
      })),
    }, null, 2));
  } else if (result.outcome === 'done') {
    console.log(`done: ${result.items.map((i) => `#${i.id}`).join(', ')}`);
  } else if (result.outcome === 'failed') {
    const bad = result.items.filter((i) => !WAIT_SUCCESS_STATES.includes(i.state));
    console.log(`ended without success: ${bad.map((i) => `#${i.id} ${i.state}`).join(', ')}`);
  } else if (result.outcome === 'needs-input') {
    const waiting = result.items.filter((i) => i.state === 'running' && i.needsInput);
    console.log(`waiting for you: ${waiting.map((i) => `#${i.id}`).join(', ')} — read with: intec todo ask, answer with: intec todo reply <id> "<answer>"`);
  } else {
    console.log(`timed out: ${result.items.map((i) => `#${i.id} ${i.state}`).join(', ')}`);
  }
  process.exitCode = WAIT_EXIT_CODES[result.outcome];
}

/** Queue commands are per-machine and work from any directory, like `project`. */
export function todo(home: string, flags: Record<string, string | boolean>, positional: string[]): void | Promise<void> {
  const [sub, arg] = positional;
  switch (sub) {
    case 'add':
      todoAdd(home, flags);
      return;
    case 'list':
      todoList(home, flags);
      return;
    case 'ask':
      todoAsk(home, flags);
      return;
    case 'show':
      todoShow(home, arg);
      return;
    case 'review':
      todoReview(home, arg, flags);
      return;
    case 'reply':
      todoReply(home, flags, positional.slice(1));
      return;
    case 'send':
      todoSend(home, flags, positional.slice(1));
      return;
    case 'run':
      return todoRun(home);
    case 'test':
      todoTest(home, arg, flags);
      return;
    case 'timer':
      todoTimer(home, flags, positional.slice(1));
      return;
    case 'notify-test':
      todoNotifyTest(home, flags);
      return;
    case 'verify':
      todoVerify(home, arg, flags);
      return;
    case 'stack':
      todoStack(home, flags, positional.slice(1));
      return;
    case 'retry':
    case 'cancel':
    case 'unblock':
      todoStateChange(home, sub, arg);
      return;
    case 'approve':
      todoApprove(home, arg);
      return;
    case 'wait':
      return todoWait(home, flags, positional.slice(1));
    default:
      throw new Error(TODO_USAGE);
  }
}

const COOLIFY_USAGE = `usage: intec coolify plan <repo> [--json]
  plan <repo>           dry-run onboarding plan for Coolify PR previews: repo facts, external
                        dependency inventory, secret warnings, test DB/account scripts, steps
                        and the coolify block to add after a successful smoke test
  --json                print the plan as JSON instead of the readable report
  --tenant <label>      tenant code / first hostname label (must be a DNS label)
  --preview-domain <d>  domain preview hosts live under (default: <preview-domain>)
  --https-port <n>      HTTPS port behind Traefik (default 9443)
  --app-name <name>     Coolify application name (default: the repo directory name)`;

/** `intec coolify`: agent-side onboarding for the preview flow. Nothing is created here. */
export function coolify(
  _home: string,
  flags: Record<string, string | boolean>,
  positional: string[],
): void {
  const [sub, repo] = positional;
  if (sub !== 'plan' || !repo) throw new Error(COOLIFY_USAGE);
  if (!fs.existsSync(repo) || !fs.statSync(repo).isDirectory()) {
    throw new Error(`not a directory: ${repo}`);
  }
  const tenant = optionalFlag(flags, 'tenant');
  const domain = optionalFlag(flags, 'preview-domain');
  const port = optionalFlag(flags, 'https-port');
  const appName = optionalFlag(flags, 'app-name');
  const plan = planCoolifyOnboarding(repo, {
    ...(tenant ? { tenantHostPrefix: tenant } : {}),
    ...(domain ? { previewDomain: domain } : {}),
    ...(port ? { httpsPort: Number(port) } : {}),
    ...(appName ? { appName } : {}),
  });
  if (flags.json === true) {
    console.log(JSON.stringify(plan, null, 2));
  } else {
    console.log(renderPlan(plan));
  }
  if (plan.decision !== 'ok') process.exitCode = 1;
}

const WEB_USAGE = `usage: intec web [command] [options]

commands:
  (không có)            chạy foreground trên 127.0.0.1:4317
  start                 chạy nền; trả về khi /healthz đã trả 200
  stop                  dừng tiến trình nền (control endpoint, fallback SIGTERM)
  status                xem tiến trình nền còn sống và /healthz
  restart               stop rồi start
  logs                  in log nền (--lines <n>, --follow)
  passwd                đặt/đổi mật khẩu (TTY không echo, hoặc --password-stdin)
  service install       cài service tự khởi động (systemd/launchd/Task Scheduler)
  service uninstall     gỡ service
  service status        trạng thái service đã cài

options:
  --port <n>        cổng (mặc định 4317; không tự đổi khi bận)
  --host <addr>     địa chỉ bind (mặc định 127.0.0.1; 0.0.0.0 để mở LAN)
  --public-host <authority>  tên miền công khai đứng sau tunnel/proxy (v.d. intec.example.com; lặp lại được)
  --password-stdin  passwd: đọc mật khẩu từ stdin thay vì TTY
  --lines <n>       logs: số dòng cuối (mặc định 50)
  --follow          logs: theo dõi tiếp sau khi in
  --dry-run         service: chỉ in file và lệnh, không ghi, không gọi service manager`;

function webPort(flags: Record<string, string | boolean>): number {
  const raw = typeof flags.port === 'string' ? flags.port.trim() : '';
  if (raw === '') return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${WEB_USAGE}\n--port phải là số nguyên 1..65535, nhận "${raw}"`);
  }
  return port;
}

function webHost(flags: Record<string, string | boolean>): string {
  const raw = typeof flags.host === 'string' ? flags.host.trim() : '';
  return raw === '' ? DEFAULT_HOST : raw;
}

/** Every `--public-host` value, in order and canonicalized; a bad one stops the command here. */
function webPublicHosts(flags: Record<string, string | boolean>, repeated: Record<string, string[]>): string[] {
  const raw = repeated['public-host']
    ?? (typeof flags['public-host'] === 'string' ? [flags['public-host']] : []);
  return assertPublicHosts(raw);
}

/** `restart` keeps the hosts it already had when the new call names none. */
export function resolveRestartPublicHosts(requested: string[], previous: string[] | undefined): string[] {
  return requested.length > 0 ? requested : previous ?? [];
}

/**
 * The installed unit already carries the allowlist, so a flag that would change it has to go
 * through `service install` instead of being silently dropped.
 */
export function refusePublicHostChange(command: string, installed: boolean, publicHosts: string[]): void {
  if (!installed || publicHosts.length === 0) return;
  const flags = publicHosts.map((host) => `--public-host ${host}`).join(' ');
  throw new Error(
    `service đã cài nên danh sách public host nằm trong file service: chạy \`intec web service install ${flags}\` để ghi danh sách mới, rồi \`intec web restart\` (không dùng ${command} --public-host)`,
  );
}

function cliEntryPath(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.js');
}

/** A LAN bind is plain HTTP; say so before someone types a password into it. */
function warnCleartext(host: string): void {
  if (isLoopback(host)) return;
  console.warn(`cảnh báo: ${host} không phải loopback — dashboard chạy HTTP không mã hoá, người trong mạng có thể đọc traffic và trang đăng nhập. Chỉ dùng khi mạng tin cậy.`);
}

function printWebBanner(
  home: string,
  state: { port: number; host: string; publicHosts?: string[] },
  mode: string,
): void {
  console.log(`intec web — ${home}`);
  console.log(`  listening on http://${displayHost(state.host)}:${state.port}/ (${mode})`);
  for (const host of state.publicHosts ?? []) console.log(`  công khai: https://${host}/`);
  console.log('  mật khẩu: đã đặt (`intec web passwd` để đổi, thu hồi mọi phiên cũ)');
  warnCleartext(state.host);
}

/** Both a terminal Ctrl+C and the control endpoint funnel into the same close(). */
function wireStopSignals(server: WebServerHandle): void {
  const stop = (): void => {
    console.log('\nstopping intec web');
    void server.close();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

/** The foreground mode every launcher (terminal, detached child, service unit) ends up in. */
async function webForeground(home: string, port: number, host: string, publicHosts: string[] = []): Promise<void> {
  if (!loadAuth(home)) {
    throw new Error('intec web cần mật khẩu kể cả trên loopback; chạy `intec web passwd` trước');
  }
  const webRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), 'web');
  const release = acquireFileLock(webLockPath(home), {
    stealIfDead: true,
    label: 'intec web',
    hint: 'nếu service đang bật, dùng `intec web stop` hoặc `intec web service uninstall`',
  });
  try {
    const server = await startWebServer({
      home, port, host, webRoot, mode: modeFromEnv(), log: (line) => console.log(line), todoRunner: {}, publicHosts,
    });
    printWebBanner(home, server.state, server.state.mode);
    if (serviceInstalled(home)) {
      console.log('  service đã cài: start/stop/status đi qua service manager');
    }
    console.log('  Ctrl+C để dừng');
    wireStopSignals(server);
    // The control endpoint closes the server too, so wait on the close, not on a signal.
    await server.closed;
  } finally {
    release();
  }
}

function serviceContextFor(home: string, port: number, host: string, publicHosts: string[] = []) {
  // The service environment often lacks ~/.local/bin, so pin the Orca CLI when we can find it.
  return serviceContext({ home, cli: cliEntryPath(), port, host, publicHosts, orca: resolveOrcaExecutable() });
}

/**
 * An upgrade can add a directive to the installed unit (`KillMode=process`). Patch it before the
 * next stop or start so the change reaches machines that installed an older unit. The context only
 * locates the artifact and its reload command: the file keeps the port, host and public hosts it
 * was installed with, which a flagless `intec web restart` could not reproduce.
 */
function refreshServiceUnit(home: string, port: number, host: string, log: Log, runService?: CommandRunner): void {
  if (!serviceInstalled(home)) return;
  const result = refreshService({ context: serviceContextFor(home, port, host), run: runService });
  if (result.updated.length === 0) return;
  log(`đã cập nhật ${result.updated.join(', ')}${result.reloaded ? ' và nạp lại service manager' : ''}`);
}

function printServicePlan(plan: ServicePlan, dryRun: boolean, removed = false): void {
  for (const artifact of plan.artifacts) {
    console.log(`# ${artifact.path}${removed ? ' (sẽ xoá)' : ''}`);
    if (!removed) console.log(artifact.content.trimEnd());
  }
  const commands = removed ? plan.uninstall : plan.install;
  for (const command of commands) {
    console.log(`# ${dryRun ? 'sẽ chạy' : 'chạy'}: ${command.command} ${command.args.join(' ')}`);
  }
  for (const line of plan.limitations) console.log(`# lưu ý: ${line}`);
}

/** Installed service becomes the only way to start or stop the server. */
interface ServiceWait {
  /** Set when the health reply came from the recorded pid. */
  state: WebState | null;
  healthy: boolean;
}

async function waitForState(home: string, timeoutMs: number, port: number, host: string): Promise<ServiceWait> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = readWebState(home);
    if (state && pidAlive(state.pid) && (await fetchHealth(state.port, state.host)).ok) {
      return { state, healthy: true };
    }
    if ((await fetchHealth(port, host)).ok) return { state: readWebState(home), healthy: true };
    if (Date.now() >= deadline) return { state, healthy: false };
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

function stopViaService(home: string, port: number, host: string, log: Log, runService?: CommandRunner): void {
  const plan = servicePlan(serviceContextFor(home, port, host));
  for (const command of plan.stop) runServiceCommand(command, runService);
  log(`đã gửi lệnh stop tới ${plan.kind}`);
}

async function webStart(
  home: string,
  port: number,
  host: string,
  log: Log,
  publicHosts: string[] = [],
  runService?: CommandRunner,
): Promise<void> {
  if (serviceInstalled(home)) {
    // The installed unit already carries the authority list; `web()` refuses a CLI flag before
    // this point, so a restart never stops the service and then refuses to start it again.
    refreshServiceUnit(home, port, host, log, runService);
    const plan = servicePlan(serviceContextFor(home, port, host));
    runServiceCommand(plan.start[0], runService);
    const waited = await waitForState(home, START_TIMEOUT_MS, port, host);
    if (!waited.healthy) {
      throw new Error(`service đã start nhưng /healthz chưa trả 200 sau ${START_TIMEOUT_MS}ms; xem \`intec web logs\`${plan.platform === 'linux' ? ' hoặc journalctl --user -u intec-web' : ''}`);
    }
    const where = waited.state ? `${displayHost(waited.state.host)}:${waited.state.port}` : `${displayHost(host)}:${port}`;
    log(`intec web đã chạy qua ${plan.kind}: ${waited.state ? `pid ${waited.state.pid} — ` : ''}http://${where}/`);
    for (const authority of waited.state?.publicHosts ?? []) log(`  công khai: https://${authority}/`);
    return;
  }
  const result = await startDetached({ home, port, host, publicHosts, log });
  log(`intec web đã chạy nền: pid ${result.state.pid} — ${result.url}`);
  for (const authority of result.state.publicHosts ?? []) log(`  công khai: https://${authority}/`);
  log(`  log: ${result.state.logPath}`);
  log('  dừng: intec web stop');
  warnCleartext(result.state.host);
}

async function webStop(
  home: string,
  port: number,
  host: string,
  log: Log,
  runService?: CommandRunner,
): Promise<void> {
  if (serviceInstalled(home)) {
    stopViaService(home, port, host, log, runService);
    const state = readWebState(home);
    if (state) {
      const stopped = await waitForStopped(state, STOP_TIMEOUT_MS);
      if (!stopped) throw new Error(`service đã stop nhưng pid ${state.pid} vẫn còn; xem \`intec web status\``);
      clearWebState(home, state.pid);
    }
    log('intec web đã dừng (qua service manager)');
    return;
  }
  const result = await stopDetached({ home, log });
  if (result.method === 'none' && !result.state) {
    log(`không có intec web nào đang chạy (không có ${webStatePath(home)})`);
    return;
  }
  if (!result.stopped) {
    throw new Error(`không dừng được pid ${result.state?.pid ?? '?'} — kiểm tra bằng \`intec web status\``);
  }
  log(result.method === 'control'
    ? `intec web đã dừng (pid ${result.state?.pid ?? '?'}, control endpoint)`
    : `intec web đã dừng (pid ${result.state?.pid ?? '?'}, tín hiệu)`);
}

async function webStatus(home: string, port: number, host: string): Promise<void> {
  if (serviceInstalled(home)) {
    const status = serviceStatus({ context: serviceContextFor(home, port, host) });
    console.log(`service: ${status.plan.kind} — ${status.detail}`);
    console.log(`  file: ${status.plan.artifacts.map((artifact) => artifact.path).join(', ')}`);
  }
  const daemon = await daemonStatus(home);
  if (!daemon.state) {
    console.log(`intec web: ${daemon.detail}`);
    return;
  }
  console.log(`intec web: ${daemon.detail}`);
  console.log(`  pid ${daemon.state.pid}, http://${displayHost(daemon.state.host)}:${daemon.state.port}/ (${daemon.state.mode})`);
  for (const authority of daemon.state.publicHosts ?? []) console.log(`  công khai: https://${authority}/`);
  console.log(`  log: ${daemon.state.logPath}`);
}

function webLogs(home: string, flags: Record<string, string | boolean>): void {
  const raw = typeof flags.lines === 'string' ? flags.lines.trim() : '';
  const lines = raw === '' ? 50 : Number(raw);
  if (!Number.isInteger(lines) || lines <= 0) throw new Error(`--lines phải là số nguyên dương, nhận "${raw}"`);
  const file = webLogPath(home);
  console.log(readLog(home, lines, file));
  if (flags.follow !== true) return;
  const stop = followLog(file, (chunk) => process.stdout.write(chunk));
  process.once('SIGINT', () => {
    stop();
    process.exit(0);
  });
}

async function webPasswd(home: string, flags: Record<string, string | boolean>): Promise<void> {
  const password = await promptNewPassword(flags['password-stdin'] === true);
  setPassword(home, password);
  console.log(`đã đặt mật khẩu trong ${webConfigPath(home)} (chỉ user đọc được)`);
  console.log('mọi phiên đăng nhập cũ đã bị thu hồi; server đang chạy áp dụng ngay');
}

async function webService(
  home: string,
  flags: Record<string, string | boolean>,
  action: string | undefined,
  repeated: Record<string, string[]> = {},
): Promise<void> {
  const port = webPort(flags);
  const host = webHost(flags);
  const publicHosts = webPublicHosts(flags, repeated);
  const dryRun = flags['dry-run'] === true;
  const log: Log = (line) => console.log(line);
  if (action === 'install') {
    // Rendering the unit is a preview; only a real install needs the password the server will ask for.
    if (!dryRun && !loadAuth(home)) {
      throw new Error('chưa đặt mật khẩu; chạy `intec web passwd` trước khi cài service');
    }
    const result = installService({ context: serviceContextFor(home, port, host, publicHosts), dryRun, log });
    printServicePlan(result.plan, dryRun);
    if (!dryRun) {
      console.log(`đã ghi ${result.artifacts.map((artifact) => artifact.path).join(', ')}`);
      if (result.activated) console.log(`đã bật service ${result.plan.kind} (${result.plan.label})`);
      else console.log(`chưa bật service: ${result.skipped ?? 'không rõ lý do'}`);
    }
    return;
  }
  if (action === 'uninstall') {
    const result = uninstallService({ context: serviceContextFor(home, port, host, publicHosts), dryRun, log });
    printServicePlan(result.plan, dryRun, true);
    if (!dryRun) {
      console.log(result.existed ? 'đã gỡ service và xoá file cấu hình' : 'service chưa được cài');
    }
    return;
  }
  if (action === 'status') {
    const status = serviceStatus({ context: serviceContextFor(home, port, host, publicHosts) });
    console.log(`${status.plan.kind} (${status.plan.label}): ${status.detail}`);
    console.log(status.installed ? `  file: ${status.plan.artifacts.map((artifact) => artifact.path).join(', ')}` : '  (chưa cài)');
    for (const authority of publicHosts) console.log(`  công khai: https://${authority}/`);
    for (const line of status.plan.limitations) console.log(`  lưu ý: ${line}`);
    return;
  }
  throw new Error(WEB_USAGE);
}

/** Test seam: a test can watch the service manager calls without touching the machine. */
export interface WebRunOptions {
  runService?: CommandRunner;
}

/**
 * `intec web` in the foreground, plus the per-machine lifecycle commands around it.
 * Every command works from any directory and only touches `--home`.
 */
export async function web(
  home: string,
  flags: Record<string, string | boolean>,
  positional: string[] = [],
  repeated: Record<string, string[]> = {},
  runOptions: WebRunOptions = {},
): Promise<void> {
  const [sub, action] = positional;
  const log: Log = (line) => console.log(line);
  const publicHosts = webPublicHosts(flags, repeated);
  const installed = serviceInstalled(home);
  switch (sub) {
    case undefined:
      await webForeground(home, webPort(flags), webHost(flags), publicHosts);
      return;
    case 'start':
      refusePublicHostChange('intec web start', installed, publicHosts);
      await webStart(home, webPort(flags), webHost(flags), log, publicHosts, runOptions.runService);
      return;
    case 'stop':
      await webStop(home, webPort(flags), webHost(flags), log, runOptions.runService);
      return;
    case 'status':
      await webStatus(home, webPort(flags), webHost(flags));
      return;
    case 'restart': {
      // Refuse before stopping anything: a rejected flag must never leave the service down.
      refusePublicHostChange('intec web restart', installed, publicHosts);
      // An installed unit already carries its authorities; only a detached restart has to read
      // them back from the state file, and it must do so before the stop clears that file.
      const previous = installed ? [] : readWebState(home)?.publicHosts;
      // Patch the installed unit before stopping: the stop is what kills children, so it must
      // already run under the new `KillMode=process` rather than the one loaded from the old file.
      refreshServiceUnit(home, webPort(flags), webHost(flags), log, runOptions.runService);
      await webStop(home, webPort(flags), webHost(flags), log, runOptions.runService);
      await webStart(home, webPort(flags), webHost(flags), log, resolveRestartPublicHosts(publicHosts, previous), runOptions.runService);
      return;
    }
    case 'logs':
      webLogs(home, flags);
      return;
    case 'passwd':
      await webPasswd(home, flags);
      return;
    case 'service':
      await webService(home, flags, action, repeated);
      return;
    default:
      throw new Error(WEB_USAGE);
  }
}

// ---------------------------------------------------------------------------
// setup

/** Units left behind by the removed `intec todo timer` command. */
export const LEGACY_TIMER_UNITS = ['intec-todo.service', 'intec-todo.timer'];

function legacyTimerUnitPaths(home: string): string[] {
  const dir = path.join(home, '.config', 'systemd', 'user');
  return LEGACY_TIMER_UNITS.map((name) => path.join(dir, name));
}

/** Every action here calls the plain command it belongs to; setup owns no logic of its own. */
function setupActions(ctx: Ctx): SetupActions {
  const detected = () => selectedAdapters(ctx, undefined);
  const serviceContextForHome = () => serviceContextFor(ctx.home, DEFAULT_PORT, DEFAULT_HOST);
  return {
    harnesses: () => detected().map((adapter) => adapter.id),
    kitState: () => {
      const detectedNow = detected();
      const opts = baseOpts(ctx, {});
      let pending = 0;
      for (const adapter of detectedNow) {
        const { plan } = planAgent({ ...opts, adapter });
        pending += plan.filter((entry) => entry.action !== 'skip').length;
      }
      // Packages only exist on pi, so a machine without it never waits on them.
      if (detectedNow.some((adapter) => adapter.id === 'pi')) {
        pending += planPackages({ home: ctx.home, manifest: opts.manifest })
          .filter((row) => row.action === 'install').length;
      }
      return { agents: detectedNow.map((adapter) => adapter.id), pending };
    },
    initKit: (dryRun) => {
      if (dryRun) {
        console.log(`dry run — would detect harnesses and write ${cfgFile(ctx)}`);
        return;
      }
      init(ctx);
    },
    installKit: (dryRun) => install(ctx, dryRun ? { 'dry-run': true } : {}),
    projects: () => (loadRegistry(ctx.home)?.sessions ?? []).map((session) => ({ name: session.name, cwd: session.cwd })),
    addProject: (name, cwd) => project(ctx.home, { cwd }, ['add', name]),
    defaultsState: () => {
      const defaults: TodoDefaults = loadTodos(ctx.home).defaults ?? { agent: 'pi', model: null, effort: null };
      return { model: defaults.model, effort: defaults.effort };
    },
    setDefaults: (defaults) => {
      updateQueueSettings(ctx.home, { defaults: { model: defaults.model, effort: defaults.effort } });
    },
    webPasswordSet: () => loadAuth(ctx.home) !== null,
    setWebPassword: (password) => {
      setPassword(ctx.home, password);
    },
    webServiceInstalled: () => serviceInstalled(ctx.home),
    installWebService: (dryRun) => {
      const result = installService({ context: serviceContextForHome(), dryRun, log: (line) => console.log(line) });
      return {
        activated: result.activated,
        skipped: result.skipped,
        artifacts: result.plan.artifacts.map((artifact) => artifact.path),
      };
    },
    legacyTimerUnits: () => legacyTimerUnitPaths(ctx.home).filter((file) => fs.existsSync(file)),
    removeLegacyTimer: (dryRun) => {
      const files = legacyTimerUnitPaths(ctx.home).filter((file) => fs.existsSync(file));
      if (files.length === 0) return;
      if (dryRun) {
        for (const file of files) console.log(`dry run — would remove ${file}`);
        return;
      }
      // A test home has no systemd user session behind it, so only the real one is disabled.
      const realHome = process.platform === 'linux' && path.resolve(ctx.home) === path.resolve(os.homedir());
      if (realHome && files.some((file) => file.endsWith('.timer'))) {
        try {
          execFileSync('systemctl', ['--user', 'disable', '--now', 'intec-todo.timer'], { stdio: 'ignore' });
        } catch {
          // The timer may already be gone; removing the files is what matters.
        }
      }
      for (const file of files) fs.rmSync(file, { force: true });
      if (realHome) {
        try {
          execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
        } catch {
          // No user manager in this session; the files are deleted either way.
        }
      }
    },
    listModels: () => {
      const cache = loadModels({ home: ctx.home, refresh: true });
      return { refs: cache.models.map((model) => model.ref), error: cache.error };
    },
  };
}

/** One pass that leaves a machine ready: kit, projects, defaults, password, web service. */
export async function setup(ctx: Ctx, flags: Record<string, string | boolean>, repeated: Record<string, string[]>): Promise<void> {
  const options = parseSetupOptions(flags, repeated, {
    home: ctx.home,
    cwd: process.cwd(),
    isTTY: process.stdin.isTTY === true,
  });
  const actions = setupActions(ctx);
  const tools = probeTools(actions, { find: findOnPath });
  const result = await runSetup(options, { actions, tools, log: (line) => console.log(line) });
  if (!result.ok) process.exitCode = 1;
}
