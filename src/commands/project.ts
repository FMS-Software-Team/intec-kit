/** `intec project`: the per-machine project registry. */
import fs from 'node:fs';
import { csvFlag } from '../args.js';
import { renderTable } from '../table.js';
import {
  listOrcaRepos, loadRegistry, registryPath, resolveProjects, REVIEW_REMOVED_MESSAGE, saveRegistry, setProjectModelConfig,
  validateName,
  type ProjectAgentModelPatch, type ProjectModelField, type ProjectModelPatch, type ProjectRegistry,
} from '../projects.js';
import { expandHome } from '../paths.js';

const PROJECT_USAGE = 'usage: intec project list|add <name> --cwd <path> [--role dev]|set <name> [--agent <id>] [--model <id>] [--effort <level>] [--skill "<name> [--arg]"] [--unset <field,...>] [--dry-run]|remove <name>|resolve <name[,name]> [--json]';

/** `project set` flag → `runner:` field it writes. */
const RUNNER_FLAGS: readonly [flag: string, field: ProjectModelField][] = [
  ['agent', 'agent'], ['model', 'model'], ['effort', 'effort'], ['skill', 'skill'],
];

/** Flags of the per-project reviewer intec no longer runs; refused so a script never believes they apply. */
const REMOVED_REVIEW_FLAGS: readonly string[] = ['review-agent', 'review-model', 'review-effort'];

/** Parses `--agent/--model/--effort/--skill` and `--unset model,skill` into one `runner:` patch. */
function modelPatchFromFlags(flags: Record<string, string | boolean>): ProjectModelPatch {
  const removed = REMOVED_REVIEW_FLAGS.filter((key) => flags[key] !== undefined);
  if (removed.length > 0) {
    throw new Error(`intec project set không còn nhận ${removed.map((key) => `--${key}`).join(', ')}: ${REVIEW_REMOVED_MESSAGE}`);
  }
  const runner: ProjectAgentModelPatch = {};
  const touched = new Set<ProjectModelField>();
  for (const [flagName, field] of RUNNER_FLAGS) {
    if (!(flagName in flags)) continue;
    const value = flags[flagName];
    if (typeof value !== 'string') throw new Error(`--${flagName} requires a value`);
    runner[field] = value;
    touched.add(field);
  }
  for (const raw of csvFlag(flags.unset) ?? []) {
    if (raw.startsWith('review.')) throw new Error(`--unset ${raw}: ${REVIEW_REMOVED_MESSAGE}`);
    const field = (raw.startsWith('runner.') ? raw.slice('runner.'.length) : raw) as ProjectModelField;
    if (!RUNNER_FLAGS.some(([, known]) => known === field)) {
      throw new Error(`--unset: unknown field "${raw}" (expected agent, model, effort or skill)`);
    }
    if (touched.has(field)) throw new Error(`cannot both set and unset runner.${field}`);
    runner[field] = null;
    touched.add(field);
  }
  const known = new Set(['home', 'help', 'dry-run', 'unset', ...RUNNER_FLAGS.map(([flag]) => flag)]);
  const unknown = Object.keys(flags).filter((key) => !known.has(key));
  if (unknown.length > 0) {
    // Usually an unquoted skill: `--skill ak-vibe --beta` leaves `--beta` as a flag of its own.
    const hint = typeof flags.skill === 'string'
      ? `; nếu đó là đối số của skill, đặt cả skill trong ngoặc kép: --skill "${[flags.skill, ...unknown.map((key) => `--${key}`)].join(' ')}"`
      : '';
    throw new Error(`intec project set không nhận ${unknown.map((key) => `--${key}`).join(', ')}${hint}`);
  }
  if (touched.size === 0) {
    throw new Error('intec project set requires at least one of --agent, --model, --effort, --skill or --unset');
  }
  return { runner };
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
        e.name, e.cwd, e.role, e.runner?.model ?? '-', e.runner?.skill ?? '-',
        fs.existsSync(expandHome(e.cwd, home)) ? 'ok' : 'MISSING',
      ]);
      console.log(file);
      console.log(renderTable(['name', 'cwd', 'role', 'runner model', 'runner skill', 'cwd state'], rows));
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
