import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runCommand, resolveExecutable } from './process.js';
import type {
  DependencyCheck,
  PreflightOptions,
  PreflightReport,
  RuntimeKind,
} from './types.js';

/**
 * Sourced dependency preflight for Orca-supervised plan execution.
 *
 * Every check is either a mandatory base probe (Node, selected runtime, Orca,
 * AgentKit resources, adapter registration distinction) or an explicit tool
 * requirement declared in an execution-requirements.json inventory adjacent to
 * plan.md. Missing or incomplete inventory means the required set is unknown,
 * which blocks: readiness is never fabricated from discovery.
 *
 * Nothing here installs, authenticates, configures, or executes arbitrary
 * commands from the plan. The only spawned processes are bounded, read-only
 * probes of known executables (--version/--help allowlist, orca status /
 * orchestration help, docker info) plus HTTP GET for declared services.
 */

export const REQUIREMENTS_FILENAME = 'execution-requirements.json';

/** Tools the runtime adapter must have registered for this harness. */
export const EXPECTED_ADAPTER_TOOLS = [
  'orca_mailbox_bind',
  'orca_mailbox_ask',
  'orca_mailbox_resume',
  'orca_mailbox_receive',
  'orca_mailbox_reply',
  'orca_mailbox_processed',
  'orca_mailbox_ack',
  'orca_mailbox_recover',
  'orca_mailbox_status',
  'orca_plan_preflight',
] as const;

/** Extension directory name the adapter is staged under by the installer. */
export const ADAPTER_EXTENSION_NAME = 'intec-orca-mailbox';

const PROBE_TIMEOUT_MS = 10_000;
const HTTP_TIMEOUT_MS = 5_000;
const MIN_NODE_MAJOR = 20;
const MIN_PYTHON = [3, 10] as const;

/** Bounded, non-mutating argv allowlist for declared executable probes. */
const EXECUTABLE_PROBES: Readonly<Record<string, true>> = { '--version': true, '--help': true };
const DEPENDENCY_PACKAGE_NAME = /^(?:@[a-z0-9_-][a-z0-9_.-]*\/)?[a-z0-9_-][a-z0-9_.-]*$/i;

// OMP's compiled-Bun host misresolves some bare packages. Resolve Node/npm
// dependencies in the required Node runtime, without importing package code.
const NODE_DEPENDENCY_PROBE = `
import { createRequire } from 'node:module';
import { accessSync, constants, statSync } from 'node:fs';
const require = createRequire(process.argv[1]);
const dependencies = JSON.parse(process.argv[2]);
const rows = dependencies.map((dep) => {
  let entry;
  try {
    entry = require.resolve(dep);
  } catch {
    return { dep, status: 'resolve_failed' };
  }
  try {
    accessSync(entry, constants.R_OK);
    if (!statSync(entry).isFile()) return { dep, status: 'entry_unreadable' };
    return { dep, status: 'ready' };
  } catch {
    return { dep, status: 'entry_unreadable' };
  }
});
process.stdout.write(JSON.stringify(rows));
`;

/** Native orchestration commands the mailbox core relies on. */
const REQUIRED_ORCA_COMMANDS = [
  'ask',
  'check',
  'reply',
  'send',
  'inbox',
  'request-show',
  'run-show',
  'run-current',
  'dispatch-show',
] as const;

/** Runtime names accepted on --runtime and in requirement `runtime` filters. */
export const RUNTIME_NAMES: string[] = ['pi', 'omp', 'codex', 'claude'];

/* ------------------- requirement inventory schema ------------------ */
/* {                                                                   */
/*   "schemaVersion": 1,                                               */
/*   "inventoryComplete": true,                                        */
/*   "tools": [ ToolRequirement, ... ]                                 */
/* }                                                                   */
/*                                                                     */
/* ToolRequirement common fields:                                      */
/*   id:      nonempty string, unique                                  */
/*   kind:    'executable' | 'file' | 'package-script' | 'service'     */
/*   required: boolean                                                 */
/*   source:  nonempty string naming where the requirement came from   */
/*   runtime: optional runtime name (RUNTIME_NAMES); when set the      */
/*            check is evaluated only for that runtime                 */
/*                                                                     */
/* kind 'executable':                                                  */
/*   executable: command name resolved on PATH, or a path              */
/*   probe:      optional '--version' | '--help' (default '--version') */
/*   minVersion: optional 'X[.Y[.Z]]' compared against probe output    */
/*                                                                     */
/* kind 'file':                                                        */
/*   path:   file path, relative to the requirements file directory    */
/*   mustBe: optional 'file' | 'directory' | 'any' (default 'any')     */
/*                                                                     */
/* kind 'package-script':                                              */
/*   packageJson: path to package.json, relative to requirements dir   */
/*   script:      script name that must be declared                    */
/*   requiresDeps: optional string[]; each must appear in dependencies */
/*                 or devDependencies of that package.json             */
/*                                                                     */
/* kind 'service':                                                     */
/*   service: 'http' | 'docker'                                        */
/*   http:   url (http/https, GET only); expectStatus optional number  */
/*           100-599 — default expectation is any 2xx response         */
/*   docker: daemon probe via `docker info` (read-only)                */
/* ------------------------------------------------------------------ */

type RequirementKind = 'executable' | 'file' | 'package-script' | 'service';

interface ToolRequirement {
  id: string;
  kind: RequirementKind;
  required: boolean;
  source: string;
  runtime?: RuntimeKind;
  executable?: string;
  probe?: string;
  minVersion?: [number, number, number];
  path?: string;
  mustBe?: 'file' | 'directory' | 'any';
  packageJson?: string;
  script?: string;
  requiresDeps?: string[];
  service?: 'http' | 'docker';
  url?: string;
  expectStatus?: number;
}

interface RequirementsSpec {
  tools: ToolRequirement[];
}

type LoadResult =
  | { ok: true; spec: RequirementsSpec; file: string }
  | { ok: false; file: string; error: string };

/** Boundary guard for parsed JSON; consumed once by validateTool. */
function isPlainObject(v: unknown): v is { [k: string]: unknown } {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

function validateTool(raw: unknown, index: number): ToolRequirement | string {
  const at = `tools[${index}]`;
  if (!isPlainObject(raw)) return `${at} must be an object`;
  if (!isNonEmptyString(raw.id)) return `${at}.id must be a nonempty string`;
  if (raw.kind !== 'executable' && raw.kind !== 'file' && raw.kind !== 'package-script' && raw.kind !== 'service') {
    return `${at}.kind must be executable|file|package-script|service`;
  }
  if (typeof raw.required !== 'boolean') return `${at} (${raw.id}).required must be boolean`;
  if (!isNonEmptyString(raw.source)) return `${at} (${raw.id}).source must be a nonempty string`;
  if (raw.runtime !== undefined && !RUNTIME_NAMES.includes(raw.runtime as string)) {
    return `${at} (${raw.id}).runtime must be one of: ${RUNTIME_NAMES.join(', ')}`;
  }
  const tool: ToolRequirement = {
    id: raw.id,
    kind: raw.kind,
    required: raw.required,
    source: raw.source,
    runtime: raw.runtime as RuntimeKind | undefined,
  };
  switch (tool.kind) {
    case 'executable': {
      if (!isNonEmptyString(raw.executable)) return `${at} (${tool.id}).executable must be a nonempty string`;
      if (raw.probe !== undefined && (typeof raw.probe !== 'string' || EXECUTABLE_PROBES[raw.probe] !== true)) {
        return `${at} (${tool.id}).probe must be one of: ${Object.keys(EXECUTABLE_PROBES).join(', ')}`;
      }
      if (raw.minVersion !== undefined) {
        if (!isNonEmptyString(raw.minVersion)) return `${at} (${tool.id}).minVersion must be a version string`;
        tool.minVersion = parseMinimumVersion(raw.minVersion);
        if (!tool.minVersion) return `${at} (${tool.id}).minVersion must be X, X.Y, or X.Y.Z`;
      }
      tool.executable = raw.executable;
      tool.probe = raw.probe as string | undefined;
      break;
    }
    case 'file': {
      if (!isNonEmptyString(raw.path)) return `${at} (${tool.id}).path must be a nonempty string`;
      if (raw.mustBe !== undefined && raw.mustBe !== 'file' && raw.mustBe !== 'directory' && raw.mustBe !== 'any') {
        return `${at} (${tool.id}).mustBe must be file|directory|any`;
      }
      tool.path = raw.path;
      tool.mustBe = raw.mustBe as ToolRequirement['mustBe'];
      break;
    }
    case 'package-script': {
      if (!isNonEmptyString(raw.packageJson)) return `${at} (${tool.id}).packageJson must be a nonempty string`;
      if (!isNonEmptyString(raw.script)) return `${at} (${tool.id}).script must be a nonempty string`;
      if (raw.requiresDeps !== undefined && (!Array.isArray(raw.requiresDeps) || raw.requiresDeps.some((d) => !isNonEmptyString(d)))) {
        return `${at} (${tool.id}).requiresDeps must be a string[]`;
      }
      tool.packageJson = raw.packageJson;
      tool.script = raw.script;
      tool.requiresDeps = raw.requiresDeps as string[] | undefined;
      break;
    }
    case 'service': {
      if (raw.service !== 'http' && raw.service !== 'docker') {
        return `${at} (${tool.id}).service must be 'http' or 'docker'`;
      }
      tool.service = raw.service;
      if (raw.service === 'http') {
        if (!isNonEmptyString(raw.url)) return `${at} (${tool.id}).url must be a nonempty string`;
        if (!/^https?:\/\//.test(raw.url)) return `${at} (${tool.id}).url must be http(s)`;
        if (raw.expectStatus !== undefined && (!Number.isInteger(raw.expectStatus) || (raw.expectStatus as number) < 100 || (raw.expectStatus as number) > 599)) {
          return `${at} (${tool.id}).expectStatus must be an integer 100-599`;
        }
        tool.url = raw.url;
        tool.expectStatus = raw.expectStatus as number | undefined;
      }
      break;
    }
  }
  return tool;
}

function loadRequirements(file: string): LoadResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return { ok: false, file, error: `cannot read/parse ${file}: ${err instanceof Error ? err.name : 'unknown_error'}` };
  }
  if (!isPlainObject(parsed)) return { ok: false, file, error: 'requirements root must be an object' };
  if (parsed.schemaVersion !== 1) return { ok: false, file, error: 'schemaVersion must be 1' };
  if (parsed.inventoryComplete !== true) {
    return { ok: false, file, error: 'inventoryComplete is not true; required dependency set is unknown' };
  }
  if (!Array.isArray(parsed.tools)) return { ok: false, file, error: 'tools must be an array' };
  const tools: ToolRequirement[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < parsed.tools.length; i++) {
    const tool = validateTool(parsed.tools[i], i);
    if (typeof tool === 'string') return { ok: false, file, error: tool };
    if (seen.has(tool.id)) return { ok: false, file, error: `duplicate tool id '${tool.id}'` };
    seen.add(tool.id);
    tools.push(tool);
  }
  return { ok: true, spec: { tools }, file };
}

/* ------------------------------------------------------------------ */

function makeCheck(
  id: string,
  required: boolean,
  source: string,
  status: DependencyCheck['status'],
  level: DependencyCheck['level'],
  evidence: string,
  remedy?: string,
): DependencyCheck {
  const c: DependencyCheck = { id, required, source, status, level, evidence };
  if (remedy) c.remedy = remedy;
  return c;
}
function parseMinimumVersion(text: string): [number, number, number] | undefined {
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(text);
  if (!match) return undefined;
  const version: [number, number, number] = [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
  return version.every(Number.isSafeInteger) ? version : undefined;
}


function parseVersion(text: string): [number, number, number] | undefined {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
  if (!m) return undefined;
  return [Number(m[1]), Number(m[2]), Number(m[3] ?? '0')];
}

function compareVersions(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/* ---------------------------- probes ------------------------------ */

async function probeExecutable(
  id: string,
  required: boolean,
  source: string,
  executable: string,
  probe: string,
  minVersion: [number, number, number] | undefined,
  baseDir: string,
  cwd: string,
): Promise<DependencyCheck> {
  const resolved = resolveExecutable(executable, baseDir);
  if (!resolved) {
    return makeCheck(id, required, source, 'missing', 'installed',
      `${executable} not found on PATH or at declared path`,
      `install ${executable} or add it to PATH`);
  }
  const result = await runCommand(resolved, [probe], { cwd, timeoutMs: PROBE_TIMEOUT_MS });
  if (result.timedOut) {
    return makeCheck(id, required, source, 'unknown', 'installed',
      `${executable} resolved but '${probe}' timed out after ${PROBE_TIMEOUT_MS}ms; capability unproven`);
  }
  if (result.exitCode !== 0) {
    return makeCheck(id, required, source, 'unknown', 'installed',
      `${executable} resolved but '${probe}' exited ${result.exitCode}; capability unproven`);
  }
  if (minVersion) {
    const got = parseVersion(`${result.stdout}\n${result.stderr}`);
    if (!got || compareVersions(got, minVersion) < 0) {
      return makeCheck(id, required, source, 'missing', 'capability-verified',
        `${executable} reports ${got ? got.join('.') : 'unparseable version'}; requires >= ${minVersion.join('.')}`,
        `upgrade ${executable} to >= ${minVersion.join('.')}`);
    }
  }
  const firstLine = result.stdout.split('\n').find((l) => l.trim().length > 0)?.trim() ?? `${probe} ok`;
  return makeCheck(id, required, source, 'ready', 'capability-verified',
    `${executable}: ${firstLine.slice(0, 160)}`);
}

function probeFile(
  id: string,
  required: boolean,
  source: string,
  declaredPath: string,
  mustBe: 'file' | 'directory' | 'any',
  baseDir: string,
): DependencyCheck {
  const p = path.isAbsolute(declaredPath) ? declaredPath : path.resolve(baseDir, declaredPath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(p);
  } catch {
    return makeCheck(id, required, source, 'missing', 'context-verified',
      `${p} does not exist`,
      `create or restore ${p}`);
  }
  if (mustBe === 'file' && !stat.isFile()) {
    return makeCheck(id, required, source, 'missing', 'context-verified', `${p} exists but is not a file`);
  }
  if (mustBe === 'directory' && !stat.isDirectory()) {
    return makeCheck(id, required, source, 'missing', 'context-verified', `${p} exists but is not a directory`);
  }
  return makeCheck(id, required, source, 'ready', 'context-verified', `${p} present`);
}

async function probePackageScript(
  id: string,
  required: boolean,
  source: string,
  packageJsonPath: string,
  script: string,
  requiresDeps: string[] | undefined,
  baseDir: string,
): Promise<DependencyCheck> {
  const p = path.isAbsolute(packageJsonPath) ? packageJsonPath : path.resolve(baseDir, packageJsonPath);
  let pkg: unknown;
  try {
    pkg = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (err) {
    return makeCheck(id, required, source, 'missing', 'context-verified',
      `cannot read ${p}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isPlainObject(pkg) || !isPlainObject(pkg.scripts) || typeof pkg.scripts[script] !== 'string') {
    return makeCheck(id, required, source, 'missing', 'context-verified',
      `script '${script}' not declared in ${p}`,
      `declare a '${script}' script in ${p}`);
  }
  if (requiresDeps?.length) {
    if (requiresDeps.some((dep) => !DEPENDENCY_PACKAGE_NAME.test(dep))) {
      return makeCheck(id, required, source, 'missing', 'context-verified',
        `${p}: requiresDeps must name dependency packages, not paths or module protocols`);
    }
    const declaredDeps = isPlainObject(pkg.dependencies) ? pkg.dependencies : undefined;
    const declaredDevDeps = isPlainObject(pkg.devDependencies) ? pkg.devDependencies : undefined;
    const undeclared = requiresDeps.filter((dep) => typeof declaredDeps?.[dep] !== 'string' && typeof declaredDevDeps?.[dep] !== 'string');
    if (undeclared.length) {
      return makeCheck(id, required, source, 'missing', 'context-verified',
        `${p} has undeclared required deps: ${undeclared.join(', ')}`, `declare the required deps in ${p}`);
    }
    const packageDir = path.dirname(p);
    const node = resolveExecutable('node', packageDir);
    if (!node) {
      return makeCheck(id, required, source, 'unknown', 'context-verified', 'Node dependency resolution is unavailable');
    }
    const probe = await runCommand(node, ['--input-type=module', '-e', NODE_DEPENDENCY_PROBE, p, JSON.stringify(requiresDeps)],
      { cwd: packageDir, timeoutMs: PROBE_TIMEOUT_MS });
    if (probe.exitCode !== 0 || probe.timedOut || probe.aborted) {
      return makeCheck(id, required, source, 'unknown', 'context-verified', 'Node dependency resolution did not complete');
    }
    let rows: unknown;
    try {
      rows = JSON.parse(probe.stdout);
    } catch {
      return makeCheck(id, required, source, 'unknown', 'context-verified', 'Node dependency resolution returned no usable receipt');
    }
    if (!Array.isArray(rows) || rows.length !== requiresDeps.length) {
      return makeCheck(id, required, source, 'unknown', 'context-verified', 'Node dependency resolution returned an incomplete receipt');
    }
    const unusable: string[] = [];
    for (let i = 0; i < rows.length; i++) {
      const row: unknown = rows[i];
      if (!isPlainObject(row) || row.dep !== requiresDeps[i]
        || (row.status !== 'ready' && row.status !== 'resolve_failed' && row.status !== 'entry_unreadable')) {
        return makeCheck(id, required, source, 'unknown', 'context-verified', 'Node dependency resolution returned an invalid receipt');
      }
      if (row.status !== 'ready') unusable.push(`${row.dep}: ${row.status}`);
    }
    if (unusable.length) {
      return makeCheck(id, required, source, 'missing', 'context-verified',
        `${p} has declared but unusable required deps: ${unusable.join(', ')}`, `restore the installed dependency entries for ${p}`);
    }
  }
  return makeCheck(id, required, source, 'ready', 'context-verified',
    `${p} declares script '${script}'${requiresDeps?.length ? ' and required deps resolve' : ''}`);
}

/** URL with credentials and query stripped — safe to embed in a report. */
function redactUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.username = '';
    u.password = '';
    u.search = '';
    u.hash = '';
    return u.toString().replace(/\/$/, '');
  } catch {
    return '<unparseable url>';
  }
}

async function probeHttpService(
  id: string,
  required: boolean,
  source: string,
  url: string,
  expectStatus: number | undefined,
): Promise<DependencyCheck> {
  const shown = redactUrl(url);
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (err) {
    const e = err instanceof Error ? err : undefined;
    const timedOut = e?.name === 'TimeoutError' || e?.name === 'AbortError';
    const cause = e?.cause;
    const code = typeof cause === 'object' && cause !== null && 'code' in cause
      && typeof cause.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(cause.code)
      ? cause.code : undefined;
    const reason = timedOut ? 'timed out' : `failed (${code ?? (e instanceof TypeError ? 'TypeError' : 'request error')})`;
    return makeCheck(id, required, source, timedOut ? 'unknown' : 'missing', 'capability-verified',
      `GET ${shown} ${reason}`,
      timedOut ? undefined : `start the service behind ${shown}`);
  }
  // Without an explicit expectation only a real 2xx proves the service level;
  // 401/500 responses are evidence the endpoint is not serviceable.
  const expected = expectStatus ?? '2xx';
  const ok = expectStatus !== undefined ? res.status === expectStatus : res.status >= 200 && res.status < 300;
  if (!ok) {
    return makeCheck(id, required, source, 'missing', 'capability-verified',
      `GET ${shown} returned ${res.status}, expected ${expected}`);
  }
  return makeCheck(id, required, source, 'ready', 'capability-verified',
    `GET ${shown} -> HTTP ${res.status}`);
}

async function probeDockerService(
  id: string,
  required: boolean,
  source: string,
  cwd: string,
): Promise<DependencyCheck> {
  const docker = resolveExecutable('docker', cwd);
  if (!docker) {
    return makeCheck(id, required, source, 'missing', 'installed',
      'docker not found on PATH', 'install Docker or add it to PATH');
  }
  const result = await runCommand(docker, ['info', '--format', '{{.ServerVersion}}'], {
    cwd,
    timeoutMs: PROBE_TIMEOUT_MS,
  });
  if (result.timedOut) {
    return makeCheck(id, required, source, 'unknown', 'installed',
      `docker info timed out after ${PROBE_TIMEOUT_MS}ms; daemon state unproven`);
  }
  const version = result.stdout.trim();
  if (result.exitCode !== 0 || version.length === 0) {
    const detail = result.stderr.trim().split('\n')[0] ?? `exit ${result.exitCode}`;
    return makeCheck(id, required, source, 'missing', 'installed',
      `docker daemon unreachable: ${detail.slice(0, 160)}`,
      'start the Docker daemon');
  }
  return makeCheck(id, required, source, 'ready', 'capability-verified',
    `docker daemon reachable, server ${version}`);
}

/* ---------------------------- driver ------------------------------ */

export async function preflight(options: PreflightOptions): Promise<PreflightReport> {
  const checks: DependencyCheck[] = [];
  const cwd = options.cwd ?? process.cwd();
  const home = options.home ?? os.homedir();
  const planPath = path.resolve(cwd, options.plan);
  const planDir = path.dirname(planPath);
  const requirementsPath = options.requirements
    ? path.resolve(cwd, options.requirements)
    : path.join(planDir, REQUIREMENTS_FILENAME);
  const requirementsDir = path.dirname(requirementsPath);

  // 1. Source artifacts exist in the workspace.
  let planText = '';
  try {
    const stat = fs.statSync(planPath);
    if (!stat.isFile()) throw new Error('not a file');
    planText = fs.readFileSync(planPath, 'utf8');
    checks.push(makeCheck('plan-artifact', true, '--plan', 'ready', 'context-verified', `${planPath} present`));
  } catch (err) {
    checks.push(makeCheck('plan-artifact', true, '--plan', 'missing', 'context-verified',
      `plan artifact ${planPath} unreadable: ${err instanceof Error ? err.message : String(err)}`,
      'pass --plan pointing at an existing plan.md'));
  }

  // 2. Explicit sourced inventory. Absent/incomplete => required set unknown => blocked.
  const loaded = loadRequirements(requirementsPath);
  if (loaded.ok) {
    checks.push(makeCheck('requirements-inventory', true, requirementsPath, 'ready', 'context-verified',
      `complete inventory: ${loaded.spec.tools.length} tool(s) declared`));
  } else {
    checks.push(makeCheck('requirements-inventory', true, requirementsPath, 'unknown', 'context-verified',
      loaded.error,
      `author ${requirementsPath} with schemaVersion 1, inventoryComplete true, and a tools array`));
  }

  // 3. Node >= 20 (this process is the checker; evidence is the running version).
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  checks.push(
    nodeMajor >= MIN_NODE_MAJOR
      ? makeCheck('node-runtime', true, 'base', 'ready', 'capability-verified',
          `node ${process.version}`)
      : makeCheck('node-runtime', true, 'base', 'missing', 'capability-verified',
          `node ${process.version} < required ${MIN_NODE_MAJOR}.x`, 'run under Node >= 20'),
  );

  // 4. Selected runtime CLI reachable with a working version probe.
  checks.push(await probeExecutable(
    'runtime-cli', true, 'base', options.runtime, '--version', undefined, requirementsDir, cwd,
  ));

  // 5. Orca CLI reachable and runtime connected.
  const orcaName = options.orca ?? 'orca';
  const orcaExe = resolveExecutable(orcaName, cwd);
  if (!orcaExe) {
    checks.push(makeCheck('orca-cli', true, 'base', 'missing', 'installed',
      `${orcaName} not found on PATH`, 'install the Orca CLI or pass --orca <path>'));
    checks.push(makeCheck('orca-orchestration-commands', true, 'base', 'unknown', 'installed',
      'skipped: Orca CLI unavailable'));
    checks.push(makeCheck('orca-orchestration-guide', true, 'base', 'unknown', 'installed',
      'skipped: Orca CLI unavailable'));
  } else {
    const status = await runCommand(orcaExe, ['status', '--json'], { cwd, timeoutMs: PROBE_TIMEOUT_MS });
    if (status.timedOut) {
      checks.push(makeCheck('orca-cli', true, 'base', 'unknown', 'installed',
        `orca status timed out after ${PROBE_TIMEOUT_MS}ms`));
    } else if (status.exitCode !== 0) {
      const detail = status.stderr.trim().split('\n')[0] ?? `exit ${status.exitCode}`;
      checks.push(makeCheck('orca-cli', true, 'base', 'missing', 'installed',
        `orca status failed: ${detail.slice(0, 160)}`, 'start Orca (orca open) and retry'));
    } else {
      let availability: DependencyCheck['status'] = 'unknown';
      let runtimeId: string | undefined;
      try {
        const parsed: unknown = JSON.parse(status.stdout);
        if (isPlainObject(parsed) && parsed.ok === true && isPlainObject(parsed.result)
            && isPlainObject(parsed.result.runtime)) {
          const runtime = parsed.result.runtime;
          if (typeof runtime.reachable === 'boolean') availability = runtime.reachable ? 'ready' : 'missing';
          const meta = isPlainObject(parsed._meta) ? parsed._meta : undefined;
          runtimeId = typeof meta?.runtimeId === 'string' ? meta.runtimeId : undefined;
        }
      } catch {
        // An unreadable receipt proves neither readiness nor disconnection.
      }
      checks.push(makeCheck(
        'orca-cli', true, 'base', availability,
        availability === 'ready' ? 'capability-verified' : 'installed',
        availability === 'ready'
          ? `orca runtime reachable${runtimeId ? ` (runtimeId ${runtimeId})` : ''}`
          : availability === 'missing' ? 'native receipt reports runtime unreachable' : 'native runtime readiness receipt is unproven',
      ));
    }

    // 6. Native orchestration command surface the mailbox core depends on.
    const orch = await runCommand(orcaExe, ['orchestration', '--help'], { cwd, timeoutMs: PROBE_TIMEOUT_MS });
    if (orch.timedOut || orch.exitCode !== 0) {
      checks.push(makeCheck('orca-orchestration-commands', true, 'base', 'unknown', 'installed',
        `orca orchestration --help ${orch.timedOut ? 'timed out' : `exited ${orch.exitCode}`}; command surface unproven`));
    } else {
      const surface = orch.stdout + '\n' + orch.stderr;
      const missing = REQUIRED_ORCA_COMMANDS.filter(
        (cmd) => !new RegExp(`(^|\\s)${cmd}(\\s|$)`).test(surface),
      );
      checks.push(
        missing.length === 0
          ? makeCheck('orca-orchestration-commands', true, 'base', 'ready', 'capability-verified',
              `orchestration commands present: ${REQUIRED_ORCA_COMMANDS.join(', ')}`)
          : makeCheck('orca-orchestration-commands', true, 'base', 'missing', 'installed',
              `orchestration commands absent from CLI surface: ${missing.join(', ')}`,
              'update the Orca CLI to a build exposing the orchestration surface'),
      );
    }

    // 7. Native guide retrievable (the authoritative contract the core follows).
    const guide = await runCommand(orcaExe, ['skills', 'get', 'orchestration'], { cwd, timeoutMs: PROBE_TIMEOUT_MS });
    const guideText = guide.stdout + '\n' + guide.stderr;
    checks.push(
      !guide.timedOut && guide.exitCode === 0 && /orchestration/i.test(guideText)
        ? makeCheck('orca-orchestration-guide', true, 'base', 'ready', 'capability-verified',
            'orca skills get orchestration returned the guide')
        : makeCheck('orca-orchestration-guide', true, 'base', 'unknown', 'installed',
            `orca skills get orchestration ${guide.timedOut ? 'timed out' : `exited ${guide.exitCode}`}`,
            'update the Orca CLI so bundled skill guides are retrievable'),
    );
  }

  // 8. AgentKit ak-cook resource: runtime-scoped path first, then the shared
  //    ~/.agents/skills install that serves codex/claude (and any pi/omp sync).
  const skillRoots = [
    options.runtime === 'pi' || options.runtime === 'omp'
      ? path.join(home, `.${options.runtime}`, 'agent', 'skills')
      : path.join(home, `.${options.runtime}`, 'skills'),
  ];
  const sharedSkills = path.join(home, '.agents', 'skills');
  if (sharedSkills !== skillRoots[0]) skillRoots.push(sharedSkills);
  const akCook = skillRoots
    .map((root) => path.join(root, 'ak-cook', 'SKILL.md'))
    .find((p) => fs.existsSync(p));
  checks.push(
    akCook
      ? makeCheck('agentkit-ak-cook', true, 'base', 'ready', 'context-verified', `${akCook} present`)
      : makeCheck('agentkit-ak-cook', true, 'base', 'missing', 'context-verified',
          `ak-cook absent under ${skillRoots.join(' and ')}`,
          'install/sync the AgentKit skills (intec sync or ak) for this runtime'),
  );

  // 9. Adapter installed vs actually registered — pi/omp only, never stamp
  //    readiness from files alone. codex/claude run without an adapter.
  if (options.runtime === 'pi' || options.runtime === 'omp') {
    const adapterDir = path.join(home, `.${options.runtime}`, 'agent', 'extensions', ADAPTER_EXTENSION_NAME);
    let adapterInstalled = false;
    try {
      adapterInstalled = fs.statSync(adapterDir).isDirectory();
    } catch {
      adapterInstalled = false;
    }
    if (!adapterInstalled) {
      checks.push(makeCheck('adapter-orca-mailbox', true, 'base', 'missing', 'installed',
        `no ${ADAPTER_EXTENSION_NAME} extension under ${path.dirname(adapterDir)}`,
        'install the orca-mailbox adapter extension for this runtime'));
    } else if (options.registeredTools === undefined) {
      checks.push(makeCheck('adapter-orca-mailbox', true, 'base', 'unknown', 'installed',
        `${adapterDir} installed but tool registration was not observed in this harness; registration unproven`,
        'run inside the harness and pass the observed registered tool list'));
    } else {
      const registered: { [k: string]: true } = {};
      for (const tool of options.registeredTools) registered[tool] = true;
      const missing = EXPECTED_ADAPTER_TOOLS.filter((t) => registered[t] !== true);
      checks.push(
        missing.length === 0
          ? makeCheck('adapter-orca-mailbox', true, 'base', 'ready', 'capability-verified',
              `${adapterDir} installed and all ${EXPECTED_ADAPTER_TOOLS.length} tools registered in this harness`)
          : makeCheck('adapter-orca-mailbox', true, 'base', 'missing', 'capability-verified',
              `adapter registered but missing tools: ${missing.join(', ')}`,
              'enable the missing tools in the authorized harness configuration, or repair adapter loading'),
      );
    }
  }

  // 10. Conditional: ak plan capability when the workflow requires it.
  const blob = `${planText}\n${loaded.ok ? JSON.stringify(loaded.spec.tools) : ''}`;
  if (/\bak[- ]plan\b/i.test(blob)) {
    const ak = resolveExecutable('ak', cwd);
    if (!ak) {
      checks.push(makeCheck('agentkit-ak-plan', true, 'plan/inventory reference', 'missing', 'installed',
        'workflow references ak plan but ak is not on PATH', 'install the AgentKit CLI'));
    } else {
      const akPlan = await runCommand(ak, ['plan', '--help'], { cwd, timeoutMs: PROBE_TIMEOUT_MS });
      checks.push(
        !akPlan.timedOut && akPlan.exitCode === 0
          ? makeCheck('agentkit-ak-plan', true, 'plan/inventory reference', 'ready', 'capability-verified',
              'ak plan command surface reachable')
          : makeCheck('agentkit-ak-plan', true, 'plan/inventory reference', 'unknown', 'installed',
              `ak resolved but 'ak plan --help' ${akPlan.timedOut ? 'timed out' : `exited ${akPlan.exitCode}`}`),
      );
    }
  }

  // 11. Conditional: orca_workflow.py instrumentation needs Python >=3.10 + fcntl (POSIX).
  if (/orca_workflow\.py/i.test(blob)) {
    if (process.platform === 'win32') {
      checks.push(makeCheck('instrumentation-orca-workflow', true, 'plan/inventory reference', 'missing',
        'installed', 'orca_workflow.py requires POSIX fcntl; this host is Windows'));
    } else {
      const python = resolveExecutable('python3', cwd);
      if (!python) {
        checks.push(makeCheck('instrumentation-orca-workflow', true, 'plan/inventory reference', 'missing',
          'installed', 'python3 not on PATH', 'install Python >= 3.10'));
      } else {
        const ver = await runCommand(python, ['--version'], { cwd, timeoutMs: PROBE_TIMEOUT_MS });
        const verOk = !ver.timedOut && ver.exitCode === 0;
        const got = verOk ? parseVersion(`${ver.stdout}\n${ver.stderr}`) : undefined;
        if (!verOk || got === undefined || compareVersions(got, [MIN_PYTHON[0], MIN_PYTHON[1], 0]) < 0) {
          checks.push(makeCheck('instrumentation-orca-workflow', true, 'plan/inventory reference',
            verOk ? 'missing' : 'unknown', 'installed',
            `python3 --version ${ver.timedOut ? 'timed out' : `reported ${got ? got.join('.') : 'unparseable'}`}; need >= ${MIN_PYTHON.join('.')}`,
            'install Python >= 3.10'));
        } else {
          const fcntl = await runCommand(python, ['-c', 'import fcntl'], { cwd, timeoutMs: PROBE_TIMEOUT_MS });
          checks.push(
            !fcntl.timedOut && fcntl.exitCode === 0
              ? makeCheck('instrumentation-orca-workflow', true, 'plan/inventory reference', 'ready',
                  'capability-verified', `python ${got.join('.')} with fcntl available`)
              : makeCheck('instrumentation-orca-workflow', true, 'plan/inventory reference', 'missing',
                  'capability-verified', 'python3 present but fcntl import failed',
                  'use a POSIX Python build providing fcntl'),
          );
        }
      }
    }
  }

  // 12. Declared tool requirements applicable to this runtime.
  if (loaded.ok) {
    const applicable = loaded.spec.tools.filter((t) => !t.runtime || t.runtime === options.runtime);
    for (const tool of applicable) {
      const id = `dep:${tool.id}`;
      switch (tool.kind) {
        case 'executable':
          checks.push(await probeExecutable(id, tool.required, tool.source, tool.executable!,
            tool.probe ?? '--version', tool.minVersion, requirementsDir, cwd));
          break;
        case 'file':
          checks.push(probeFile(id, tool.required, tool.source, tool.path!, tool.mustBe ?? 'any', requirementsDir));
          break;
        case 'package-script':
          checks.push(await probePackageScript(id, tool.required, tool.source, tool.packageJson!,
            tool.script!, tool.requiresDeps, requirementsDir));
          break;
        case 'service':
          if (tool.service === 'http') {
            checks.push(await probeHttpService(id, tool.required, tool.source, tool.url!, tool.expectStatus));
          } else {
            checks.push(await probeDockerService(id, tool.required, tool.source, cwd));
          }
          break;
      }
    }
  }

  const blocked = checks.some((c) => c.required && c.status !== 'ready');
  return {
    schemaVersion: 1,
    status: blocked ? 'blocked' : 'ready',
    plan: planPath,
    runtime: options.runtime,
    checks,
  };
}
