import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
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
/** The same call without blocking the event loop; a synchronous {@link SkillRun} fits it too. */
export type SkillRunAsync = (cmd: string, args: string[], options: SkillRunOptions) => string | Promise<string>;

export const SKILL_RPC_ARGS: readonly string[] = ['--mode', 'rpc', '--no-session'];
export const SKILL_RPC_REQUEST = `${JSON.stringify({ id: '1', type: 'get_commands' })}\n`;
/** pi plus its extensions takes several seconds to start; a minute is the ceiling, not the norm. */
export const SKILL_RPC_TIMEOUT_MS = 60_000;
export const SKILL_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
/** A failed pi call is remembered this long, so a broken pi is not restarted on every request. */
export const SKILL_ERROR_TTL_MS = 5 * 60 * 1000;
const STDOUT_MAX_BYTES = 32 * 1024 * 1024;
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
    maxBuffer: STDOUT_MAX_BYTES,
    windowsHide: true,
  });
  const stdout = typeof result.stdout === 'string' ? result.stdout : '';
  if (stdout.trim()) return stdout;
  if (result.error) throw result.error;
  const stderr = typeof result.stderr === 'string' ? result.stderr.trim() : '';
  throw new Error(stderr || `exited with ${result.status ?? result.signal ?? 'no status'} and no output`);
}

/** Whether stdout already holds pi's whole `get_commands` reply line. */
function hasGetCommandsReply(stdout: string): boolean {
  const end = stdout.lastIndexOf('\n');
  if (end < 0) return false;
  return stdout.slice(0, end).split('\n').some((line) => line.includes('"get_commands"') && line.includes('"response"'));
}

/**
 * {@link defaultSkillRun} without blocking: pi is spawned, its reply is taken as soon as the
 * `get_commands` line is complete, and a pi that is still running then, or at the timeout, is
 * killed so no child outlives the call.
 */
export function defaultSkillRunAsync(cmd: string, args: string[], options: SkillRunOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(cmd, args, { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const finish = (error: Error | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      if (stdout.trim()) resolve(stdout);
      else reject(error ?? new Error(stderr.trim() || 'exited with no output'));
    };
    const timer = setTimeout(() => {
      finish(new Error(`timed out after ${options.timeoutMs} ms`));
    }, options.timeoutMs);
    child.stdout.setEncoding('utf-8');
    child.stderr.setEncoding('utf-8');
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length + chunk.length > STDOUT_MAX_BYTES) {
        finish(new Error(`printed more than ${STDOUT_MAX_BYTES} bytes`));
        return;
      }
      stdout += chunk;
      if (hasGetCommandsReply(stdout)) finish(null);
    });
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < 64 * 1024) stderr += chunk;
    });
    child.on('error', (error) => finish(error));
    child.on('close', (code, signal) => {
      finish(new Error(stderr.trim() || `exited with ${code ?? signal ?? 'no status'} and no output`));
    });
    // pi may exit before reading stdin; a write error then is the exit, reported by 'close'.
    child.stdin.on('error', () => {});
    child.stdin.end(options.input);
  });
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

interface SkillRequest {
  home: string;
  cwd: string;
  cmd: string;
  env: NodeJS.ProcessEnv;
  now: () => number;
  cached: SkillCatalogue | null;
  /** The cached answer when it may be used as is. */
  hit: SkillCatalogue | null;
}

/**
 * Failed pi calls per home and cwd, in memory: the persisted cache only ever holds a good list,
 * while a broken pi is answered from here for {@link SKILL_ERROR_TTL_MS} instead of restarted.
 */
const RECENT_ERRORS = new Map<string, { at: number; catalogue: SkillCatalogue }>();
/** One pi call per home and cwd at a time; concurrent callers share it. */
const IN_FLIGHT = new Map<string, Promise<SkillCatalogue>>();

function requestKey(home: string, cwd: string): string {
  return `${path.resolve(home)}\0${cwd}`;
}

function prepare(options: Omit<LoadSkillsOptions, 'run'>): SkillRequest {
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
  const request: SkillRequest = { home, cwd, cmd: options.command ?? 'pi', env, now, cached, hit: null };
  if (refresh) return request;
  if (cached) {
    const age = now() - Date.parse(cached.fetchedAt);
    const fresh = Number.isFinite(age) && age >= 0 && age < ttl && cached.skills.length > 0 && !cached.error;
    if (fresh && !piConfigChangedSince(agentDir, cached.fetchedAt)) {
      request.hit = { ...cached, cached: true };
      return request;
    }
  }
  const failed = RECENT_ERRORS.get(requestKey(home, cwd));
  if (failed) {
    const age = now() - failed.at;
    if (age >= 0 && age < SKILL_ERROR_TTL_MS) request.hit = { ...failed.catalogue, cached: true };
    else RECENT_ERRORS.delete(requestKey(home, cwd));
  }
  return request;
}

function succeeded(request: SkillRequest, stdout: string): SkillCatalogue {
  const fresh: SkillCatalogue = {
    cwd: request.cwd, fetchedAt: new Date(request.now()).toISOString(), error: null, skills: parseGetCommands(stdout),
  };
  writeSkillCache(request.home, fresh);
  RECENT_ERRORS.delete(requestKey(request.home, request.cwd));
  return { ...fresh, cached: false };
}

function failed(request: SkillRequest, e: unknown): SkillCatalogue {
  const error = e instanceof Error ? e.message : String(e);
  const catalogue: SkillCatalogue = {
    cwd: request.cwd,
    fetchedAt: request.cached?.fetchedAt ?? new Date(0).toISOString(),
    error: `cannot list skills with "${request.cmd} ${SKILL_RPC_ARGS.join(' ')}" in ${request.cwd}: ${error}`,
    skills: request.cached?.skills ?? [],
    cached: false,
  };
  RECENT_ERRORS.set(requestKey(request.home, request.cwd), { at: request.now(), catalogue });
  return catalogue;
}

function runOptions(request: SkillRequest): SkillRunOptions {
  if (!fs.existsSync(request.cwd)) throw new Error(`directory ${request.cwd} does not exist`);
  return { cwd: request.cwd, input: SKILL_RPC_REQUEST, env: request.env, timeoutMs: SKILL_RPC_TIMEOUT_MS };
}

/**
 * Cache first, then pi; a failing pi keeps the last good list, records the error and is not asked
 * again for {@link SKILL_ERROR_TTL_MS} unless `refresh` is set. Blocks until pi answers: only for
 * a CLI pass, never inside a request handler (see {@link loadSkillsAsync}).
 */
export function loadSkills(options: LoadSkillsOptions): SkillCatalogue {
  const request = prepare(options);
  if (request.hit) return request.hit;
  try {
    return succeeded(request, (options.run ?? defaultSkillRun)(request.cmd, [...SKILL_RPC_ARGS], runOptions(request)));
  } catch (e) {
    return failed(request, e);
  }
}

export interface LoadSkillsAsyncOptions extends Omit<LoadSkillsOptions, 'run'> {
  run?: SkillRunAsync;
}

/**
 * {@link loadSkills} for the web server: pi runs as a child the event loop does not wait on, and
 * concurrent requests for the same home and cwd share one pi call.
 */
export function loadSkillsAsync(options: LoadSkillsAsyncOptions): Promise<SkillCatalogue> {
  const request = prepare(options);
  if (request.hit) return Promise.resolve(request.hit);
  const key = requestKey(request.home, request.cwd);
  const running = IN_FLIGHT.get(key);
  if (running) return running;
  const run = options.run ?? defaultSkillRunAsync;
  const call = (async () => {
    try {
      return succeeded(request, await run(request.cmd, [...SKILL_RPC_ARGS], runOptions(request)));
    } catch (e) {
      return failed(request, e);
    } finally {
      IN_FLIGHT.delete(key);
    }
  })();
  IN_FLIGHT.set(key, call);
  return call;
}
