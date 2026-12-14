/** `intec project`: the per-machine project registry. */
import fs from 'node:fs';
import { csvFlag } from '../args.js';
import { renderTable } from '../table.js';
import {
  listOrcaRepos, loadRegistry, registryPath, resolveProjects, saveRegistry, setProjectModelConfig, validateName,
  type ProjectAgentModelPatch, type ProjectModelField, type ProjectModelPatch, type ProjectRegistry,
} from '../projects.js';
import { expandHome } from '../paths.js';

const PROJECT_USAGE = 'usage: intec project list|add <name> --cwd <path> [--role dev]|set <name> [--agent <id>] [--model <id>] [--effort <level>] [--review-agent <id>] [--review-model <id>] [--review-effort <level>] [--unset <field,...>] [--dry-run]|remove <name>|resolve <name[,name]> [--json]';

const MODEL_FIELDS: readonly ProjectModelField[] = ['agent', 'model', 'effort'];

/** Parses `--agent/--model/...` and `--unset model,review.effort` into one model patch. */
function modelPatchFromFlags(flags: Record<string, string | boolean>): ProjectModelPatch {
  const patch: ProjectModelPatch = {};
  const touched = new Set<string>();
  const set = (block: 'runner' | 'review', field: ProjectModelField, flagName: string): void => {
    if (!(flagName in flags)) return;
    const value = flags[flagName];
    if (typeof value !== 'string') throw new Error(`--${flagName} requires a value`);
    const id = `${block}.${field}`;
    if (touched.has(`unset:${id}`)) throw new Error(`cannot both set and unset ${id}`);
    const blockPatch: ProjectAgentModelPatch = patch[block] ?? {};
    blockPatch[field] = value;
    patch[block] = blockPatch;
    touched.add(`set:${id}`);
  };
  set('runner', 'agent', 'agent');
  set('runner', 'model', 'model');
  set('runner', 'effort', 'effort');
  set('review', 'agent', 'review-agent');
  set('review', 'model', 'review-model');
  set('review', 'effort', 'review-effort');
  for (const raw of csvFlag(flags.unset) ?? []) {
    let block: 'runner' | 'review' = 'runner';
    let field = raw;
    if (raw.startsWith('runner.')) {
      field = raw.slice('runner.'.length);
    } else if (raw.startsWith('review.')) {
      block = 'review';
      field = raw.slice('review.'.length);
    }
    if (!MODEL_FIELDS.includes(field as ProjectModelField)) {
      throw new Error(`--unset: unknown field "${raw}" (expected agent, model, effort, review.agent, review.model or review.effort)`);
    }
    const id = `${block}.${field}`;
    if (touched.has(`set:${id}`)) throw new Error(`cannot both set and unset ${id}`);
    const blockPatch: ProjectAgentModelPatch = patch[block] ?? {};
    blockPatch[field as ProjectModelField] = null;
    patch[block] = blockPatch;
    touched.add(`unset:${id}`);
  }
  if (touched.size === 0) {
    throw new Error('intec project set requires at least one of --agent, --model, --effort, --review-agent, --review-model, --review-effort or --unset');
  }
  return patch;
}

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
        e.name, e.cwd, e.role, e.runner?.model ?? '-', e.review?.model ?? '-',
        fs.existsSync(expandHome(e.cwd, home)) ? 'ok' : 'MISSING',
      ]);
      console.log(file);
      console.log(renderTable(['name', 'cwd', 'role', 'runner model', 'review model', 'cwd state'], rows));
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
    case 'set': {
      validateName(name);
      const patch = modelPatchFromFlags(flags);
      const dryRun = flags['dry-run'] === true;
      const result = setProjectModelConfig(home, name, patch, { dryRun });
      if (dryRun) {
        console.log(result.changed
          ? `dry run — would update "${name}" in ${result.file}`
          : `dry run — no changes for "${name}" in ${result.file}`);
        return;
      }
      console.log(result.changed ? `updated "${name}" in ${result.file}` : `no changes for "${name}" in ${result.file}`);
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
