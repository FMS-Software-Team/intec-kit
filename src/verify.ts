import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

/**
 * Layer 1 of the harness contract: intec knows nothing about Playwright, xunit or `go test`.
 * A project declares five commands, intec runs them in the worker's worktree, reads exit codes
 * and weighs the machine. Everything in this module is queue-free so `todos.ts` can compose it.
 */

// ---------------------------------------------------------------------------
// capacity: how much of this machine a pool of stacks may take

export interface Capacity {
  /** Cores a pass may hold at once; defaults to 3 of 4. */
  cpu_budget: number;
  /** Reserve that must stay free on the filesystem that holds DockerRootDir. */
  disk_floor_gb: number;
  /** Warm stacks kept alive before the least recently used one is reaped. */
  max_warm_stacks: number;
  /** Idle time after which a warm stack is reaped; stored in seconds. */
  stack_idle_ttl_seconds: number;
  /** Inclusive port range stacks are placed in. */
  port_band: [number, number];
  /** Ceiling of the RAM every live agent's estimated peak may add up to; defaults to 8 GB. */
  agent_memory_budget_gb: number;
  /** Soft cap on concurrently running preview containers under intec-preview.slice; defaults to 3. */
  max_running_previews?: number;
}

export const DEFAULT_MAX_RUNNING_PREVIEWS = 3;

export const DEFAULT_CAPACITY: Capacity = {
  cpu_budget: 3,
  disk_floor_gb: 25,
  max_warm_stacks: 6,
  stack_idle_ttl_seconds: 90 * 60,
  port_band: [3100, 3999],
  agent_memory_budget_gb: 8,
};

export function maxRunningPreviewsOf(capacity: Pick<Capacity, 'max_running_previews'>): number {
  return capacity.max_running_previews ?? DEFAULT_MAX_RUNNING_PREVIEWS;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function asMapping(value: unknown, where: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${where} must be a mapping`);
  return value as Record<string, unknown>;
}

function integerAtLeast(value: unknown, where: string, min: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw new Error(`${where} must be an integer >= ${min}`);
  }
  return value;
}

/** A budget may be fractional (`1.5` GB), but it must be a positive, finite number. */
function positiveNumber(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${where} must be a positive number`);
  }
  return value;
}

/** `90m`, `2h`, `45s` or a bare number of seconds. */
export function parseDurationSeconds(value: unknown, where: string): number {
  if (typeof value === 'number') return integerAtLeast(value, where, 1);
  if (typeof value !== 'string') throw new Error(`${where} must be a duration such as 90m, 2h, 45s or a number of seconds`);
  const match = /^(\d+)\s*(s|m|h)?$/.exec(value.trim());
  if (!match) throw new Error(`${where} must be a duration such as 90m, 2h, 45s or a number of seconds`);
  const amount = Number(match[1]);
  const factors: Record<string, number> = { s: 1, m: 60, h: 3600 };
  const seconds = amount * (factors[match[2] ?? 's'] ?? 1);
  if (seconds < 1) throw new Error(`${where} must be at least 1 second`);
  return seconds;
}

/** A missing block means "defaults"; a malformed one is a config mistake and names its key. */
export function parseCapacity(raw: unknown, where: string): Capacity {
  const out: Capacity = { ...DEFAULT_CAPACITY, port_band: [...DEFAULT_CAPACITY.port_band] };
  if (raw === undefined || raw === null) return out;
  const o = asMapping(raw, where);
  if (o.cpu_budget !== undefined) out.cpu_budget = integerAtLeast(o.cpu_budget, `${where}.cpu_budget`, 1);
  if (o.disk_floor_gb !== undefined) out.disk_floor_gb = integerAtLeast(o.disk_floor_gb, `${where}.disk_floor_gb`, 1);
  if (o.max_warm_stacks !== undefined) out.max_warm_stacks = integerAtLeast(o.max_warm_stacks, `${where}.max_warm_stacks`, 1);
  if (o.stack_idle_ttl !== undefined) {
    out.stack_idle_ttl_seconds = parseDurationSeconds(o.stack_idle_ttl, `${where}.stack_idle_ttl`);
  }
  if (o.port_band !== undefined) {
    const band = o.port_band;
    if (!Array.isArray(band) || band.length !== 2) throw new Error(`${where}.port_band must be [start, end]`);
    const start = integerAtLeast(band[0], `${where}.port_band[0]`, 1);
    const end = integerAtLeast(band[1], `${where}.port_band[1]`, 1);
    if (start >= end) throw new Error(`${where}.port_band must have start < end`);
    out.port_band = [start, end];
  }
  if (o.agent_memory_budget_gb !== undefined) {
    out.agent_memory_budget_gb = positiveNumber(o.agent_memory_budget_gb, `${where}.agent_memory_budget_gb`);
  }
  if (o.max_running_previews !== undefined) {
    out.max_running_previews = integerAtLeast(o.max_running_previews, `${where}.max_running_previews`, 1);
  }
  return out;
}

/** Capacity of a registry that may predate the block. */
export function capacityOf(registry: { capacity?: Capacity }): Capacity {
  const capacity = registry.capacity ?? DEFAULT_CAPACITY;
  return { ...capacity, port_band: [...capacity.port_band] };
}

// ---------------------------------------------------------------------------
// verify: the five commands one project declares

export type VerifyKind = 'compose' | 'process' | 'none';

export const VERIFY_KINDS: readonly VerifyKind[] = ['compose', 'process', 'none'];

export interface VerifyCost {
  cpu: number;
  ram_mb: number;
  disk_mb: number;
}

/** Ceilings in seconds; `up` doubles as the ceiling of `health`. */
export interface VerifyTimeouts {
  up: number;
  seed: number;
  test: number;
}

export interface VerifyConfig {
  kind: VerifyKind;
  /** Compose file or process definition the commands reference; informational for intec. */
  file: string | null;
  /** Prefix of `QA_PROJECT`; defaults to the project alias. */
  namespace: string;
  /** Logical name -> base port. Slot s uses base + s*10. */
  ports: Record<string, number>;
  up: string | null;
  health: string | null;
  seed: string | null;
  test: string;
  down: string | null;
  cost: VerifyCost;
  timeout: VerifyTimeouts;
  /** Where a human finds the evidence this project considers proof. */
  evidence: string | null;
  /** Keep the stack alive between runs; false always tears it down. */
  warm: boolean;
}

export const VERIFY_COST_DEFAULTS: VerifyCost = { cpu: 1, ram_mb: 0, disk_mb: 0 };
export const VERIFY_TIMEOUT_DEFAULTS: VerifyTimeouts = { up: 180, seed: 180, test: 25 * 60 };

function stringOrNull(value: unknown, where: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new Error(`${where} must be a string`);
  const text = value.trim();
  return text ? value as string : null;
}

function parsePorts(raw: unknown, where: string): Record<string, number> {
  if (raw === undefined || raw === null) return {};
  const o = asMapping(raw, where);
  const out: Record<string, number> = {};
  for (const [name, port] of Object.entries(o)) {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) {
      throw new Error(`${where}.${name} must be a port name such as web or api`);
    }
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`${where}.${name} must be a port number 1..65535`);
    }
    out[name] = port;
  }
  return out;
}

function parseCost(raw: unknown, where: string): VerifyCost {
  if (raw === undefined || raw === null) return { ...VERIFY_COST_DEFAULTS };
  const o = asMapping(raw, where);
  const out = { ...VERIFY_COST_DEFAULTS };
  for (const key of ['cpu', 'ram_mb', 'disk_mb'] as const) {
    if (o[key] !== undefined) out[key] = integerAtLeast(o[key], `${where}.${key}`, key === 'cpu' ? 1 : 0);
  }
  return out;
}

function parseTimeouts(raw: unknown, where: string): VerifyTimeouts {
  if (raw === undefined || raw === null) return { ...VERIFY_TIMEOUT_DEFAULTS };
  const o = asMapping(raw, where);
  const out = { ...VERIFY_TIMEOUT_DEFAULTS };
  for (const key of ['up', 'seed', 'test'] as const) {
    if (o[key] !== undefined) out[key] = parseDurationSeconds(o[key], `${where}.${key}`);
  }
  return out;
}

/** A project's `verify:` block; a missing block means the whole verify step is skipped. */
export function parseVerifyConfig(raw: unknown, where: string, defaultNamespace: string): VerifyConfig {
  const o = asMapping(raw, where);
  const kind = o.kind;
  if (typeof kind !== 'string' || !VERIFY_KINDS.includes(kind as VerifyKind)) {
    throw new Error(`${where}.kind must be one of ${VERIFY_KINDS.join(', ')}`);
  }
  const test = stringOrNull(o.test, `${where}.test`);
  if (!test) throw new Error(`${where}.test is required: verify exists to run the project's tests`);
  const up = stringOrNull(o.up, `${where}.up`);
  const down = stringOrNull(o.down, `${where}.down`);
  if (kind !== 'none' && !up) throw new Error(`${where}.up is required for kind ${kind}`);
  if (kind !== 'none' && !down) throw new Error(`${where}.down is required for kind ${kind}`);
  const namespace = stringOrNull(o.namespace, `${where}.namespace`) ?? defaultNamespace;
  return {
    kind: kind as VerifyKind,
    file: stringOrNull(o.file, `${where}.file`),
    namespace,
    ports: parsePorts(o.ports, `${where}.ports`),
    up: kind === 'none' ? null : up,
    health: stringOrNull(o.health, `${where}.health`),
    seed: stringOrNull(o.seed, `${where}.seed`),
    test,
    down: kind === 'none' ? null : down,
    cost: parseCost(o.cost, `${where}.cost`),
    timeout: parseTimeouts(o.timeout, `${where}.timeout`),
    evidence: stringOrNull(o.evidence, `${where}.evidence`),
    warm: o.warm === undefined ? true : o.warm === true,
  };
}

// ---------------------------------------------------------------------------
// slots and the environment each command sees

export const SLOT_STRIDE = 10;

/** The one env name a declared port gets; declared names already match this. */
export function portEnvName(name: string): string {
  return `QA_PORT_${name.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

export function slotPorts(ports: Record<string, number>, slot: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [name, base] of Object.entries(ports)) out[name] = base + slot * SLOT_STRIDE;
  return out;
}

/**
 * Lowest slot whose whole port set fits the band and that no other live verify holds.
 * `null` means the project cannot be placed now, which becomes `verify-queued`.
 */
export function pickVerifySlot(opts: {
  ports: Record<string, number>;
  capacity: Capacity;
  usedSlots: number[];
}): number | null {
  const bases = Object.values(opts.ports);
  const [start, end] = opts.capacity.port_band;
  const minBase = bases.length ? Math.min(...bases) : start;
  const maxBase = bases.length ? Math.max(...bases) : start;
  // Every slot whose whole port set fits the band: 90 slots for a 3100-3999 band and a 3000 base.
  const first = Math.max(0, Math.ceil((start - minBase) / SLOT_STRIDE));
  const last = Math.floor((end - maxBase) / SLOT_STRIDE);
  for (let slot = first; slot <= last; slot++) {
    if (!opts.usedSlots.includes(slot)) return slot;
  }
  return null;
}

export interface VerifyEnvInput {
  namespace: string;
  slot: number;
  ports: Record<string, number>;
  todoId: number;
  worktree: string;
  out: string;
}

/**
 * Exactly the six variables the contract names: the stack identity, the slot, one port per
 * declared name, the todo, its worktree and the output directory. Nothing else is injected.
 */
export function verifyEnv(input: VerifyEnvInput): Record<string, string> {
  const env: Record<string, string> = {
    QA_PROJECT: `${input.namespace}-${input.slot}`,
    QA_SLOT: String(input.slot),
    QA_TODO: String(input.todoId),
    QA_WORKTREE: input.worktree,
    QA_OUT: input.out,
  };
  for (const [name, port] of Object.entries(slotPorts(input.ports, input.slot))) env[portEnvName(name)] = String(port);
  return env;
}

/** Absolute output directory of one verify run; logs and any evidence written by the project land here. */
export function verifyOutDir(home: string, todoId: number, at: Date): string {
  const stamp = at.toISOString().replace(/[:.]/g, '-');
  return path.join(home, '.config', 'intec', 'verify', `todo-${todoId}-${stamp}`);
}

// ---------------------------------------------------------------------------
// disk: measured on the filesystem that actually holds the images and volumes

export type DockerResult = { ok: true; out: string } | { ok: false; out: string; error: string };
export type DockerRun = (args: string[]) => DockerResult;

const DOCKER_TIMEOUT_MS = 20_000;
const GIB = 1024 ** 3;
/** Docker's root dir moves only when a person moves it, so one probe per half minute is enough. */
const ROOT_DIR_TTL_MS = 30_000;

export function execDocker(args: string[]): DockerResult {
  try {
    const out = execFileSync('docker', args, {
      encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: DOCKER_TIMEOUT_MS,
    });
    return { ok: true, out };
  } catch (e) {
    return { ok: false, out: '', error: errorText(e) };
  }
}

let rootDirCache: { at: number; path: string | null; error: string | null } | null = null;

export interface DockerRootDir {
  path: string | null;
  error: string | null;
}

/**
 * `docker info --format '{{.DockerRootDir}}'`. Never hard-coded: this machine keeps images on
 * /mnt/data while / is 86% full, and another machine will differ again.
 */
export function dockerRootDir(run: DockerRun = execDocker, now = Date.now()): DockerRootDir {
  if (run === execDocker && rootDirCache && now - rootDirCache.at < ROOT_DIR_TTL_MS) {
    return { path: rootDirCache.path, error: rootDirCache.error };
  }
  const result = run(['info', '--format', '{{.DockerRootDir}}']);
  let outcome: DockerRootDir;
  if (!result.ok) {
    outcome = { path: null, error: result.error || 'docker info failed' };
  } else if (result.out.trim()) {
    outcome = { path: result.out.trim(), error: null };
  } else {
    outcome = { path: null, error: 'docker info returned an empty DockerRootDir' };
  }
  if (run === execDocker) rootDirCache = { at: now, ...outcome };
  return outcome;
}

/** Test seam: `fs.statfsSync` is the smallest way to ask a filesystem how much room it has. */
export type StatfsFn = (target: string) => { bavail: number; bsize: number };

export const defaultStatfs: StatfsFn = (target) => {
  const stats = fs.statfsSync(target);
  return { bavail: Number(stats.bavail), bsize: Number(stats.bsize) };
};

export function diskFreeGb(target: string, statfs: StatfsFn = defaultStatfs): number | null {
  try {
    const stats = statfs(target);
    return (stats.bavail * stats.bsize) / GIB;
  } catch {
    return null;
  }
}

export interface DiskGate {
  /** True when the gate could not be measured; the caller must let the work through. */
  skipped: boolean;
  ok: boolean;
  freeGb: number | null;
  target: string | null;
  /** One line for the log: what was measured, or why it was skipped. */
  detail: string;
}

function roundGb(value: number): string {
  return (Math.round(value * 10) / 10).toString();
}

/**
 * The disk half of admission. A gate that refuses work without saying what it measured cannot
 * be debugged, so the detail line always names the path, the free space and the floor.
 */
export function diskGate(floorGb: number, opts: { docker?: DockerRun; statfs?: StatfsFn; now?: number } = {}): DiskGate {
  const root = dockerRootDir(opts.docker, opts.now);
  if (!root.path) {
    return {
      skipped: true, ok: true, freeGb: null, target: null,
      detail: `disk gate skipped: docker info failed: ${root.error ?? 'unknown error'}`,
    };
  }
  const free = diskFreeGb(root.path, opts.statfs);
  if (free === null) {
    return {
      skipped: true, ok: true, freeGb: null, target: root.path,
      detail: `disk gate skipped: cannot measure ${root.path}`,
    };
  }
  return {
    skipped: false,
    ok: free >= floorGb,
    freeGb: free,
    target: root.path,
    detail: `disk gate: ${root.path} free=${roundGb(free)}GB floor=${floorGb}GB`,
  };
}

// ---------------------------------------------------------------------------
// running the five commands

export interface CommandOptions {
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
}

export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type CommandRunner = (command: string, options: CommandOptions) => CommandResult;

export const COMMAND_OUTPUT_MAX = 100_000;

function clip(text: string): string {
  return text.length > COMMAND_OUTPUT_MAX ? `${text.slice(0, COMMAND_OUTPUT_MAX)}\n…(truncated)` : text;
}

/**
 * One shell per command, in the worker's worktree, with the ceiling the project declared.
 * `sh -c` keeps the project free to use pipes and env expansion without intec parsing anything.
 */
export function spawnCommandRunner(command: string, options: CommandOptions): CommandResult {
  const result = spawnSync('/bin/sh', ['-c', command], {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    encoding: 'utf-8',
    timeout: options.timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
  });
  const spawnError = result.error as NodeJS.ErrnoException | undefined;
  const timedOut = spawnError?.code === 'ETIMEDOUT' || spawnError?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
  const stderr = clip(result.stderr ?? '');
  const failure = result.error ? `${stderr ? `${stderr}\n` : ''}${errorText(result.error)}` : stderr;
  return {
    code: typeof result.status === 'number' ? result.status : null,
    stdout: clip(result.stdout ?? ''),
    stderr: failure,
    timedOut,
  };
}

export interface VerifyPlanOptions {
  cwd: string;
  env: Record<string, string>;
  runner?: CommandRunner;
  log?: (line: string) => void;
}

export type VerifyOutcomeState = 'passed' | 'failed' | 'blocked';

export interface VerifyPlanResult {
  state: VerifyOutcomeState;
  /** Why it did not pass; null when it passed. */
  reason: string | null;
  /** The whole run, one step per line plus raw output, ready to be written to run.log. */
  log: string;
}

interface StepResult {
  ok: boolean;
  summary: string;
}

function stepSummary(name: string, result: CommandResult, timeoutSeconds: number): string {
  if (result.timedOut) return `${name} quá timeout ${timeoutSeconds}s`;
  if (result.code === 0) return `${name} exit 0`;
  return `${name} exit ${result.code ?? 'null'}`;
}

/**
 * up/health/seed/test/down in the order the contract names.
 *
 * L1: state comes from exit codes only; the verdict.md requirement belongs to the agent-tester layer.
 * A warm stack whose health check already answers skips `up`; `warm: false` always tears down.
 */
export function runVerifyPlan(config: VerifyConfig, options: VerifyPlanOptions): VerifyPlanResult {
  const runner = options.runner ?? spawnCommandRunner;
  const lines: string[] = [];
  const emit = (line: string): void => {
    lines.push(line);
    options.log?.(line);
  };
  const runStep = (name: string, command: string, timeoutSeconds: number): StepResult => {
    const started = Date.now();
    const result = runner(command, {
      cwd: options.cwd, env: options.env, timeoutMs: Math.max(1, timeoutSeconds) * 1000,
    });
    const elapsed = Date.now() - started;
    emit(`[verify] ${name}: ${result.timedOut ? 'timeout' : `exit ${result.code ?? 'null'}`} in ${elapsed}ms`);
    if (result.stdout.trim()) emit(result.stdout.trimEnd().split('\n').map((l) => `    ${l}`).join('\n'));
    if (result.stderr.trim()) emit(result.stderr.trimEnd().split('\n').map((l) => `    ! ${l}`).join('\n'));
    return { ok: !result.timedOut && result.code === 0, summary: stepSummary(name, result, timeoutSeconds) };
  };

  const finish = (state: VerifyOutcomeState, reason: string | null): VerifyPlanResult => (
    { state, reason, log: `${lines.join('\n')}\n` }
  );

  if (config.kind === 'none') {
    const test = runStep('test', config.test, config.timeout.test);
    return finish(test.ok ? 'passed' : 'failed', test.ok ? null : test.summary);
  }

  let warm = false;
  if (config.warm && config.health) {
    const probe = runStep('health', config.health, config.timeout.up);
    warm = probe.ok;
    emit(warm ? '[verify] stack warm: skip up' : '[verify] stack cold: run up');
  }

  if (!warm) {
    if (config.up) {
      const up = runStep('up', config.up, config.timeout.up);
      if (!up.ok) {
        if (!config.warm && config.down) runStep('down', config.down, config.timeout.up);
        return finish('blocked', up.summary);
      }
    }
    if (config.health) {
      const health = runStep('health', config.health, config.timeout.up);
      if (!health.ok) {
        if (!config.warm && config.down) runStep('down', config.down, config.timeout.up);
        return finish('blocked', health.summary);
      }
    }
  }

  if (config.seed) {
    const seed = runStep('seed', config.seed, config.timeout.seed);
    if (!seed.ok) {
      if (!config.warm && config.down) runStep('down', config.down, config.timeout.up);
      return finish('blocked', seed.summary);
    }
  }

  const test = runStep('test', config.test, config.timeout.test);
  if (!config.warm && config.down) runStep('down', config.down, config.timeout.up);
  return finish(test.ok ? 'passed' : 'failed', test.ok ? null : test.summary);
}

/** Writes the run log next to the evidence and returns its path. */
export function writeVerifyLog(outDir: string, log: string): string {
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, 'run.log');
  fs.writeFileSync(file, log);
  return file;
}

// ---------------------------------------------------------------------------
// QA stacks: containers labelled intec.qa=1 and nothing else

/** The only label that makes a container a QA stack intec may ever touch. */
export const QA_LABEL = 'intec.qa';
export const QA_TODO_LABEL = 'intec.todo';
/** Optional ISO timestamp the stack creator refreshes; falls back to the container's CreatedAt. */
export const QA_TOUCHED_LABEL = 'intec.qa.touched';
export const COMPOSE_PROJECT_LABEL = 'com.docker.compose.project';

export const PREVIEW_LABEL = 'intec.preview';
export const PREVIEW_TODO_LABEL = 'intec.todo';
export const PREVIEW_ROUND_LABEL = 'intec.round';
export const PREVIEW_DIGEST_LABEL = 'intec.image_digest';

export interface StackContainer {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  createdAt: string;
  labels: Record<string, string>;
}

function parseLabels(text: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof text !== 'string' || !text.trim()) return out;
  for (const pair of text.split(',')) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    out[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  }
  return out;
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** `docker ps --format '{{json .}}'` emits one JSON document per line. */
export function parseStackContainers(out: string): StackContainer[] {
  const rows: StackContainer[] = [];
  for (const line of out.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    const id = textOf(parsed.ID) || textOf(parsed.Id);
    const name = textOf(parsed.Names) || textOf(parsed.Name);
    if (!id && !name) continue;
    rows.push({
      id,
      name,
      image: textOf(parsed.Image),
      state: textOf(parsed.State),
      status: textOf(parsed.Status),
      createdAt: textOf(parsed.CreatedAt),
      labels: parseLabels(parsed.Labels),
    });
  }
  return rows;
}

export interface StackList {
  containers: StackContainer[];
  error: string | null;
}

/** Every container on the machine, running or not; docker is only ever asked once per call. */
export function listStackContainers(run: DockerRun = execDocker): StackList {
  const result = run(['ps', '-a', '--format', '{{json .}}']);
  if (!result.ok) return { containers: [], error: result.error || 'docker ps failed' };
  return { containers: parseStackContainers(result.out), error: null };
}

export function isQaContainer(container: StackContainer): boolean {
  return container.labels[QA_LABEL] === '1';
}

export function qaContainers(containers: StackContainer[]): StackContainer[] {
  return containers.filter(isQaContainer);
}

export function isPreviewContainer(container: StackContainer): boolean {
  return container.labels[PREVIEW_LABEL] === '1';
}

export function previewContainers(containers: StackContainer[]): StackContainer[] {
  return containers.filter(isPreviewContainer);
}

export function previewTodoId(container: StackContainer): number | null {
  const raw = container.labels[PREVIEW_TODO_LABEL];
  if (!raw) return null;
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

export function previewRoundOf(container: StackContainer): number | null {
  const raw = container.labels[PREVIEW_ROUND_LABEL];
  if (!raw) return null;
  const round = Number(raw);
  return Number.isInteger(round) && round > 0 ? round : null;
}

export function previewDigestOf(container: StackContainer): string | null {
  const raw = container.labels[PREVIEW_DIGEST_LABEL];
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

/** Names a QA stack is built with: `qa-dt15-1`, `qa-cb1-db`, `fms-demo-pg`, `engstack-api`. */
export const SUSPECT_NAME_RE = /^(qa|engstack|fms-demo|fms-test)[-_]/i;

/**
 * Read-only list for a person: containers whose name looks like a QA stack but that carry no
 * `intec.qa=1` label (and are not preview containers). Nothing on this list is ever reaped.
 */
export function suspectedOrphanStacks(containers: StackContainer[]): StackContainer[] {
  return containers
    .filter((c) => !isQaContainer(c) && !isPreviewContainer(c) && SUSPECT_NAME_RE.test(c.name))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Containers with neither `intec.qa=1` nor `intec.preview=1` (read-only audit list). */
export function unlabeledStackContainers(containers: StackContainer[]): StackContainer[] {
  return containers
    .filter((c) => !isQaContainer(c) && !isPreviewContainer(c))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function containerTodoId(container: StackContainer): number | null {
  const raw = container.labels[QA_TODO_LABEL];
  if (!raw) return null;
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** `2026-12-04 09:00:00 +0700 +07` and plain ISO both parse; anything else is "unknown". */
export function parseDockerTime(text: string): number | null {
  const direct = Date.parse(text);
  if (Number.isFinite(direct)) return direct;
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})\s*([+-]\d{2})(\d{2})/.exec(text);
  if (!match) return null;
  const parsed = Date.parse(`${match[1]}T${match[2]}${match[3]}:${match[4]}`);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Where an age came from, so a dry run can say whether it is a real idle time or a guess. */
export interface StackAge {
  at: number | null;
  source: 'label' | 'created' | 'unknown';
}

/**
 * Last time anything touched the stack. `intec.qa.touched` is authoritative; without it the
 * container's creation time is an *upper* bound on age, which the reap line says out loud.
 */
export function containerAge(container: StackContainer): StackAge {
  const labelled = container.labels[QA_TOUCHED_LABEL];
  const fromLabel = labelled ? Date.parse(labelled) : Number.NaN;
  if (Number.isFinite(fromLabel)) return { at: fromLabel, source: 'label' };
  const created = parseDockerTime(container.createdAt);
  return created === null ? { at: null, source: 'unknown' } : { at: created, source: 'created' };
}

/** Last time anything touched the stack; unknown means "cannot age it", which never reaps. */
export function containerTouchedAt(container: StackContainer): number | null {
  return containerAge(container).at;
}

export interface ReapCandidate {
  container: StackContainer;
  /** Every reason it landed on the list, so a dry run explains itself. */
  reasons: string[];
  idleMinutes: number | null;
  /** How the idle time was obtained; `created` means the stack may be fresher than it looks. */
  ageSource: StackAge['source'];
}

export interface ReapPlanOptions {
  containers: StackContainer[];
  capacity: Capacity;
  /** Current state of the todo a stack is attached to; null when the todo is gone. */
  todoState: (id: number) => string | null;
  now: number;
  freeDiskGb: number | null;
}

export const ENDED_TODO_STATES: readonly string[] = ['done', 'approved', 'cancelled', 'failed', 'blocked'];

/** A todo in one of these states may still be using its stack, so age alone must not reap it. */
export const LIVE_TODO_STATES: readonly string[] = ['ready', 'dispatching', 'running', 'work-done', 'verify-queued'];

/**
 * The five contract conditions. Unlabeled containers are filtered out first and a label is
 * re-checked before anything is returned, because the cost of a wrong delete is unbounded.
 */
export function planReap(options: ReapPlanOptions): ReapCandidate[] {
  const qa = qaContainers(options.containers);
  const ttlMinutes = options.capacity.stack_idle_ttl_seconds / 60;
  const picks = new Map<string, ReapCandidate>();
  const add = (container: StackContainer, reason: string, idleMinutes: number | null): void => {
    const existing = picks.get(container.id || container.name);
    if (existing) {
      if (!existing.reasons.includes(reason)) existing.reasons.push(reason);
      return;
    }
    picks.set(container.id || container.name, {
      container, reasons: [reason], idleMinutes, ageSource: containerAge(container).source,
    });
  };

  // Age comes from `intec.qa.touched` when present and from the container's creation time
  // otherwise, which is only an upper bound on idle time. A stack whose todo is still live is
  // therefore excluded from the age rules: reaping a stack mid-verify would fail that verify.
  const liveTodo = (container: StackContainer): number | null => {
    const todoId = containerTodoId(container);
    if (todoId === null) return null;
    const state = options.todoState(todoId);
    return state !== null && LIVE_TODO_STATES.includes(state) ? todoId : null;
  };

  for (const container of qa) {
    const age = containerAge(container);
    const idleMinutes = age.at === null ? null : Math.max(0, Math.round((options.now - age.at) / 60_000));
    const todoId = containerTodoId(container);
    const state = todoId === null ? null : options.todoState(todoId);
    if (todoId !== null && state !== null && ENDED_TODO_STATES.includes(state)) {
      add(container, `todo #${todoId} đã ${state}`, idleMinutes);
    }
    const busyTodo = liveTodo(container);
    if (busyTodo === null && idleMinutes !== null && idleMinutes >= ttlMinutes) {
      const caveat = age.source === 'created' ? ' (từ CreatedAt, chưa có nhãn intec.qa.touched)' : '';
      add(container, `rảnh ${idleMinutes}m${caveat}`, idleMinutes);
    }
    if (busyTodo === null && options.freeDiskGb !== null
      && options.freeDiskGb < options.capacity.disk_floor_gb) {
      add(container, `đĩa docker còn ${roundGb(options.freeDiskGb)}GB < ${options.capacity.disk_floor_gb}GB`, idleMinutes);
    }
  }

  // Over the warm ceiling: keep the freshest `max_warm_stacks` and reap the rest, oldest first.
  const survivors = qa.filter((c) => !picks.has(c.id || c.name));
  if (survivors.length > options.capacity.max_warm_stacks) {
    // Live stacks still occupy a warm slot, but only idle ones may be reaped to make room.
    const ordered = survivors
      .filter((c) => liveTodo(c) === null)
      .sort((a, b) => (containerTouchedAt(a) ?? 0) - (containerTouchedAt(b) ?? 0));
    const excess = survivors.length - options.capacity.max_warm_stacks;
    for (const container of ordered.slice(0, excess)) {
      const touched = containerTouchedAt(container);
      add(container, `quá max_warm_stacks=${options.capacity.max_warm_stacks}`, touched === null
        ? null
        : Math.max(0, Math.round((options.now - touched) / 60_000)));
    }
  }

  return [...picks.values()];
}

/** One line per candidate, the shape a dry run prints: `sẽ dọn: <name> (todo #x, rảnh 12m)`. */
export function reapLine(candidate: ReapCandidate): string {
  const id = containerTodoId(candidate.container);
  const parts = [id === null ? 'không todo' : `todo #${id}`];
  if (candidate.idleMinutes !== null) parts.push(`rảnh ${candidate.idleMinutes}m`);
  return `sẽ dọn: ${candidate.container.name} (${parts.join(', ')}) — ${candidate.reasons.join('; ')}`;
}

export interface ReapResult {
  reaped: string[];
  failed: { name: string; error: string }[];
}

/**
 * `--apply` only. Re-checks the label one last time and removes the container itself; no compose
 * project is ever brought down from here, so a missing label can never widen the blast radius.
 */
export function applyReap(candidates: ReapCandidate[], run: DockerRun = execDocker): ReapResult {
  const result: ReapResult = { reaped: [], failed: [] };
  for (const candidate of candidates) {
    const container = candidate.container;
    if (!isQaContainer(container)) {
      result.failed.push({ name: container.name, error: `thiếu nhãn ${QA_LABEL}=1, không dọn` });
      continue;
    }
    const removed = run(['rm', '-f', container.id || container.name]);
    if (!removed.ok) {
      result.failed.push({ name: container.name, error: removed.error || 'docker rm failed' });
      continue;
    }
    result.reaped.push(container.name);
  }
  return result;
}
