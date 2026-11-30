import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, execSync } from 'node:child_process';
import type { AgentId, ManifestResource } from './types.js';
import { adapters, ALL_AGENTS, makeAdapter } from './agents.js';
import { csvFlag } from './args.js';
import { loadManifest, saveManifest, destName } from './manifest.js';
import { loadConfig } from './config.js';
import { planAgent, applyPlan, type ApplyOptions, type Planned } from './sync.js';
import { renderTable } from './table.js';
import { LOCKFILE_NAME } from './lockfile.js';
import {
  listOrcaRepos, loadRegistry, registryPath, resolveProjects, saveRegistry, validateName,
  type ProjectRegistry,
} from './projects.js';
import { expandHome } from './paths.js';

export interface Ctx {
  kitRoot: string;
  home: string;
}

function selectedAdapters(ctx: Ctx, agentFlag?: string[]) {
  const config = loadConfig(ctx.kitRoot);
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

function printPlan(agent: string, plan: Planned[], dryRun: boolean): { applied: number; skipped: number } {
  const rows = plan.map((p) => [
    p.type,
    p.dest,
    p.status,
    p.action === 'skip' ? 'skip' : (dryRun ? `would-${p.action}` : p.action),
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
  const config = loadConfig(ctx.kitRoot);
  const all = adapters(config.agents);
  const rows = all.map((a) => [
    a.id,
    a.detect(ctx.home) ? 'found' : 'not found',
    a.lockDir(ctx.home),
  ]);
  console.log(renderTable(['agent', 'status', 'root'], rows));
  const cfgFile = path.join(ctx.kitRoot, 'intec.config.json');
  if (!fs.existsSync(cfgFile)) {
    fs.writeFileSync(cfgFile, JSON.stringify({ agents: {} }, null, 2) + '\n');
    console.log(`\nwrote ${cfgFile} — edit to override dirs or disable agents`);
  } else {
    console.log(`\n${cfgFile} already exists`);
  }
}

export function list(ctx: Ctx): void {
  const m = loadManifest(ctx.kitRoot);
  console.log(`${m.name} v${m.version} — ${m.resources.length} resources`);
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
  const mailboxResource = (resource: ManifestResource): boolean =>
    resource.path.startsWith('build/orca-mailbox/')
    && (!opts.only || opts.only.has(destName(resource)))
    && active.some((agent) => !resource.targets || resource.targets.includes(agent.id));
  if (manifest.resources.some(mailboxResource)) {
    if (!opts.dryRun) execFileSync('npm', ['run', 'build:mailbox'], { cwd: ctx.kitRoot, stdio: 'inherit' });
    if (opts.dryRun) console.log('DRY RUN: would build mailbox assets; preview uses current assets and does not prove readiness');
    for (const resource of manifest.resources) {
      if (!mailboxResource(resource)) continue;
      const entry = 'index.js';
      if (!fs.statSync(path.join(ctx.kitRoot, resource.path, entry), { throwIfNoEntry: false })?.isFile()) {
        if (!opts.dryRun) throw new Error(`mailbox assets missing for ${resource.path}; run npm run build:mailbox before installation`);
        console.log(`DRY RUN: unbuilt mailbox asset ${resource.path}/${entry}`);
      }
    }
  }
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
  if (flags['no-pull'] !== true && flags['dry-run'] !== true) {
    const dirty = execSync('git status --porcelain', { cwd: ctx.kitRoot, encoding: 'utf-8' }).trim();
    if (dirty) {
      throw new Error('kit repo is dirty — commit/stash before `intec update` (or use --no-pull)');
    }
    console.log('git pull --ff-only');
    execSync('git pull --ff-only', { cwd: ctx.kitRoot, stdio: 'inherit' });
  }
  install(ctx, flags);
}

export function remove(ctx: Ctx, flags: Record<string, string | boolean>, positional: string[]): void {
  const name = positional[0];
  if (!name) throw new Error('usage: intec remove <name>');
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
  const type = typeof flags.type === 'string' ? flags.type : 'skill';
  if (type !== 'skill' && type !== 'agent' && type !== 'rule') {
    throw new Error('intec new supports skill, agent, or rule; extensions require executable package sources');
  }
  const dir = path.join(ctx.kitRoot, type === 'skill' ? 'skills' : type + 's', name);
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
