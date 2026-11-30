import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import {
  execOrca, listOrcaRepos, loadRegistry, orcaCommand, registryPath, saveRegistry, validateName,
  type OrcaRepo, type OrcaRun, type ProjectEntry, type ProjectRegistry,
} from '../projects.js';
import { expandHome } from '../paths.js';

/** Project registry edits behind the web UI: from an Orca repo, or from a filesystem path. */

export interface ProjectSuggestion {
  repoId: string;
  path: string;
  displayName: string;
  /** Kebab alias proposed for this repo; editable in the dialog. */
  alias: string;
  registered: boolean;
  /** Registry name when the repo is already registered. */
  registryName: string | null;
}

export interface ProjectView extends ProjectEntry {
  exists: boolean;
  inOrca: boolean;
  repoId: string | null;
}

export function repoPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/** `My Repo_v2` → `my-repo-v2`; the registry only accepts lowercase kebab. */
export function aliasFromPath(target: string): string {
  const base = target.replace(/\/+$/, '').split('/').pop() ?? target;
  const slug = base
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'project';
}

export function uniqueAlias(desired: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  if (!used.has(desired)) return desired;
  for (let n = 2; n < 1000; n++) {
    const candidate = `${desired}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${desired}-${Date.now().toString(36)}`;
}

/** Every Orca repo the registry does not cover yet, with the alias the dialog would propose. */
export function orcaSuggestions(reg: ProjectRegistry | null, repos: OrcaRepo[]): ProjectSuggestion[] {
  const byPath = new Map((reg?.sessions ?? []).map((s) => [repoPath(s.cwd), s]));
  const taken = new Set((reg?.sessions ?? []).map((s) => s.name));
  const out: ProjectSuggestion[] = [];
  for (const repo of repos) {
    const resolved = repoPath(repo.path);
    const entry = byPath.get(resolved);
    const alias = entry ? entry.name : uniqueAlias(aliasFromPath(resolved), taken);
    if (!entry) taken.add(alias);
    out.push({
      repoId: repo.id,
      path: repo.path,
      displayName: path_basename(repo.path),
      alias,
      registered: Boolean(entry),
      registryName: entry?.name ?? null,
    });
  }
  return out.sort((a, b) => a.displayName.localeCompare(b.displayName));
}

function path_basename(target: string): string {
  const trimmed = target.replace(/\/+$/, '');
  return trimmed.split('/').pop() ?? trimmed;
}

export function projectViews(reg: ProjectRegistry | null, repos: OrcaRepo[], home: string): ProjectView[] {
  const byPath = new Map(repos.map((r) => [repoPath(r.path), r]));
  return (reg?.sessions ?? []).map((entry) => {
    const cwd = repoPath(expandHome(entry.cwd, home));
    const repo = byPath.get(cwd);
    return {
      ...entry,
      exists: fs.existsSync(cwd),
      inOrca: Boolean(repo),
      repoId: repo?.id ?? null,
    };
  });
}

export type GitRun = (args: string[]) => string;

export function defaultGitRun(args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** A directory counts as a git repo when `git rev-parse` resolves a toplevel. */
export function gitTopLevel(target: string, git: GitRun = defaultGitRun): string | null {
  try {
    const out = git(['-C', target, 'rev-parse', '--show-toplevel']).trim();
    return out || null;
  } catch {
    return null;
  }
}

export interface AddProjectInput {
  /** Registry alias; generated from the path when absent. */
  alias?: string;
  role?: string;
  /** Absolute or `~/`-prefixed path of the repo to register. */
  path: string;
}

export interface AddProjectResult {
  entry: ProjectEntry;
  /** True when the project had to be added to Orca first. */
  addedToOrca: boolean;
  repoId: string;
}

export interface AddProjectOptions {
  home: string;
  cmd?: string;
  run?: OrcaRun;
  git?: GitRun;
  /** Overrides the repo list when the caller already has one. */
  repos?: OrcaRepo[];
}

/**
 * Registers a path from the filesystem: it must be a git repo, and when Orca does not
 * know it yet the repo is added there first so dispatch can find it later.
 */
export function addProjectFromPath(input: AddProjectInput, options: AddProjectOptions): AddProjectResult {
  const { home } = options;
  const cmd = options.cmd ?? orcaCommand();
  const run = options.run ?? execOrca;
  const target = input.path.trim();
  if (!target) throw new Error('a repository path is required');
  if (!fs.existsSync(target)) throw new Error(`${target} does not exist`);
  const real = repoPath(target);
  const toplevel = gitTopLevel(real, options.git);
  if (!toplevel) throw new Error(`${target} is not a git repository (no "git rev-parse --show-toplevel" result)`);

  const reg = loadRegistry(home) ?? { version: 1, sessions: [] as ProjectEntry[] };
  const taken = new Set(reg.sessions.map((s) => s.name));
  const alias = input.alias?.trim() ? validateName(input.alias.trim()) : uniqueAlias(aliasFromPath(real), taken);
  if (taken.has(alias)) throw new Error(`"${alias}" already exists in ${registryPath(home)}`);
  const alreadyInPath = reg.sessions.find((s) => repoPath(s.cwd) === real);
  if (alreadyInPath) throw new Error(`${real} is already registered as "${alreadyInPath.name}"`);

  let repos = options.repos ?? listOrcaRepos(cmd, run);
  let repo = repos.find((r) => repoPath(r.path) === real);
  let addedToOrca = false;
  if (!repo) {
    run(cmd, ['repo', 'add', '--path', real, '--json']);
    addedToOrca = true;
    repos = listOrcaRepos(cmd, run);
    repo = repos.find((r) => repoPath(r.path) === real);
    if (!repo) throw new Error(`${real} was added to Orca but does not appear in "${cmd} repo list --json"`);
  }

  const entry: ProjectEntry = { name: alias, cwd: real, role: input.role?.trim() || 'dev' };
  reg.sessions.push(entry);
  saveRegistry(home, reg);
  return { entry, addedToOrca, repoId: repo.id };
}

export interface AddFromOrcaInput {
  /** Repo path or id, as the dialog received it. */
  repoId?: string;
  path?: string;
  alias?: string;
  role?: string;
}

/** Registers a repo Orca already knows; nothing is added to Orca here. */
export function addProjectFromOrca(
  input: AddFromOrcaInput,
  options: { home: string; repos: OrcaRepo[] },
): AddProjectResult {
  const { home, repos } = options;
  const repo = repos.find((r) => (input.repoId && r.id === input.repoId) || (input.path && repoPath(r.path) === repoPath(input.path)));
  if (!repo) throw new Error('that repo is not in the Orca list; refresh and pick one from the dialog');
  const real = repoPath(repo.path);
  const reg = loadRegistry(home) ?? { version: 1, sessions: [] as ProjectEntry[] };
  if (reg.sessions.some((s) => repoPath(s.cwd) === real)) {
    throw new Error(`${real} is already registered in ${registryPath(home)}`);
  }
  const taken = new Set(reg.sessions.map((s) => s.name));
  const alias = input.alias?.trim() ? validateName(input.alias.trim()) : uniqueAlias(aliasFromPath(real), taken);
  if (taken.has(alias)) throw new Error(`"${alias}" already exists in ${registryPath(home)}`);
  const entry: ProjectEntry = { name: alias, cwd: real, role: input.role?.trim() || 'dev' };
  reg.sessions.push(entry);
  saveRegistry(home, reg);
  return { entry, addedToOrca: false, repoId: repo.id };
}

export function removeProject(home: string, name: string): ProjectEntry {
  validateName(name);
  const reg = loadRegistry(home);
  if (!reg || !reg.sessions.some((s) => s.name === name)) {
    throw new Error(`"${name}" is not in ${registryPath(home)}`);
  }
  const entry = reg.sessions.find((s) => s.name === name)!;
  reg.sessions = reg.sessions.filter((s) => s.name !== name);
  saveRegistry(home, reg);
  return entry;
}