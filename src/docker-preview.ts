import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import {
  type PreviewProjectConfig,
  resolvePreviewFile,
  validateEnvFilePermissions,
} from './preview-config.js';
import { previewLogPath, writePreviewLog } from './preview-redact.js';
import type { BlockedReason, PreviewData } from './preview-lifecycle.js';
import {
  PREVIEW_DIGEST_LABEL,
  PREVIEW_LABEL,
  PREVIEW_ROUND_LABEL,
  PREVIEW_TODO_LABEL,
  isPreviewContainer,
  parseStackContainers,
  previewRoundOf,
  previewTodoId,
  type DockerRun,
  type StackContainer,
} from './verify.js';

export const PREVIEW_SLICE_NAME = 'intec-preview.slice';
export const PREVIEW_BUILDER_NAME = 'intec-preview-builder';
export const PREVIEW_BUILD_STALL_MS = 10 * 60_000;
export const PREVIEW_CANCEL_KILL_GRACE_MS = 5_000;
export const PREVIEW_PUBLIC_ARG_RE = /^(NEXT_PUBLIC_|VITE_PUBLIC_)/;

const FORBIDDEN_CONTEXT_DIRS = new Set(['.git', 'node_modules', 'evidence']);
const FORBIDDEN_CONTEXT_FILE_RE = /^(?:\.env(?:\..*)?|.*\.log)$/i;

export interface DockerExecResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export interface DockerSpawnHandle {
  pid?: number;
  wait(): Promise<DockerExecResult>;
  kill(signal?: NodeJS.Signals): void;
}

export interface DockerPreviewRunner {
  exec(
    cmd: string,
    args: string[],
    opts?: { cwd?: string; timeoutMs?: number; input?: string; env?: Record<string, string> },
  ): DockerExecResult;
  spawnBuild?(
    cmd: string,
    args: string[],
    opts: {
      cwd: string;
      onOutput?: (chunk: string) => void;
    },
  ): DockerSpawnHandle;
}

export const realDockerPreviewRunner: DockerPreviewRunner = {
  exec(cmd, args, opts = {}) {
    try {
      const stdout = execFileSync(cmd, args, {
        cwd: opts.cwd,
        input: opts.input,
        env: opts.env ? { ...process.env, ...opts.env } : undefined,
        encoding: 'utf-8',
        timeout: opts.timeoutMs ?? 60_000,
        maxBuffer: 32 * 1024 * 1024,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      return { ok: true, code: 0, stdout, stderr: '' };
    } catch (e) {
      const err = e as {
        status?: number | null;
        stdout?: string | Buffer;
        stderr?: string | Buffer;
        message?: string;
        code?: string;
      };
      return {
        ok: false,
        code: typeof err.status === 'number' ? err.status : 1,
        stdout: String(err.stdout ?? ''),
        stderr: String(err.stderr ?? err.message ?? ''),
        timedOut: err.code === 'ETIMEDOUT',
      };
    }
  },
  spawnBuild(cmd, args, opts) {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (buf: Buffer) => {
      const text = buf.toString('utf-8');
      stdout += text;
      opts.onOutput?.(text);
    });
    child.stderr?.on('data', (buf: Buffer) => {
      const text = buf.toString('utf-8');
      stderr += text;
      opts.onOutput?.(text);
    });
    const wait = (): Promise<DockerExecResult> => new Promise((resolve) => {
      child.on('error', (err) => {
        resolve({ ok: false, code: 1, stdout, stderr: `${stderr}\n${err.message}`.trim() });
      });
      child.on('close', (code) => {
        resolve({ ok: code === 0, code, stdout, stderr });
      });
    });
    return {
      pid: child.pid,
      wait,
      kill(signal: NodeJS.Signals = 'SIGTERM') {
        if (child.pid) {
          try {
            process.kill(-child.pid, signal);
          } catch {
            try {
              child.kill(signal);
            } catch {
              // already dead
            }
          }
        }
      },
    };
  },
};

export function toDockerRun(runner: DockerPreviewRunner): DockerRun {
  return (args) => {
    const res = runner.exec('docker', args);
    return res.ok
      ? { ok: true, out: res.stdout }
      : { ok: false, out: res.stdout, error: res.stderr || `exit ${res.code ?? 'null'}` };
  };
}

export function previewImageTag(alias: string, todoId: number, round: number, headSha: string): string {
  return `intec-preview/${alias}:t${todoId}-r${round}-${headSha.slice(0, 12)}`;
}

export function previewContainerName(alias: string, todoId: number, round: number): string {
  return `intec-preview-${alias}-t${todoId}-r${round}`;
}

export function builderContainerName(builderName: string = PREVIEW_BUILDER_NAME): string {
  return `buildx_buildkit_${builderName}0`;
}

// ---------------------------------------------------------------------------
// Clean worktree check & git archive context (R-D1, R-D2)

export function isWorktreeDirty(porcelain: string): boolean {
  return porcelain
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter(Boolean)
    .some((l) => !/^\?\?\s+plans\//.test(l));
}

function listFilesRecursive(rootDir: string, relBase = ''): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(path.join(rootDir, relBase), { withFileTypes: true })) {
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(rootDir, rel));
    } else {
      out.push(rel);
    }
  }
  return out.sort();
}

export function assertCleanArchiveContext(contextDir: string): string[] {
  const files = listFilesRecursive(contextDir);
  for (const rel of files) {
    const segments = rel.split('/');
    for (const seg of segments) {
      if (FORBIDDEN_CONTEXT_DIRS.has(seg)) {
        throw new Error(`archive context contains forbidden path "${rel}"`);
      }
    }
    const base = segments[segments.length - 1];
    if (FORBIDDEN_CONTEXT_FILE_RE.test(base)) {
      throw new Error(`archive context contains forbidden file "${rel}"`);
    }
  }
  return files;
}

function computeContextDigest(contextDir: string, files: readonly string[]): string {
  const hash = crypto.createHash('sha256');
  for (const rel of files) {
    hash.update(`${rel}\0`);
    hash.update(fs.readFileSync(path.join(contextDir, rel)));
    hash.update('\0');
  }
  return `sha256:${hash.digest('hex')}`;
}

function copyFilteredDir(srcDir: string, destDir: string): void {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (FORBIDDEN_CONTEXT_DIRS.has(entry.name)) continue;
    if (FORBIDDEN_CONTEXT_FILE_RE.test(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyFilteredDir(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

export interface ArchiveContextResult {
  ok: true;
  contextDir: string;
  contextDigest: string;
  files: string[];
  cleanup: () => void;
}

export interface ArchiveContextFailure {
  ok: false;
  blockedReason: BlockedReason;
  reason: string;
}

export function createArchiveContext(opts: {
  worktree: string;
  headSha: string;
  submodules?: 'off' | 'archive';
  runner?: DockerPreviewRunner;
  tempRoot?: string;
}): ArchiveContextResult | ArchiveContextFailure {
  const runner = opts.runner ?? realDockerPreviewRunner;
  const statusRes = runner.exec('git', ['status', '--porcelain'], { cwd: opts.worktree });
  if (!statusRes.ok) {
    return {
      ok: false,
      blockedReason: 'preview-config',
      reason: `git status thất bại: ${statusRes.stderr.trim() || 'unknown'}`,
    };
  }
  if (isWorktreeDirty(statusRes.stdout)) {
    return {
      ok: false,
      blockedReason: 'preview-config',
      reason: 'worktree còn thay đổi chưa commit — từ chối build preview',
    };
  }

  const baseTmp = opts.tempRoot ?? os.tmpdir();
  const contextDir = fs.mkdtempSync(path.join(baseTmp, 'intec-archive-'));
  const tarFile = `${contextDir}.tar`;
  const cleanup = () => {
    fs.rmSync(tarFile, { force: true });
    fs.rmSync(contextDir, { recursive: true, force: true });
  };

  try {
    const archiveRes = runner.exec('git', ['archive', '--format=tar', '-o', tarFile, opts.headSha], {
      cwd: opts.worktree,
    });
    if (!archiveRes.ok) {
      cleanup();
      return {
        ok: false,
        blockedReason: 'infrastructure',
        reason: `git archive ${opts.headSha.slice(0, 12)} thất bại: ${archiveRes.stderr.trim()}`,
      };
    }
    if (fs.existsSync(tarFile)) {
      const untar = runner.exec('tar', ['-xf', tarFile, '-C', contextDir]);
      if (!untar.ok) {
        cleanup();
        return {
          ok: false,
          blockedReason: 'infrastructure',
          reason: `tar extract thất bại: ${untar.stderr.trim()}`,
        };
      }
      fs.rmSync(tarFile, { force: true });
    }

    if (opts.submodules === 'archive') {
      const subRes = runner.exec('git', ['submodule', 'status'], { cwd: opts.worktree });
      if (subRes.ok && subRes.stdout.trim()) {
        for (const line of subRes.stdout.split(/\r?\n/)) {
          const m = /^[ +-]?[0-9a-f]+\s+(\S+)/.exec(line.trim());
          if (!m) continue;
          const subRel = m[1];
          const srcSub = path.join(opts.worktree, subRel);
          if (fs.existsSync(srcSub)) {
            copyFilteredDir(srcSub, path.join(contextDir, subRel));
          }
        }
      }
    }

    const files = assertCleanArchiveContext(contextDir);
    const contextDigest = computeContextDigest(contextDir, files);
    return { ok: true, contextDir, contextDigest, files, cleanup };
  } catch (e) {
    cleanup();
    return {
      ok: false,
      blockedReason: 'preview-config',
      reason: e instanceof Error ? e.message : String(e),
    };
  }
}

// ---------------------------------------------------------------------------
// Dedicated docker-container builder & image build (R-D3, R-D5, R-D6, R-D7, R-D20)

export function ensurePreviewBuilder(opts: {
  cpu: number;
  memoryGb: number;
  runner?: DockerPreviewRunner;
  builderName?: string;
  sliceName?: string;
}): { ok: true } | { ok: false; error: string } {
  const runner = opts.runner ?? realDockerPreviewRunner;
  const name = opts.builderName ?? PREVIEW_BUILDER_NAME;
  const slice = opts.sliceName ?? PREVIEW_SLICE_NAME;

  const inspect = runner.exec('docker', ['buildx', 'inspect', name]);
  if (!inspect.ok) {
    const created = runner.exec('docker', [
      'buildx',
      'create',
      '--name',
      name,
      '--driver',
      'docker-container',
      '--driver-opt',
      `cgroup-parent=${slice}`,
      '--bootstrap',
    ]);
    if (!created.ok) {
      return { ok: false, error: `docker buildx create failed: ${created.stderr.trim()}` };
    }
  }

  const mem = `${opts.memoryGb}g`;
  const upd = runner.exec('docker', [
    'update',
    '--cpus',
    String(opts.cpu),
    '--memory',
    mem,
    '--memory-swap',
    mem,
    builderContainerName(name),
  ]);
  if (!upd.ok) {
    // Builder container might not exist in mock or until bootstrapped; report only if non-missing
    if (!/no such container/i.test(upd.stderr)) {
      return { ok: false, error: `docker update builder failed: ${upd.stderr.trim()}` };
    }
  }
  return { ok: true };
}

export interface BuildPreviewImageOptions {
  home: string;
  projectAlias: string;
  todoId: number;
  round: number;
  headSha: string;
  contextDir: string;
  config: PreviewProjectConfig;
  publicArgValues?: Record<string, string>;
  runner?: DockerPreviewRunner;
  now?: () => number;
  stallTimeoutMs?: number;
  buildTimeoutMs?: number;
  abortSignal?: AbortSignal;
}

export type BuildPreviewImageResult =
  | {
    ok: true;
    imageTag: string;
    imageDigest: string;
    logPath: string;
    durationMs: number;
  }
  | {
    ok: false;
    cancelled?: boolean;
    timedOut?: boolean;
    stalled?: boolean;
    exitCode: number | null;
    blockedReason: BlockedReason;
    reason: string;
    logPath: string;
  };

export function resolvePublicBuildArgs(
  allowlist: readonly string[] | undefined,
  values: Record<string, string> | undefined,
): string[] {
  const args: string[] = [];
  for (const key of allowlist ?? []) {
    if (!PREVIEW_PUBLIC_ARG_RE.test(key)) {
      throw new Error(`refusing non-public build-arg "${key}"`);
    }
    if (values && Object.hasOwn(values, key)) {
      args.push('--build-arg', `${key}=${values[key]}`);
    }
  }
  return args;
}

export async function buildPreviewImage(opts: BuildPreviewImageOptions): Promise<BuildPreviewImageResult> {
  const runner = opts.runner ?? realDockerPreviewRunner;
  const now = opts.now ?? Date.now;
  const startedMs = now();
  const tag = previewImageTag(opts.projectAlias, opts.todoId, opts.round, opts.headSha);
  const logPath = previewLogPath(opts.home, opts.todoId, opts.round);

  const builderReady = ensurePreviewBuilder({
    cpu: opts.config.build.cpu,
    memoryGb: opts.config.build.memoryGb,
    runner,
  });
  if (!builderReady.ok) {
    writePreviewLog(opts.home, opts.todoId, opts.round, `${builderReady.error}\n`, { redact: true });
    return {
      ok: false,
      exitCode: 1,
      blockedReason: 'infrastructure',
      reason: builderReady.error,
      logPath,
    };
  }

  let publicArgs: string[];
  try {
    publicArgs = resolvePublicBuildArgs(opts.config.buildArgsPublic, opts.publicArgValues);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    writePreviewLog(opts.home, opts.todoId, opts.round, `${msg}\n`, { redact: true });
    return {
      ok: false,
      exitCode: 1,
      blockedReason: 'preview-config',
      reason: msg,
      logPath,
    };
  }

  const dockerfile = opts.config.dockerfile ?? 'Dockerfile';
  const args = [
    'buildx', 'build', '--builder', PREVIEW_BUILDER_NAME, '--cgroup-parent', PREVIEW_SLICE_NAME,
    '--load', '-t', tag, '-f', path.join(opts.contextDir, dockerfile),
    '--label', `${PREVIEW_LABEL}=1`,
    '--label', `${PREVIEW_TODO_LABEL}=${opts.todoId}`,
    '--label', `${PREVIEW_ROUND_LABEL}=${opts.round}`,
    ...publicArgs,
    opts.contextDir,
  ];

  const stallMs = opts.stallTimeoutMs ?? PREVIEW_BUILD_STALL_MS;
  const totalTimeoutMs = opts.buildTimeoutMs ?? opts.config.previewTimeoutMin * 60_000;
  let lastProgressMs = now();
  let cancelled = false;
  let stalled = false;
  let timedOut = false;

  const appendChunk = (chunk: string) => {
    lastProgressMs = now();
    writePreviewLog(opts.home, opts.todoId, opts.round, chunk, { append: true, redact: false });
  };

  let res: DockerExecResult;
  if (runner.spawnBuild) {
    const handle = runner.spawnBuild('docker', args, {
      cwd: opts.contextDir,
      onOutput: appendChunk,
    });
    const killHandle = () => {
      handle.kill('SIGTERM');
      setTimeout(() => handle.kill('SIGKILL'), PREVIEW_CANCEL_KILL_GRACE_MS).unref();
    };
    const onAbort = () => {
      cancelled = true;
      killHandle();
    };
    opts.abortSignal?.addEventListener('abort', onAbort, { once: true });

    const watchdog = setInterval(() => {
      const current = now();
      if (current - startedMs >= totalTimeoutMs) {
        timedOut = true;
        killHandle();
      } else if (current - lastProgressMs >= stallMs) {
        stalled = true;
        killHandle();
      }
    }, Math.min(1000, Math.max(50, Math.floor(Math.min(stallMs, totalTimeoutMs) / 4))));
    watchdog.unref();

    try {
      res = await handle.wait();
    } finally {
      clearInterval(watchdog);
      opts.abortSignal?.removeEventListener('abort', onAbort);
    }
  } else {
    res = runner.exec('docker', args, { cwd: opts.contextDir, timeoutMs: totalTimeoutMs });
    if (res.stdout || res.stderr) {
      writePreviewLog(opts.home, opts.todoId, opts.round, `${res.stdout}${res.stderr}`, { append: true });
    }
    if (res.timedOut) timedOut = true;
  }

  const fail = (reason: string, flags: Partial<Extract<BuildPreviewImageResult, { ok: false }>> = {}): BuildPreviewImageResult => (
    { ok: false, exitCode: res.code, blockedReason: 'infrastructure', reason, logPath, ...flags }
  );
  if (cancelled) return fail('build đã bị huỷ (cancel)', { cancelled: true });
  if (stalled) return fail(`build không có tiến triển trong ${Math.round(stallMs / 60_000)} phút (stall)`, { stalled: true });
  if (timedOut) return fail(`build vượt quá ${opts.config.previewTimeoutMin} phút`, { timedOut: true });
  if (!res.ok) return fail(`docker buildx thất bại (exit ${res.code ?? 'null'})`);

  const inspect = runner.exec('docker', ['image', 'inspect', '--format', '{{.Id}}', tag]);
  const imageDigest = inspect.ok && inspect.stdout.trim()
    ? inspect.stdout.trim()
    : `sha256:${crypto.createHash('sha256').update(`${tag}:${opts.headSha}`).digest('hex')}`;

  return {
    ok: true,
    imageTag: tag,
    imageDigest,
    logPath,
    durationMs: Math.max(0, now() - startedMs),
  };
}

// ---------------------------------------------------------------------------
// Hardened container runtime (R-D7, R-D8, R-D9, GAP-15)

export interface RunPreviewContainerOptions {
  home: string;
  projectAlias: string;
  todoId: number;
  round: number;
  imageTag: string;
  imageDigest: string;
  config: PreviewProjectConfig;
  addHostGateway?: boolean;
  runner?: DockerPreviewRunner;
}

export function buildRunContainerArgs(opts: RunPreviewContainerOptions): string[] {
  const name = previewContainerName(opts.projectAlias, opts.todoId, opts.round);
  const run = opts.config.run;
  const mem = `${run.memoryGb}g`;
  const args = [
    'run', '--detach', '--name', name,
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--read-only',
    '--pids-limit', String(run.pidsLimit ?? 256),
    '--ulimit', `nofile=${run.nofile ?? 4096}:${run.nofile ?? 4096}`,
    '--cpus', String(run.cpu), '--memory', mem, '--memory-swap', mem,
    '--cgroup-parent', PREVIEW_SLICE_NAME, '--network', opts.config.backendNetwork,
  ];
  for (const tmpPath of run.tmpfs ?? ['/tmp']) args.push('--tmpfs', `${tmpPath}:rw,noexec,nosuid,size=256m`);
  if (run.user) args.push('--user', run.user);
  if (opts.addHostGateway) args.push('--add-host', 'host.docker.internal:host-gateway');
  if (opts.config.envFile) {
    const resolvedEnv = resolvePreviewFile(opts.config.envFile, opts.home);
    validateEnvFilePermissions(resolvedEnv);
    args.push('--env-file', resolvedEnv);
  }
  args.push(
    '--label', `${PREVIEW_LABEL}=1`,
    '--label', `${PREVIEW_TODO_LABEL}=${opts.todoId}`,
    '--label', `${PREVIEW_ROUND_LABEL}=${opts.round}`,
    '--label', `${PREVIEW_DIGEST_LABEL}=${opts.imageDigest}`,
    opts.imageTag,
  );
  return args;
}

export function runPreviewContainer(
  opts: RunPreviewContainerOptions,
): { ok: true; containerName: string; containerId: string; args: string[] } | {
  ok: false;
  blockedReason: BlockedReason;
  reason: string;
} {
  const runner = opts.runner ?? realDockerPreviewRunner;
  const containerName = previewContainerName(opts.projectAlias, opts.todoId, opts.round);
  let args: string[];
  try {
    args = buildRunContainerArgs(opts);
  } catch (e) {
    return {
      ok: false,
      blockedReason: 'preview-config',
      reason: e instanceof Error ? e.message : String(e),
    };
  }
  const res = runner.exec('docker', args);
  if (!res.ok) {
    return {
      ok: false,
      blockedReason: 'infrastructure',
      reason: `docker run thất bại: ${res.stderr.trim() || `exit ${res.code ?? 'null'}`}`,
    };
  }
  return {
    ok: true,
    containerName,
    containerId: res.stdout.trim() || containerName,
    args,
  };
}

export interface PreviewContainerInspect {
  exists: boolean;
  running: boolean;
  status: string;
  exitCode: number | null;
  oomKilled: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  ipAddress: string | null;
  labels: Record<string, string>;
  sizeRwBytes: number;
}

export function inspectPreviewContainer(
  nameOrId: string,
  runner: DockerPreviewRunner = realDockerPreviewRunner,
): PreviewContainerInspect {
  const empty: PreviewContainerInspect = {
    exists: false, running: false, status: 'missing', exitCode: null,
    oomKilled: false, startedAt: null, finishedAt: null, ipAddress: null, labels: {}, sizeRwBytes: 0,
  };
  const res = runner.exec('docker', ['inspect', '--size', nameOrId]);
  if (!res.ok) return empty;
  try {
    const arr = JSON.parse(res.stdout) as Record<string, unknown>[];
    const obj = arr[0] ?? {};
    const state = (obj.State ?? {}) as Record<string, unknown>;
    const config = (obj.Config ?? {}) as Record<string, unknown>;
    const netSettings = (obj.NetworkSettings ?? {}) as Record<string, unknown>;
    const networks = (netSettings.Networks ?? {}) as Record<string, { IPAddress?: string }>;
    const firstIp = Object.values(networks).find((n) => typeof n?.IPAddress === 'string' && n.IPAddress)?.IPAddress ?? null;
    const labels = (config.Labels && typeof config.Labels === 'object' ? config.Labels : {}) as Record<string, string>;
    return {
      exists: true,
      running: state.Running === true,
      status: typeof state.Status === 'string' ? state.Status : 'unknown',
      exitCode: typeof state.ExitCode === 'number' ? state.ExitCode : null,
      oomKilled: state.OOMKilled === true,
      startedAt: typeof state.StartedAt === 'string' ? state.StartedAt : null,
      finishedAt: typeof state.FinishedAt === 'string' ? state.FinishedAt : null,
      ipAddress: firstIp,
      labels,
      sizeRwBytes: typeof obj.SizeRw === 'number' ? obj.SizeRw : 0,
    };
  } catch {
    return { ...empty, exists: true, status: 'unknown' };
  }
}

export function rmPreviewContainer(
  nameOrId: string,
  runner: DockerPreviewRunner = realDockerPreviewRunner,
): { ok: boolean; error?: string } {
  const res = runner.exec('docker', ['rm', '-f', nameOrId]);
  if (!res.ok && !/no such container/i.test(res.stderr)) {
    return { ok: false, error: res.stderr.trim() || 'docker rm failed' };
  }
  return { ok: true };
}

export function rmPreviewImage(
  imageTagOrId: string,
  runner: DockerPreviewRunner = realDockerPreviewRunner,
): { ok: boolean; error?: string } {
  const res = runner.exec('docker', ['rmi', '-f', imageTagOrId]);
  if (!res.ok && !/no such image/i.test(res.stderr)) {
    return { ok: false, error: res.stderr.trim() || 'docker rmi failed' };
  }
  return { ok: true };
}

export function containerTailLogs(
  nameOrId: string,
  lines = 100,
  runner: DockerPreviewRunner = realDockerPreviewRunner,
): string {
  const res = runner.exec('docker', ['logs', '--tail', String(lines), nameOrId]);
  return [res.stdout, res.stderr].filter(Boolean).join('\n');
}

// ---------------------------------------------------------------------------
// Conditional build cache prune (R-D22)

export function pruneBuildCacheIfIdle(opts: {
  isBuildOrVerifyActive: boolean;
  runner?: DockerPreviewRunner;
}): { pruned: boolean; reason?: string; error?: string } {
  if (opts.isBuildOrVerifyActive) {
    return { pruned: false, reason: 'active-build-or-verify' };
  }
  const runner = opts.runner ?? realDockerPreviewRunner;
  // R-D22: ONLY prune build cache; never image prune or volume prune.
  const res = runner.exec('docker', ['builder', 'prune', '-f']);
  if (!res.ok) {
    return { pruned: false, error: res.stderr.trim() || 'docker builder prune failed' };
  }
  return { pruned: true };
}

// ---------------------------------------------------------------------------
// Preview reap & restart reconciliation (R-D17, R-D18, R-D19, R-D21, R-D40, R-V5, R-V10)

export interface PreviewReapCandidate {
  container: StackContainer;
  todoId: number | null;
  round: number | null;
  reasons: string[];
}

export interface PreviewImageInfo {
  id: string;
  tag: string;
  labels: Record<string, string>;
  sizeBytes: number;
}

export function listPreviewImages(runner: DockerPreviewRunner = realDockerPreviewRunner): PreviewImageInfo[] {
  const res = runner.exec('docker', ['images', '--filter', `label=${PREVIEW_LABEL}=1`, '--format', '{{json .}}']);
  if (!res.ok) return [];
  const out: PreviewImageInfo[] = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const o = JSON.parse(trimmed) as Record<string, unknown>;
      const repo = typeof o.Repository === 'string' ? o.Repository : '';
      const tag = typeof o.Tag === 'string' ? o.Tag : '';
      const fullTag = repo && tag && tag !== '<none>' ? `${repo}:${tag}` : String(o.ID ?? '');
      const labels: Record<string, string> = {};
      if (typeof o.Labels === 'string') {
        for (const pair of o.Labels.split(',')) {
          const eq = pair.indexOf('=');
          if (eq > 0) labels[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
        }
      }
      out.push({
        id: typeof o.ID === 'string' ? o.ID : fullTag,
        tag: fullTag,
        labels,
        sizeBytes: typeof o.Size === 'number' ? o.Size : 0,
      });
    } catch {
      // skip unparseable row
    }
  }
  return out;
}

/**
 * Selects stale preview images for a todo while retaining at most currentRound and currentRound - 1 (R-D21).
 */
export function stalePreviewImagesForTodo(
  images: readonly PreviewImageInfo[],
  todoId: number,
  currentRound: number,
): PreviewImageInfo[] {
  const keepRounds = new Set([currentRound, Math.max(1, currentRound - 1)]);
  return images.filter((img) => {
    if (img.labels[PREVIEW_LABEL] !== '1') return false;
    const id = Number(img.labels[PREVIEW_TODO_LABEL]);
    const round = Number(img.labels[PREVIEW_ROUND_LABEL]);
    return id === todoId && Number.isInteger(round) && !keepRounds.has(round);
  });
}

export function planPreviewReap(opts: {
  containers: StackContainer[];
  todoState: (id: number) => string | null;
  targetTodoId?: number;
  keepEnded?: boolean;
}): PreviewReapCandidate[] {
  const previews = opts.containers.filter(isPreviewContainer);
  const out: PreviewReapCandidate[] = [];
  for (const c of previews) {
    const todoId = previewTodoId(c);
    if (opts.targetTodoId !== undefined && todoId !== opts.targetTodoId) continue;
    const round = previewRoundOf(c);
    const reasons: string[] = [];
    if (opts.targetTodoId !== undefined && todoId === opts.targetTodoId) {
      reasons.push(`reap todo #${todoId}`);
    } else if (todoId === null) {
      reasons.push('container preview không có nhãn intec.todo');
    } else {
      const state = opts.todoState(todoId);
      if (state === null) {
        reasons.push(`todo #${todoId} không còn tồn tại`);
      } else if (!opts.keepEnded && (state === 'cancelled' || state === 'approved' || state === 'merged')) {
        reasons.push(`todo #${todoId} đã ${state}`);
      }
    }
    if (reasons.length > 0) {
      out.push({ container: c, todoId, round, reasons });
    }
  }
  return out;
}

export function applyPreviewReap(
  candidates: readonly PreviewReapCandidate[],
  runner: DockerPreviewRunner = realDockerPreviewRunner,
): { reaped: string[]; skippedUnlabeled: string[]; failed: { name: string; error: string }[] } {
  const reaped: string[] = [];
  const skippedUnlabeled: string[] = [];
  const failed: { name: string; error: string }[] = [];

  for (const cand of candidates) {
    if (!isPreviewContainer(cand.container)) {
      skippedUnlabeled.push(cand.container.name);
      continue;
    }
    const rm = rmPreviewContainer(cand.container.id || cand.container.name, runner);
    if (!rm.ok) {
      failed.push({ name: cand.container.name, error: rm.error ?? 'rm failed' });
      continue;
    }
    reaped.push(cand.container.name);
  }
  return { reaped, skippedUnlabeled, failed };
}

export interface ReconcilePreviewOutcome {
  adopted: number[];
  cleaned: number[];
  ignoredUnlabeled: string[];
  reconcileBlocked: { todoId: number; reason: string }[];
}

/**
 * Reconciles preview containers against todos.yaml after restart (R-D18, R-V5):
 * - Active preview todo with valid container -> adopt (no duplicate).
 * - Ended (`merged` / `cancelled` / `approved`) or missing todo -> rm -f + remove images.
 * - Unlabeled container -> ignore + log.
 * - Irreconcilable state/label mismatch -> flag `reconcileBlocked` without deleting!
 */
export function reconcilePreviewContainers(opts: {
  items: { id: number; state: string; preview?: PreviewData }[];
  runner?: DockerPreviewRunner;
  log?: (line: string) => void;
}): ReconcilePreviewOutcome {
  const runner = opts.runner ?? realDockerPreviewRunner;
  const log = opts.log ?? (() => {});
  const psRes = runner.exec('docker', ['ps', '-a', '--format', '{{json .}}']);
  const allContainers = psRes.ok ? parseStackContainers(psRes.stdout) : [];
  const images = listPreviewImages(runner);

  const itemMap = new Map(opts.items.map((it) => [it.id, it]));
  const byTodo = new Map<number, StackContainer[]>();
  const ignoredUnlabeled: string[] = [];

  for (const c of allContainers) {
    if (!isPreviewContainer(c)) {
      ignoredUnlabeled.push(c.name);
      log(`reconcile: bỏ qua container không có nhãn ${PREVIEW_LABEL}=1: ${c.name}`);
      continue;
    }
    const tid = previewTodoId(c);
    if (tid === null) {
      ignoredUnlabeled.push(c.name);
      log(`reconcile: bỏ qua container preview thiếu ${PREVIEW_TODO_LABEL}: ${c.name}`);
      continue;
    }
    const list = byTodo.get(tid) ?? [];
    list.push(c);
    byTodo.set(tid, list);
  }

  const adopted: number[] = [];
  const cleaned: number[] = [];
  const reconcileBlocked: { todoId: number; reason: string }[] = [];

  for (const [todoId, containers] of byTodo.entries()) {
    const item = itemMap.get(todoId);
    const isEnded = !item || item.state === 'cancelled' || item.state === 'approved' || item.preview?.phase === 'merged';
    if (isEnded) {
      for (const c of containers) {
        rmPreviewContainer(c.id || c.name, runner);
      }
      for (const img of images) {
        if (Number(img.labels[PREVIEW_TODO_LABEL]) === todoId) {
          rmPreviewImage(img.tag || img.id, runner);
        }
      }
      cleaned.push(todoId);
      continue;
    }

    if (!item.preview) {
      reconcileBlocked.push({
        todoId,
        reason: `container preview tồn tại cho todo #${todoId} nhưng todos.yaml không có substate preview`,
      });
      log(`reconcile: todo #${todoId} lệch trạng thái với container — không tự xoá (blocked · reconcile)`);
      continue;
    }

    const expectedRound = item.preview.round;
    const runningContainers = containers.filter((c) => c.state === 'running');
    if (runningContainers.length > 1) {
      reconcileBlocked.push({
        todoId,
        reason: `có ${runningContainers.length} container preview cùng chạy cho todo #${todoId}`,
      });
      log(`reconcile: todo #${todoId} có nhiều hơn 1 container đang chạy — không tự xoá`);
      continue;
    }

    const match = containers.find((c) => previewRoundOf(c) === expectedRound);
    if (match) {
      adopted.push(todoId);
    } else if (expectedRound > 0) {
      const rounds = containers.map((c) => previewRoundOf(c)).filter((r): r is number => r !== null);
      if (rounds.some((r) => r > expectedRound)) {
        reconcileBlocked.push({
          todoId,
          reason: `container có round (${rounds.join(',')}) > round trong todos.yaml (${expectedRound})`,
        });
        log(`reconcile: todo #${todoId} lệch round Docker > todos.yaml — không tự xoá`);
      } else {
        adopted.push(todoId);
      }
    }
  }

  return { adopted, cleaned, ignoredUnlabeled, reconcileBlocked };
}
