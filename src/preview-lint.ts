import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

export const PREVIEW_LINT_TIMEOUT_MS = 10 * 60_000;
export const PREVIEW_LINT_MAX_ROUNDS = 5;
export const PREVIEW_LINT_ERROR_LINES = 30;

export type PackageManager = 'pnpm' | 'yarn' | 'npm';

export interface RepoLintScripts {
  packageManager: PackageManager;
  hasLockfile: boolean;
  lockfileName: string | null;
  hasNodeModules: boolean;
  scripts: string[]; // subset of ['lint', 'typecheck']
}

export interface LintCommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type LintCommandRunner = (
  cmd: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number },
) => LintCommandResult;

export type LintGitStatus = (worktree: string) => string;

export interface PreviewLintResult {
  status: 'pass' | 'none' | 'fail' | 'blocked' | 'inconclusive';
  lintHeader: 'pass' | 'none';
  blockedReason?: 'lint' | 'infrastructure';
  reason?: string;
  errors?: string[];
  output?: string;
  ranCommands: string[][];
}

export function defaultLintRunner(
  cmd: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number },
): LintCommandResult {
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd,
    encoding: 'utf-8',
    timeout: opts.timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const err = res.error as NodeJS.ErrnoException | undefined;
  const timedOut = err?.code === 'ETIMEDOUT';
  return {
    code: typeof res.status === 'number' ? res.status : null,
    stdout: res.stdout ?? '',
    stderr: err ? `${res.stderr ?? ''}\n${err.message}`.trim() : (res.stderr ?? ''),
    timedOut,
  };
}

export function defaultLintGitStatus(worktree: string): string {
  try {
    return execFileSync('git', ['status', '--porcelain'], {
      cwd: worktree,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    return 'ERROR';
  }
}

export function detectRepoLintScripts(worktree: string): RepoLintScripts {
  const pkgFile = path.join(worktree, 'package.json');
  let pkgScripts: Record<string, unknown> = {};
  if (fs.existsSync(pkgFile)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf-8')) as { scripts?: Record<string, unknown> };
      if (pkg.scripts && typeof pkg.scripts === 'object') {
        pkgScripts = pkg.scripts;
      }
    } catch {
      pkgScripts = {};
    }
  }

  let packageManager: PackageManager = 'npm';
  let lockfileName: string | null = null;
  if (fs.existsSync(path.join(worktree, 'pnpm-lock.yaml'))) {
    packageManager = 'pnpm';
    lockfileName = 'pnpm-lock.yaml';
  } else if (fs.existsSync(path.join(worktree, 'yarn.lock'))) {
    packageManager = 'yarn';
    lockfileName = 'yarn.lock';
  } else if (fs.existsSync(path.join(worktree, 'package-lock.json'))) {
    packageManager = 'npm';
    lockfileName = 'package-lock.json';
  }

  const scripts: string[] = [];
  for (const name of ['lint', 'typecheck']) {
    if (typeof pkgScripts[name] === 'string' && pkgScripts[name].trim()) {
      scripts.push(name);
    }
  }

  return {
    packageManager,
    hasLockfile: lockfileName !== null,
    lockfileName,
    hasNodeModules: fs.existsSync(path.join(worktree, 'node_modules')),
    scripts,
  };
}

function installArgsFor(pm: PackageManager): [string, string[]] {
  if (pm === 'pnpm') return ['pnpm', ['install', '--frozen-lockfile']];
  if (pm === 'yarn') return ['yarn', ['install', '--frozen-lockfile']];
  return ['npm', ['ci']];
}

function runScriptArgsFor(pm: PackageManager, script: string): [string, string[]] {
  // Never pass --fix or auto-mutate flags (R-V20).
  if (pm === 'pnpm') return ['pnpm', ['run', script]];
  if (pm === 'yarn') return ['yarn', ['run', script]];
  return ['npm', ['run', script]];
}

export function extractFirstLintErrors(output: string, maxLines = PREVIEW_LINT_ERROR_LINES): string[] {
  const lines = output
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);
  const errorLike = lines.filter((l) => /error|TS\d+|✖|failed|SyntaxError/i.test(l));
  const picked = errorLike.length > 0 ? errorLike : lines;
  return picked.slice(0, maxLines);
}

function hasDirtyDiff(porcelain: string): boolean {
  return porcelain
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter(Boolean)
    .some((l) => !/^\?\?\s+plans\//.test(l));
}

export function runPreviewLintGate(opts: {
  worktree: string;
  lintRoundsUsed?: number;
  maxLintRounds?: number;
  timeoutMs?: number;
  runner?: LintCommandRunner;
  gitStatus?: LintGitStatus;
}): PreviewLintResult {
  const detected = detectRepoLintScripts(opts.worktree);
  const ranCommands: string[][] = [];

  if (detected.scripts.length === 0) {
    return { status: 'none', lintHeader: 'none', ranCommands };
  }

  const runner = opts.runner ?? defaultLintRunner;
  const gitStatus = opts.gitStatus ?? defaultLintGitStatus;
  const timeoutMs = opts.timeoutMs ?? PREVIEW_LINT_TIMEOUT_MS;
  const maxRounds = opts.maxLintRounds ?? PREVIEW_LINT_MAX_ROUNDS;
  const used = opts.lintRoundsUsed ?? 0;

  if (!detected.hasNodeModules && detected.hasLockfile) {
    const [cmd, args] = installArgsFor(detected.packageManager);
    ranCommands.push([cmd, ...args]);
    const installRes = runner(cmd, args, { cwd: opts.worktree, timeoutMs });
    if (installRes.timedOut || installRes.code !== 0) {
      return {
        status: 'blocked',
        lintHeader: 'none',
        blockedReason: 'lint',
        reason: installRes.timedOut
          ? `cài dependencies theo lockfile quá ${Math.round(timeoutMs / 60_000)} phút`
          : `cài dependencies theo lockfile thất bại (exit ${installRes.code ?? 'null'})`,
        errors: extractFirstLintErrors(`${installRes.stdout}\n${installRes.stderr}`),
        ranCommands,
      };
    }
  }

  const combinedLogs: string[] = [];
  for (const script of detected.scripts) {
    const [cmd, args] = runScriptArgsFor(detected.packageManager, script);
    // Double safety: ensure --fix is never in args
    const safeArgs = args.filter((a) => a !== '--fix');
    ranCommands.push([cmd, ...safeArgs]);
    const res = runner(cmd, safeArgs, { cwd: opts.worktree, timeoutMs });
    const text = [res.stdout, res.stderr].filter(Boolean).join('\n');
    if (text) combinedLogs.push(text);

    if (res.timedOut) {
      return {
        status: 'blocked',
        lintHeader: 'none',
        blockedReason: 'lint',
        reason: `${cmd} ${safeArgs.join(' ')} quá thời gian ${Math.round(timeoutMs / 60_000)} phút`,
        errors: extractFirstLintErrors(text),
        output: text,
        ranCommands,
      };
    }
    if (res.code !== 0) {
      const errors = extractFirstLintErrors(text);
      if (used + 1 >= maxRounds) {
        return {
          status: 'blocked',
          lintHeader: 'none',
          blockedReason: 'lint',
          reason: `${script} thất bại ${used + 1}/${maxRounds} lần (chạm trần)`,
          errors,
          output: text,
          ranCommands,
        };
      }
      return {
        status: 'fail',
        lintHeader: 'none',
        reason: `${script} trả exit ${res.code ?? 'null'}`,
        errors,
        output: text,
        ranCommands,
      };
    }
  }

  const afterStatus = gitStatus(opts.worktree);
  if (afterStatus === 'ERROR' || hasDirtyDiff(afterStatus)) {
    return {
      status: 'inconclusive',
      lintHeader: 'none',
      reason: 'lint đã làm thay đổi file trong worktree (git diff không rỗng)',
      output: combinedLogs.join('\n'),
      ranCommands,
    };
  }

  return {
    status: 'pass',
    lintHeader: 'pass',
    output: combinedLogs.join('\n'),
    ranCommands,
  };
}
