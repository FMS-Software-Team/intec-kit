/** Kit commands: init, list, status, install, update, remove, new skill. */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, execSync } from 'node:child_process';
import type { AgentId, KitManifest, PiPackageEntry } from '../types.js';
import { adapters, ALL_AGENTS } from '../agents.js';
import { csvFlag } from '../args.js';
import { loadManifest, saveManifest, destName } from '../manifest.js';
import { configPath, loadConfig } from '../config.js';
import { planAgent, applyPlan, type ApplyOptions, type Planned } from '../sync.js';
import { applyPackages, packageSource, parseSource, planPackages, type PackageRow } from '../packages.js';
import { renderTable } from '../table.js';
import { LOCKFILE_NAME } from '../lockfile.js';
import { globalPrefix } from '../paths.js';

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

export const cfgFile = (ctx: Ctx) => configPath(ctx.kitRoot, ctx.bundled, ctx.home);

export function selectedAdapters(ctx: Ctx, agentFlag?: string[]) {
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

export function baseOpts(ctx: Ctx, flags: Record<string, string | boolean>): Omit<ApplyOptions, 'adapter'> {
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
