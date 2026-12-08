import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeAdapter } from './agents.js';
import { installHint } from './setup.js';
import type { KitManifest, PiPackageEntry } from './types.js';

/**
 * pi packages are not kit resources: they have no kit path, no lockfile entry and must
 * never be pruned from a machine. The kit only declares them and asks `pi install` for
 * the ones a machine is missing, so `settings.json` stays owned by pi.
 */

export type PackageKind = 'npm' | 'git' | 'path' | 'url';
export type PackageStatus = 'installed' | 'missing' | 'version-drift';
export type PackageApplyStatus = 'installed' | 'skipped' | 'blocked' | 'failed';

export interface PackageRef {
  source: string;
  extensions?: string[];
}

export interface ParsedSource {
  /** identity of a package: the source with any version stripped */
  key: string;
  kind: PackageKind;
  name: string;
  version?: string;
}

export interface PackageRow {
  source: string;
  name: string;
  status: PackageStatus;
  action: 'install' | 'skip';
  note: string;
}

export interface PackageApplyResult {
  source: string;
  name: string;
  status: PackageApplyStatus;
  note: string;
}

export interface PiSettings {
  packages: unknown[];
  [key: string]: unknown;
}

export interface RunnerOutcome {
  ok: boolean;
  /** the binary is not on PATH; not a failure of the install itself */
  missing?: boolean;
  stderr: string;
}

export type PackageRunner = (
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv },
) => RunnerOutcome;

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

export function packageSource(entry: PiPackageEntry): PackageRef {
  if (typeof entry === 'string') return { source: entry };
  return entry.extensions === undefined
    ? { source: entry.source }
    : { source: entry.source, extensions: [...entry.extensions] };
}

export function parseSource(source: string): ParsedSource {
  const raw = source.trim();
  if (raw.startsWith('npm:')) {
    const body = raw.slice('npm:'.length);
    const at = body.lastIndexOf('@');
    const name = at > 0 ? body.slice(0, at) : body;
    const version = at > 0 ? body.slice(at + 1) : '';
    return version
      ? { key: `npm:${name}`, kind: 'npm', name, version }
      : { key: `npm:${name}`, kind: 'npm', name };
  }
  const kind = sourceKind(raw);
  return { key: raw, kind, name: raw };
}

function sourceKind(raw: string): PackageKind {
  if (raw.startsWith('git:') || raw.startsWith('ssh:')) return 'git';
  if (/^https?:\/\//.test(raw)) return 'url';
  return 'path';
}

/** `@0.3.23` is a pin; `@^1`, `@~1.2`, `@latest` and `@*` are ranges any install satisfies. */
export function isExactVersion(version: string): boolean {
  return EXACT_VERSION.test(version);
}

/** Absent file = nothing installed; a broken file throws instead of being rewritten. */
export function readPiSettings(agentRoot: string): PiSettings {
  const file = path.join(agentRoot, 'settings.json');
  if (!fs.existsSync(file)) return { packages: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (e) {
    throw new Error(`${file}: invalid JSON (${e instanceof Error ? e.message : String(e)})`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${file}: must be a JSON object`);
  }
  const settings = parsed as Record<string, unknown>;
  return { ...settings, packages: Array.isArray(settings.packages) ? settings.packages : [] };
}

interface InstalledPackages {
  /** string form by key — version is comparable */
  strings: Map<string, string>;
  /** object form by key — a per-machine filter, never version-checked */
  objects: Set<string>;
}

function installedIndex(entries: unknown[]): InstalledPackages {
  const strings = new Map<string, string>();
  const objects = new Set<string>();
  for (const entry of entries) {
    if (typeof entry === 'string') {
      strings.set(parseSource(entry).key, entry);
      continue;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const source = (entry as { source?: unknown }).source;
    if (typeof source === 'string' && source.trim()) objects.add(parseSource(source).key);
  }
  return { strings, objects };
}

function rowFor(entry: PiPackageEntry, installed: InstalledPackages): PackageRow {
  const ref = packageSource(entry);
  const parsed = parseSource(ref.source);
  const filtered = ref.extensions !== undefined;
  const row = (status: PackageStatus, action: PackageRow['action'], note: string): PackageRow =>
    ({ source: ref.source, name: parsed.name, status, action, note });

  if (installed.objects.has(parsed.key)) {
    return row('installed', 'skip', filtered ? 'installed with extensions filter' : 'installed (per-machine extensions kept)');
  }
  const present = installed.strings.get(parsed.key);
  if (present === undefined) return row('missing', 'install', missingNote(ref, parsed.version));
  const haveVersion = parseSource(present).version;
  const pinned = parsed.version !== undefined && isExactVersion(parsed.version);
  if (!pinned) {
    const note = filtered
      ? 'installed without the declared extensions filter'
      : installedNote(haveVersion);
    return row('installed', 'skip', note);
  }
  if (haveVersion === parsed.version) return row('installed', 'skip', `pinned ${haveVersion}`);
  return row('version-drift', 'install', haveVersion
    ? `pinned ${parsed.version}, installed ${haveVersion}`
    : `pinned ${parsed.version}, installed version unknown`);
}

function installedNote(version: string | undefined): string {
  return version === undefined ? '' : `installed ${version}`;
}

/** A missing row states the declaration it will install, pin or filter included. */
function missingNote(ref: PackageRef, version: string | undefined): string {
  if (ref.extensions !== undefined) {
    return `extensions: ${ref.extensions.length ? ref.extensions.join(', ') : 'none'}`;
  }
  return version === undefined || !isExactVersion(version) ? '' : `pinned ${version}`;
}

export interface PlanPackagesOptions {
  home: string;
  manifest: KitManifest;
}

/** Desired state of every declared package on one machine; reads, never writes. */
export function planPackages(opts: PlanPackagesOptions): PackageRow[] {
  const entries = opts.manifest.piPackages ?? [];
  if (entries.length === 0) return [];
  const settings = readPiSettings(makeAdapter('pi').lockDir(opts.home));
  const installed = installedIndex(settings.packages);
  return entries.map((entry) => rowFor(entry, installed));
}

export const piRunner: PackageRunner = (command, args, options) => {
  try {
    execFileSync(command, args, {
      stdio: 'pipe',
      encoding: 'utf-8',
      env: options.env,
      shell: process.platform === 'win32',
    });
    return { ok: true, stderr: '' };
  } catch (e) {
    const err = e as { code?: unknown; stderr?: unknown; message?: unknown };
    return { ok: false, missing: err.code === 'ENOENT', stderr: runnerMessage(err, e) };
  }
};

function runnerMessage(err: { stderr?: unknown; message?: unknown }, e: unknown): string {
  if (typeof err.stderr === 'string' && err.stderr.trim()) return err.stderr;
  return typeof err.message === 'string' ? err.message : String(e);
}

export function lastLine(text: string): string {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1] : '';
}

export interface ApplyPackagesOptions {
  agentRoot: string;
  runner?: PackageRunner;
}

/**
 * Runs `pi install` for the rows that need it. The child env drops
 * `PI_CODING_AGENT_DIR` so an exported variable cannot redirect the install away from
 * `--agent-dir`; intec never writes `settings.json` itself.
 */
export function applyPackages(rows: PackageRow[], opts: ApplyPackagesOptions): PackageApplyResult[] {
  const run = opts.runner ?? piRunner;
  const env = { ...process.env };
  delete env.PI_CODING_AGENT_DIR;
  return rows.map((row) => {
    const base = { source: row.source, name: row.name };
    if (row.action !== 'install') return { ...base, status: 'skipped' as const, note: row.note };
    const outcome = run('pi', ['install', '--agent-dir', opts.agentRoot, row.source], { env });
    if (outcome.missing) return { ...base, status: 'blocked' as const, note: installHint('pi', process.platform) };
    if (!outcome.ok) return { ...base, status: 'failed' as const, note: lastLine(outcome.stderr) };
    return { ...base, status: 'installed' as const, note: '' };
  });
}
