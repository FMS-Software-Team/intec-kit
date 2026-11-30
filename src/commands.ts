import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { AgentId } from './types.js';
import { adapters, ALL_AGENTS } from './agents.js';
import { csvFlag } from './args.js';
import { loadManifest, saveManifest, destName } from './manifest.js';
import { configPath, loadConfig } from './config.js';
import { planAgent, applyPlan, type ApplyOptions, type Planned } from './sync.js';
import { renderTable } from './table.js';
import { LOCKFILE_NAME } from './lockfile.js';
import {
  listOrcaRepos, loadRegistry, registryPath, resolveProjects, saveRegistry, validateName,
  type ProjectRegistry,
} from './projects.js';
import { expandHome, globalPrefix } from './paths.js';
import {
  addTodo, approveTodo, cancelTodo, dispatchNow, installTimer, loadTodos, readBriefFile, removeTimer,
  retryTodo, runQueue, todosPath, unblockTodo,
  type TimerResult, type TodoItem,
} from './todos.js';
import { DEFAULT_PORT, startWebServer } from './dashboard/server.js';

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
  console.log(`${m.name} v${m.version} — ${m.resources.length} resources (${ctx.bundled ? 'package' : 'checkout'}: ${ctx.kitRoot})`);
  const rows = m.resources.map((r) => [
    r.type,
    r.path,
    destName(r),
    (r.targets ?? ALL_AGENTS).join(','),
    fs.existsSync(path.join(ctx.kitRoot, r.path)) ? 'ok' : 'MISSING',
  ]);
  console.log(renderTable(['type', 'path', 'installAs', 'targets', 'source'], rows));
}

export function status(ctx: Ctx, flags: Record<string, string | boolean>): void {
  const manifest = loadManifest(ctx.kitRoot);
  const opts = baseOpts(ctx, flags);
  for (const a of selectedAdapters(ctx, csvFlag(flags.agent))) {
    const { plan } = planAgent({ ...opts, manifest, adapter: a });
    printPlan(a.id, plan, true);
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
  for (const a of active) {
    const o = { ...opts, adapter: a };
    const { plan, lockEntries } = planAgent(o);
    printPlan(a.id, plan, !!opts.dryRun);
    if (opts.dryRun) continue;
    const r = applyPlan(o, plan, lockEntries);
    totalApplied += r.applied; totalPruned += r.pruned; totalSkipped += r.skipped;
  }
  if (!opts.dryRun) {
    console.log(`\n${totalApplied} applied, ${totalPruned} pruned, ${totalSkipped} skipped.`);
  }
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
                        [--agent pi] [--model <id>] [--effort <level>] [--name <name>]
                        [--after 1,2] [--now]
  list                  queued work (--json, --all includes approved/cancelled)
  run                   one pass: reconcile running agents, then dispatch to fill slots
  retry <id>            requeue a failed todo
  cancel <id>           cancel a ready/failed/blocked/done todo
  approve <id>          mark a done todo reviewed+merged, unlocking its dependents
  unblock <id>          requeue a blocked todo
  timer install|remove  systemd user timer that runs 'intec todo run' every 90s`;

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

function printTimerUnits(units: TimerResult): void {
  console.log(`# ${units.servicePath}`);
  console.log(units.service.trimEnd());
  console.log(`# ${units.timerPath}`);
  console.log(units.timer.trimEnd());
}

function todoAdd(home: string, flags: Record<string, string | boolean>): void {
  const file = optionalFlag(flags, 'brief-file');
  if (!file) throw new Error(`intec todo add requires --brief-file <f>|-\n\n${TODO_USAGE}`);
  const item = addTodo(home, {
    projects: csvFlag(flags.project) ?? [],
    brief: readBriefFile(home, file),
    // Absent flags stay undefined so the queue defaults from `intec web` Settings apply.
    agent: optionalFlag(flags, 'agent') ?? undefined,
    model: optionalFlag(flags, 'model') ?? undefined,
    effort: optionalFlag(flags, 'effort') ?? undefined,
    name: optionalFlag(flags, 'name'),
    after: parseAfter(flags.after),
  });
  const modelNote = item.model
    ? ` (${item.model}${item.effort ? `, effort ${item.effort}` : ''})`
    : '';
  console.log(`todo #${item.id} added: ${item.name} [${item.projects.join(',')}]${modelNote} — ${item.state}`);
  if (!item.model) {
    console.log('warning: chưa cấu hình model mặc định; todo sẽ không chạy cho tới khi đặt model ở intec web (Cài đặt) hoặc truyền --model <provider/id>');
  }
  if (flags.now !== true) {
    console.log('queued; the timer dispatches it when a slot frees (or run: intec todo run)');
    return;
  }
  const sent = dispatchNow(home, item.id, { log: (line) => console.log(line) });
  console.log(`dispatched #${sent.id} → ${sent.worktreePath ?? '(no path)'} (${sent.agent}${sent.branch ? `, ${sent.branch}` : ''})`);
}

function todoList(home: string, flags: Record<string, string | boolean>): void {
  const queue = loadTodos(home);
  const items = flags.all === true
    ? queue.items
    : queue.items.filter((i) => i.state !== 'approved' && i.state !== 'cancelled');
  if (flags.json === true) {
    console.log(JSON.stringify({ version: queue.version, maxParallel: queue.maxParallel, items }, null, 2));
    return;
  }
  const active = queue.items.filter((i) => i.state === 'running').length;
  console.log(`${todosPath(home)} — ${queue.items.length} item(s), slots ${active}/${queue.maxParallel}`);
  if (items.length === 0) {
    console.log('  (nothing to show)');
    return;
  }
  console.log(renderTable(
    ['id', 'state', 'projects', 'name', 'after', 'worktree', 'note'],
    items.map((i) => [
      `#${i.id}`,
      i.state,
      i.projects.join(','),
      i.name,
      i.after.map((n) => `#${n}`).join(' ') || '-',
      i.worktreePath ?? '-',
      i.error ?? '',
    ]),
  ));
}

function todoRun(home: string): void {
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

function todoTimer(home: string, flags: Record<string, string | boolean>, action: string | undefined): void {
  const dryRun = flags['dry-run'] === true;
  const log = (line: string) => console.log(line);
  if (action === 'install') {
    const units = installTimer({ home, dryRun, log });
    if (dryRun) {
      printTimerUnits(units);
      return;
    }
    console.log(`wrote ${units.servicePath}`);
    console.log(`wrote ${units.timerPath}`);
    if (units.enabled) console.log('enabled intec-todo.timer');
    return;
  }
  if (action === 'remove') {
    const units = removeTimer({ home, dryRun, log });
    if (dryRun) {
      printTimerUnits(units);
      return;
    }
    console.log(units.removed ? `removed ${units.servicePath} and ${units.timerPath}` : `no units at ${units.timerPath}`);
    return;
  }
  throw new Error(TODO_USAGE);
}

/** Queue commands are per-machine and work from any directory, like `project`. */
export function todo(home: string, flags: Record<string, string | boolean>, positional: string[]): void {
  const [sub, arg] = positional;
  switch (sub) {
    case 'add':
      todoAdd(home, flags);
      return;
    case 'list':
      todoList(home, flags);
      return;
    case 'run':
      todoRun(home);
      return;
    case 'retry':
    case 'cancel':
    case 'unblock':
      todoStateChange(home, sub, arg);
      return;
    case 'approve':
      todoApprove(home, arg);
      return;
    case 'timer':
      todoTimer(home, flags, arg);
      return;
    default:
      throw new Error(TODO_USAGE);
  }
}

const WEB_USAGE = 'usage: intec web [--port <n>]';

/**
 * Serves the dashboard on loopback only. The frontend ships in dist/web, so the
 * command never needs a dev server; Ctrl+C is the only way out.
 */
export async function web(home: string, flags: Record<string, string | boolean>): Promise<void> {
  const raw = typeof flags.port === 'string' ? flags.port.trim() : '';
  const port = raw === '' ? DEFAULT_PORT : Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${WEB_USAGE}\n--port must be an integer between 1 and 65535, got "${raw}"`);
  }
  const webRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), 'web');
  const server = await startWebServer({ home, port, webRoot, log: (line) => console.log(line) });
  console.log(`intec web — ${home}`);
  console.log(`  listening on 127.0.0.1:${server.port} only (no other host can reach it)`);
  console.log(`  open: ${server.url}`);
  console.log('  the URL carries this run\'s token; POST requests also need the page\'s Origin');
  console.log('  Ctrl+C stops the server');
  await new Promise<void>((resolve) => {
    const stop = (): void => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      console.log('\nstopping intec web');
      void server.close().then(() => resolve());
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
}
