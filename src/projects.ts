import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import YAML from 'yaml';
import { expandHome } from './paths.js';
import {
  assertNoLegacyProviderKey, loadPreviewGlobalConfig, parsePreviewConfig, type PreviewProjectConfig,
} from './preview-config.js';
import { parseCapacity, parseVerifyConfig, type Capacity, type VerifyConfig } from './verify.js';
import { parseSkillSpec } from './todos/skill-spec.js';

/**
 * How one project runs its worker agent (`runner:`). Every field is optional, so a project only
 * names what it pins.
 */
export interface AgentModelConfig {
  agent?: string;
  model?: string;
  effort?: string;
  /** Skill the worker starts with (`<name> [--arg …]`); absent falls back to `defaults.skill`. */
  skill?: string;
  /** Stop the agent once its work has concluded. Absent means off. */
  stopAfterDone?: boolean;
  /** Seconds a finished agent is left alone before it is stopped; defaults to 120. */
  idleGraceSec?: number;
}

/** How long a finished worker may sit idle before it is stopped; absent keeps 120 seconds. */
export const DEFAULT_IDLE_GRACE_SEC = 120;

export interface StopPolicy {
  stopAfterDone: boolean;
  idleGraceSec: number;
}

/**
 * The lifecycle policy of one project's worker. It lives beside `runner:` in the registry and is
 * off unless a person turns it on, so an existing registry keeps the old behaviour byte for byte.
 */
export function stopPolicyOf(registry: ProjectRegistry | null, project: string | undefined): StopPolicy {
  const runner = registry?.sessions.find((entry) => entry.name === project)?.runner;
  return {
    stopAfterDone: runner?.stopAfterDone === true,
    idleGraceSec: runner?.idleGraceSec ?? DEFAULT_IDLE_GRACE_SEC,
  };
}

export interface ProjectEntry {
  name: string;
  cwd: string;
  role: string;
  /** Worker agent/model/effort for this project; absent falls back to `todos.yaml defaults`. */
  runner?: AgentModelConfig;
  /** How this project proves a change works; absent means the verify step is skipped entirely. */
  verify?: VerifyConfig;
  /** Docker self-hosted preview & AI verification configuration. */
  preview?: PreviewProjectConfig;
  /** Whether a PR's CI gates the done report and approval; absent keeps the gate active. */
  ci?: ProjectCiConfig;
}

/** `ci:` in projects.yaml: the per-project switch for the CI gate. */
export interface ProjectCiConfig {
  /** False lets `approve`/`wait`/`done` through without a green CI for this project. */
  required?: boolean;
}

export interface ProjectRegistry {
  version: 1;
  sessions: ProjectEntry[];
  /** Machine-wide test-stack budget; absent means the documented defaults. */
  capacity?: Capacity;
}

export interface OrcaRepo {
  id: string;
  path: string;
  worktreeBaseRef?: string;
}

export interface ResolvedProject {
  name: string;
  cwd: string;
  role: string;
  repoId: string;
  baseRef: string | null;
}

const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

/** Why a per-project `review:` setting is refused: intec no longer runs a second review session. */
export const REVIEW_REMOVED_MESSAGE = 'review đã bỏ — worker tự review bằng skill của nó rồi mở PR; chỉ cấu hình được runner';

/** Only the fields the YAML actually carries; a blank string is a typo, not "unset". */
function parseAgentModelConfig(raw: unknown, where: string): AgentModelConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${where} must be a mapping`);
  const o = raw as Record<string, unknown>;
  const out: AgentModelConfig = {};
  for (const key of ['agent', 'model', 'effort'] as const) {
    if (o[key] === undefined) continue;
    const value = o[key];
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error(`${where}.${key} must be a non-empty string`);
    }
    out[key] = value.trim();
  }
  if (o.skill !== undefined) out.skill = parseSkillSpec(o.skill, `${where}.skill`).text;
  if (o.stopAfterDone !== undefined) {
    if (typeof o.stopAfterDone !== 'boolean') throw new Error(`${where}.stopAfterDone must be true or false`);
    out.stopAfterDone = o.stopAfterDone;
  }
  if (o.idleGraceSec !== undefined) {
    const grace = o.idleGraceSec;
    if (typeof grace !== 'number' || !Number.isInteger(grace) || grace < 0) {
      throw new Error(`${where}.idleGraceSec must be an integer >= 0`);
    }
    out.idleGraceSec = grace;
  }
  return out;
}

/** `ci:` in projects.yaml: only `required` is known, and only `false` changes behaviour. */
function parseCiConfig(raw: unknown, where: string): ProjectCiConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${where} must be a mapping`);
  const o = raw as Record<string, unknown>;
  const out: ProjectCiConfig = {};
  if (o.required !== undefined) {
    if (typeof o.required !== 'boolean') throw new Error(`${where}.required must be true or false`);
    out.required = o.required;
  }
  return out;
}

/** Fields a project can pin for its worker; lifecycle keys (`stopAfterDone`, …) live beside them. */
export type ProjectModelField = 'agent' | 'model' | 'effort' | 'skill';

export interface ProjectAgentModelPatch {
  agent?: string | null;
  model?: string | null;
  effort?: string | null;
  /** `<name> [--arg …]`, validated by `parseSkillSpec`; null/blank falls back to `defaults.skill`. */
  skill?: string | null;
}

export interface ProjectModelPatch {
  /** Absent leaves `runner:` alone; null clears the pinned fields (and drops an empty block). */
  runner?: ProjectAgentModelPatch | null;
}

export interface ProjectModelConfigResult {
  file: string;
  /** False when the YAML text did not change (nothing written, even in dry-run). */
  changed: boolean;
  /** The YAML the file would hold after the patch. */
  text: string;
}

const MODEL_FIELDS: readonly ProjectModelField[] = ['agent', 'model', 'effort', 'skill'];

/** Per-machine registry; it holds personal paths, so it never lives in the kit repo. */
export function registryPath(home: string): string {
  return path.join(home, '.config', 'intec', 'projects.yaml');
}

/** Absent file = null, so callers can fall back to the current repo. */
export function loadRegistry(home: string): ProjectRegistry | null {
  const file = registryPath(home);
  if (!fs.existsSync(file)) return null;
  const raw: unknown = YAML.parse(fs.readFileSync(file, 'utf-8'));
  if (!raw || typeof raw !== 'object') throw new Error(`${file}: must be a mapping`);
  const o = raw as Record<string, unknown>;
  if (o.version !== 1) throw new Error(`${file}: unsupported version ${String(o.version)} (expected 1)`);
  const list = o.sessions ?? [];
  if (!Array.isArray(list)) throw new Error(`${file}: sessions must be a list`);
    const seen = new Set<string>();
  let globalPreviewCfg: { previewBaseDomain: string; proxyPort: number } | undefined;
  const readGlobalPreview = () => {
    if (!globalPreviewCfg) {
      try {
        const loaded = loadPreviewGlobalConfig(home);
        globalPreviewCfg = { previewBaseDomain: loaded.previewBaseDomain, proxyPort: loaded.proxyPort };
      } catch {
        globalPreviewCfg = undefined;
      }
    }
    return globalPreviewCfg;
  };
  const sessions = list.map((item, i): ProjectEntry => {
    const e = (item ?? {}) as Record<string, unknown>;
    const where = `${file}: sessions[${i}]`;
    assertNoLegacyProviderKey(e, where);
    if (typeof e.name !== 'string' || !NAME_RE.test(e.name)) throw new Error(`${where}.name must be lowercase-kebab`);
    if (typeof e.cwd !== 'string' || !e.cwd) throw new Error(`${where}.cwd is required`);
    if (seen.has(e.name)) throw new Error(`${where}: duplicate name "${e.name}"`);
    seen.add(e.name);
    const entry: ProjectEntry = { name: e.name, cwd: e.cwd, role: typeof e.role === 'string' && e.role ? e.role : 'dev' };
    if (e.runner !== undefined && e.runner !== null) {
      entry.runner = parseAgentModelConfig(e.runner, `${where}.runner`);
    }
    // `review:` belonged to the two-session review intec no longer runs; it is ignored here and
    // dropped by the next `saveRegistry`.
    if (e.verify !== undefined && e.verify !== null) {
      entry.verify = parseVerifyConfig(e.verify, `${where}.verify`, e.name);
    }
    if (e.preview !== undefined && e.preview !== null) {
      entry.preview = parsePreviewConfig(e.preview, `${where}.preview`, readGlobalPreview());
    }
    if (e.ci !== undefined && e.ci !== null) {
      entry.ci = parseCiConfig(e.ci, `${where}.ci`);
    }
    return entry;
  });
  return { version: 1, sessions, capacity: parseCapacity(o.capacity, `${file}: capacity`) };
}

/**
 * Writes the registry back without losing anything the reader does not own: `capacity:` and every
 * session's `runner:`/`verify:`/`ci:` blocks (plus any other key a person added) survive
 * `project add`/`remove`. Only the keys `name`, `cwd` and `role` are rewritten, and the retired
 * `review:` block is removed.
 */
export function saveRegistry(home: string, reg: ProjectRegistry): string {
  const file = registryPath(home);
  let doc: YAML.Document;
  if (fs.existsSync(file)) {
    doc = YAML.parseDocument(fs.readFileSync(file, 'utf-8'));
    if (doc.errors.length) throw new Error(`${file}: ${doc.errors[0].message}`);
  } else {
    doc = new YAML.Document();
  }
  // An empty file has no document body; rebuild one rather than casting a node into it.
  if (!doc.contents) doc = new YAML.Document({ version: reg.version });
  doc.set('version', reg.version);
  const previous = new Map<string, YAML.YAMLMap>();
  const current = doc.get('sessions');
  if (YAML.isSeq(current)) {
    for (const node of current.items) {
      if (!YAML.isMap(node)) continue;
      const name = node.get('name');
      if (typeof name === 'string') previous.set(name, node);
    }
  }
  const sessions = doc.createNode([]) as YAML.YAMLSeq;
  for (const entry of reg.sessions) {
    const node = previous.get(entry.name);
    if (node) {
      node.set('cwd', entry.cwd);
      node.set('role', entry.role);
      node.delete('review');
      if (entry.preview && !node.has('preview')) {
        node.set('preview', doc.createNode(entry.preview));
      }
      if (entry.ci && !node.has('ci')) {
        node.set('ci', doc.createNode(entry.ci));
      }
      sessions.add(node);
    } else {
      const fresh: Record<string, unknown> = { name: entry.name, cwd: entry.cwd, role: entry.role };
      if (entry.preview) fresh.preview = entry.preview;
      if (entry.ci) fresh.ci = entry.ci;
      if (Object.keys(fresh).length > 3) sessions.add(doc.createNode(fresh));
      else sessions.add(doc.createNode(fresh, { flow: true }));
    }
  }
  doc.set('sessions', sessions);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, doc.toString());
  return file;
}

/** Edits the `runner:` mapping in place so comments, flow style and every other key survive. */
function applyRunnerPatch(
  doc: YAML.Document,
  session: YAML.YAMLMap,
  patch: ProjectAgentModelPatch | null | undefined,
  where: string,
): void {
  if (patch === undefined) return;
  if (patch !== null && (typeof patch !== 'object' || Array.isArray(patch))) {
    throw new Error(`${where} must be a mapping or null`);
  }
  if (patch !== null) {
    for (const key of Object.keys(patch)) {
      if (!MODEL_FIELDS.includes(key as ProjectModelField)) {
        throw new Error(`${where}.${key} is not supported (expected agent, model, effort or skill)`);
      }
    }
  }
  const existing = session.get('runner', true);
  if (existing !== undefined && existing !== null && !YAML.isMap(existing)) {
    throw new Error(`${where} must be a mapping`);
  }
  const map = YAML.isMap(existing) ? existing : null;
  const changes = new Map<ProjectModelField, string | null>();
  if (patch === null) {
    for (const field of MODEL_FIELDS) if (map?.has(field)) changes.set(field, null);
  } else {
    for (const field of MODEL_FIELDS) {
      if (!Object.hasOwn(patch, field)) continue;
      const raw = patch[field];
      let value: string | null;
      if (raw === null || (typeof raw === 'string' && raw.trim() === '')) {
        value = null;
      } else if (typeof raw === 'string') {
        // The skill becomes the first prompt line, so it is normalised by the one validator.
        value = field === 'skill' ? parseSkillSpec(raw, `${where}.skill`).text : raw.trim();
      } else {
        throw new Error(`${where}.${field} must be a non-empty string or null`);
      }
      const same = value === null ? !map?.has(field) : map?.get(field) === value;
      if (!same) changes.set(field, value);
    }
  }
  if (changes.size === 0) {
    if (map) parseAgentModelConfig(map.toJSON(doc), where);
    return;
  }
  const hasSet = [...changes.values()].some((value) => value !== null);
  if (!hasSet && !map) return;
  const node = map ?? (doc.createNode({}) as YAML.YAMLMap);
  if (!map) session.set('runner', node);
  for (const [field, value] of changes) {
    if (value === null) node.delete(field);
    else node.set(field, value);
  }
  if (node.items.length === 0) {
    session.delete('runner');
    return;
  }
  // Validate the edited block through the same reader that loads projects.yaml.
  parseAgentModelConfig(node.toJSON(doc), where);
}

/**
 * The single writer for per-project `runner:` settings (agent, model, effort, skill), shared by the
 * dashboard route and `intec project set`. It edits the YAML document directly, keeps comments and
 * every key it does not own (`stopAfterDone`, `idleGraceSec`, `verify`, `preview`, `capacity`), and
 * leaves the file byte-for-byte unchanged when the patch changes nothing. A write that does change
 * the session also drops its retired `review:` block, as `saveRegistry` does.
 */
export function setProjectModelConfig(
  home: string,
  name: string,
  patch: ProjectModelPatch,
  options: { dryRun?: boolean } = {},
): ProjectModelConfigResult {
  const file = registryPath(home);
  if (!fs.existsSync(file)) throw new Error(`"${name}" is not in ${file}`);
  const original = fs.readFileSync(file, 'utf-8');
  const doc = YAML.parseDocument(original);
  if (doc.errors.length) throw new Error(`${file}: ${doc.errors[0].message}`);
  const sessions = doc.get('sessions');
  if (!YAML.isSeq(sessions)) throw new Error(`"${name}" is not in ${file}`);
  let session: YAML.YAMLMap | null = null;
  for (const item of sessions.items) {
    if (!YAML.isMap(item)) continue;
    const itemName = item.get('name');
    if (typeof itemName === 'string' && itemName === name) {
      session = item;
      break;
    }
  }
  if (!session) throw new Error(`"${name}" is not in ${file}`);
  if (Object.hasOwn(patch, 'review')) {
    throw new Error(REVIEW_REMOVED_MESSAGE);
  }
  applyRunnerPatch(doc, session, patch.runner, `${file}: ${name}.runner`);
  if (doc.toString({ lineWidth: 0 }) !== original) session.delete('review');
  const text = doc.toString({ lineWidth: 0 });
  const changed = text !== original;
  if (changed && options.dryRun !== true) fs.writeFileSync(file, text);
  return { file, changed, text };
}

export function validateName(name: string | undefined): string {
  if (!name || !NAME_RE.test(name)) throw new Error('project name must be lowercase-kebab');
  return name;
}

function realOrResolved(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** Orca outside its own terminal is `orca-ide`; bare `orca` is the GNOME screen reader. */
export function orcaCommand(): string {
  return process.env.ORCA_CLI_COMMAND || 'orca-ide';
}

export function findOnPath(name: string): string | null {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // keep looking
    }
  }
  return null;
}

/**
 * A systemd user session or a spawned service often lacks ~/.local/bin in PATH, so the
 * caller pins the Orca executable it can actually run.
 */
export function resolveOrcaExecutable(explicit?: string | null): string | null {
  const wanted = explicit ?? orcaCommand();
  return path.isAbsolute(wanted) ? wanted : findOnPath(wanted);
}

export interface PiResolveDeps {
  find?: (name: string) => string | null;
  home?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Test seam: report whether a fallback candidate is an executable file. */
  executable?: (candidate: string) => boolean;
}

function isExecutableFile(candidate: string): boolean {
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Like {@link resolveOrcaExecutable}, plus the usual pi install dirs (~/.bun/bin, ~/.local/bin,
 * ~/.npm-global/bin, $BUN_INSTALL/bin) for when a service PATH lacks them. Null when not found.
 */
export function resolvePiExecutable(explicit?: string | null, deps: PiResolveDeps = {}): string | null {
  const find = deps.find ?? findOnPath;
  const wanted = explicit?.trim();
  if (wanted) return path.isAbsolute(wanted) ? wanted : find(wanted);
  const onPath = find('pi');
  if (onPath) return onPath;
  const home = deps.home ?? os.homedir();
  const env = deps.env ?? process.env;
  const executable = deps.executable ?? isExecutableFile;
  const name = (deps.platform ?? process.platform) === 'win32' ? 'pi.exe' : 'pi';
  const dirs = [
    env.BUN_INSTALL ? path.join(env.BUN_INSTALL, 'bin') : null,
    path.join(home, '.bun', 'bin'),
    path.join(home, '.local', 'bin'),
    path.join(home, '.npm-global', 'bin'),
  ];
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (executable(candidate)) return candidate;
  }
  return null;
}

/** One place that shells out to Orca, so tests can inject a runner instead. */
export type OrcaRun = (cmd: string, args: string[]) => string;

export function execOrca(cmd: string, args: string[]): string {
  return execFileSync(cmd, args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
}

export function listOrcaRepos(cmd = orcaCommand(), run: OrcaRun = execOrca): OrcaRepo[] {
  let out: string;
  try {
    out = run(cmd, ['repo', 'list', '--json']);
  } catch (e) {
    throw new Error(`cannot list Orca repos with "${cmd} repo list --json": ${e instanceof Error ? e.message : String(e)}`);
  }
  const parsed = JSON.parse(out) as { result?: { repos?: OrcaRepo[] } };
  return parsed.result?.repos ?? [];
}

/** Resolves every name or throws one error listing all problems, so nothing is half-dispatched. */
export function resolveProjects(
  reg: ProjectRegistry,
  names: string[],
  home: string,
  repos: OrcaRepo[],
): ResolvedProject[] {
  const problems: string[] = [];
  const resolved: ResolvedProject[] = [];
  const byPath = new Map(repos.map((r) => [realOrResolved(r.path), r]));
  for (const name of names) {
    const entry = reg.sessions.find((e) => e.name === name);
    if (!entry) {
      problems.push(`"${name}" is not in the registry (known: ${reg.sessions.map((e) => e.name).join(', ') || 'none'})`);
      continue;
    }
    const cwd = path.resolve(expandHome(entry.cwd, home));
    if (!fs.existsSync(cwd)) {
      problems.push(`"${name}": cwd ${cwd} does not exist`);
      continue;
    }
    const repo = byPath.get(realOrResolved(cwd));
    if (!repo) {
      problems.push(`"${name}": ${cwd} is not registered in Orca (add it with: ${orcaCommand()} repo add --path ${cwd})`);
      continue;
    }
    resolved.push({ name, cwd, role: entry.role, repoId: repo.id, baseRef: repo.worktreeBaseRef ?? null });
  }
  if (problems.length) throw new Error(problems.join('\n'));
  return resolved;
}
