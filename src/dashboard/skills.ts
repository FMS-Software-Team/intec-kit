import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { piAgentDir, piConfigChangedSince } from './models.js';

/**
 * Skill catalogue for worker dispatch and the Settings combobox. The only source is pi itself:
 * `pi --mode rpc --no-session` answers `get_commands` with every skill it would load in that
 * directory (packages, settings filters and `<cwd>/.pi/skills` already applied), so intec never
 * re-implements pi's discovery rules. One call costs seconds, so the answer is cached per cwd.
 */

export interface SkillInfo {
  /** Name without pi's `skill:` prefix; what `/skill:<name>` loads. */
  name: string;
  description: string;
  /** pi's `sourceInfo.scope`: `user` (installed for the machine) or `project` (`<cwd>/.pi/skills`). */
  scope: string;
  path: string | null;
}

export interface SkillCatalogue {
  /** Directory pi was started in; skills of `<cwd>/.pi/skills` depend on it. */
  cwd: string;
  fetchedAt: string;
  error: string | null;
  skills: SkillInfo[];
  /** True when this answer came from the cache instead of a fresh pi call. Never persisted. */
  cached?: boolean;
}

export interface SkillRunOptions {
  cwd: string;
  /** Written to stdin, which is then closed. */
  input: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}

/** Runs pi and returns its stdout; tests inject a fake so no real pi starts. */
export type SkillRun = (cmd: string, args: string[], options: SkillRunOptions) => string;

export const SKILL_RPC_ARGS: readonly string[] = ['--mode', 'rpc', '--no-session'];
export const SKILL_RPC_REQUEST = `${JSON.stringify({ id: '1', type: 'get_commands' })}\n`;
/** pi plus its extensions takes several seconds to start; a minute is the ceiling, not the norm. */
export const SKILL_RPC_TIMEOUT_MS = 60_000;
export const SKILL_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const DESCRIPTION_MAX = 200;

/**
 * pi may keep running after it answered, so the reply is read from whatever stdout holds even when
 * the call timed out or exited non-zero; only a run without stdout is an error here.
 */
export function defaultSkillRun(cmd: string, args: string[], options: SkillRunOptions): string {
  const result = spawnSync(cmd, args, {
    cwd: options.cwd,
    env: options.env,
    input: options.input,
    encoding: 'utf-8',
    timeout: options.timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  const stdout = typeof result.stdout === 'string' ? result.stdout : '';
  if (stdout.trim()) return stdout;
  if (result.error) throw result.error;
  const stderr = typeof result.stderr === 'string' ? result.stderr.trim() : '';
  throw new Error(stderr || `exited with ${result.status ?? result.signal ?? 'no status'} and no output`);
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/**
 * Reads the `get_commands` reply out of pi's RPC stdout. Every other line (extension UI requests,
 * events, log noise) is skipped; only commands whose `source` is `skill` are kept.
 */
export function parseGetCommands(stdout: string): SkillInfo[] {
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let parsed: Record<string, unknown> | null;
    try {
      parsed = record(JSON.parse(trimmed));
    } catch {
      continue;
    }
    if (parsed?.type !== 'response' || parsed.command !== 'get_commands') continue;
    if (parsed.success === false) {
      throw new Error(`pi get_commands failed: ${typeof parsed.error === 'string' ? parsed.error : 'no reason given'}`);
    }
    const commands = record(parsed.data)?.commands;
    if (!Array.isArray(commands)) throw new Error('pi get_commands reply has no data.commands list');
    const skills: SkillInfo[] = [];
    const seen = new Set<string>();
    for (const entry of commands) {
      const command = record(entry);
      if (command?.source !== 'skill' || typeof command.name !== 'string') continue;
      const name = command.name.replace(/^skill:/, '').trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const source = record(command.sourceInfo);
      const description = typeof command.description === 'string' ? command.description.replace(/\s+/g, ' ').trim() : '';
      skills.push({
        name,
        description: description.length > DESCRIPTION_MAX ? `${description.slice(0, DESCRIPTION_MAX - 1)}…` : description,
        scope: typeof source?.scope === 'string' ? source.scope : 'user',
        path: typeof source?.path === 'string' ? source.path : null,
      });
    }
    return skills.sort((a, b) => a.name.localeCompare(b.name));
  }
  throw new Error('pi --mode rpc printed no get_commands reply');
}

export function skillsCachePath(home: string): string {
  return path.join(home, '.local', 'state', 'intec', 'skills.json');
}

interface SkillCacheFile {
  version: 1;
  byCwd: Record<string, SkillCatalogue>;
}

function readSkillCacheFile(home: string): SkillCacheFile {
  try {
    const raw = record(JSON.parse(fs.readFileSync(skillsCachePath(home), 'utf-8')));
    const byCwd = record(raw?.byCwd);
    if (raw?.version !== 1 || !byCwd) return { version: 1, byCwd: {} };
    const out: Record<string, SkillCatalogue> = {};
    for (const [cwd, value] of Object.entries(byCwd)) {
      const entry = record(value);
      if (!entry || !Array.isArray(entry.skills) || typeof entry.fetchedAt !== 'string') continue;
      out[cwd] = {
        cwd,
        fetchedAt: entry.fetchedAt,
        error: typeof entry.error === 'string' ? entry.error : null,
        skills: entry.skills as SkillInfo[],
      };
    }
    return { version: 1, byCwd: out };
  } catch {
    return { version: 1, byCwd: {} };
  }
}

export function readSkillCache(home: string, cwd: string): SkillCatalogue | null {
  return readSkillCacheFile(home).byCwd[path.resolve(cwd)] ?? null;
}

/** Atomic per write; two writers racing can only lose the other's entry, never corrupt the file. */
export function writeSkillCache(home: string, catalogue: SkillCatalogue): void {
  const file = skillsCachePath(home);
  const current = readSkillCacheFile(home);
  const { cached: _cached, ...entry } = catalogue;
  current.byCwd[path.resolve(catalogue.cwd)] = { ...entry, cwd: path.resolve(catalogue.cwd) };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.writeFileSync(tmp, `${JSON.stringify(current, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/**
 * pi's config dir for a home that was named explicitly (`--home`, a service for another user):
 * then pi must read that home, not whatever `PI_CODING_AGENT_DIR` this process inherited.
 * Undefined for the real home, so a person's own `PI_CODING_AGENT_DIR` keeps working.
 */
export function explicitPiAgentDir(home: string, realHome: string = os.homedir()): string | undefined {
  return path.resolve(home) === path.resolve(realHome) ? undefined : path.join(home, '.pi', 'agent');
}

export interface LoadSkillsOptions {
  home: string;
  /** Directory pi is started in: the project the worker runs for. */
  cwd: string;
  /** Forces pi's config dir for the child (see {@link explicitPiAgentDir}). */
  agentDir?: string;
  /** Environment pi inherits; tests inject one. */
  env?: NodeJS.ProcessEnv;
  /** `pi` by default. */
  command?: string;
  run?: SkillRun;
  /** Ignore the cache and ask pi again. */
  refresh?: boolean;
  ttlMs?: number;
  now?: () => number;
}

/** Cache first, then pi; a failing pi keeps the last good list and records the error. */
export function loadSkills(options: LoadSkillsOptions): SkillCatalogue {
  const { home, refresh = false } = options;
  const cwd = path.resolve(options.cwd);
  const now = options.now ?? Date.now;
  const ttl = options.ttlMs ?? SKILL_CACHE_TTL_MS;
  const inherited = options.env ?? process.env;
  const env: NodeJS.ProcessEnv = options.agentDir
    ? { ...inherited, PI_CODING_AGENT_DIR: options.agentDir }
    : { ...inherited };
  const agentDir = options.agentDir ?? piAgentDir(home, inherited);
  const cached = readSkillCache(home, cwd);
  if (!refresh && cached) {
    const age = now() - Date.parse(cached.fetchedAt);
    const fresh = Number.isFinite(age) && age >= 0 && age < ttl && cached.skills.length > 0 && !cached.error;
    if (fresh && !piConfigChangedSince(agentDir, cached.fetchedAt)) return { ...cached, cached: true };
  }
  const cmd = options.command ?? 'pi';
  const run = options.run ?? defaultSkillRun;
  try {
    if (!fs.existsSync(cwd)) throw new Error(`directory ${cwd} does not exist`);
    const skills = parseGetCommands(run(cmd, [...SKILL_RPC_ARGS], {
      cwd, input: SKILL_RPC_REQUEST, env, timeoutMs: SKILL_RPC_TIMEOUT_MS,
    }));
    const fresh: SkillCatalogue = { cwd, fetchedAt: new Date(now()).toISOString(), error: null, skills };
    writeSkillCache(home, fresh);
    return { ...fresh, cached: false };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    return {
      cwd,
      fetchedAt: cached?.fetchedAt ?? new Date(0).toISOString(),
      error: `cannot list skills with "${cmd} ${SKILL_RPC_ARGS.join(' ')}" in ${cwd}: ${error}`,
      skills: cached?.skills ?? [],
      cached: false,
    };
  }
}
