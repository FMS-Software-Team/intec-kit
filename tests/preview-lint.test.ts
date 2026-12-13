import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PREVIEW_LINT_MAX_ROUNDS,
  PREVIEW_LINT_TIMEOUT_MS,
  detectRepoLintScripts,
  runPreviewLintGate,
  type LintCommandRunner,
} from '../src/preview-lint.js';

let worktree: string;

beforeEach(() => {
  worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-preview-lint-'));
});

afterEach(() => {
  fs.rmSync(worktree, { recursive: true, force: true });
});

function writePkg(scripts: Record<string, string>, lockfile?: 'pnpm-lock.yaml' | 'yarn.lock' | 'package-lock.json', withNodeModules = true): void {
  fs.writeFileSync(path.join(worktree, 'package.json'), JSON.stringify({ name: 'sample-app', scripts }));
  if (lockfile) fs.writeFileSync(path.join(worktree, lockfile), 'lockfile-content\n');
  if (withNodeModules) fs.mkdirSync(path.join(worktree, 'node_modules'), { recursive: true });
}

describe('preview-lint (AC-42 & AC-43)', () => {
  it('AC-42(a): installs deps via lockfile when node_modules is missing, and runs lint & typecheck without --fix', () => {
    writePkg({ lint: 'eslint .', typecheck: 'tsc --noEmit' }, 'pnpm-lock.yaml', false);
    const calls: { cmd: string; args: string[]; timeoutMs: number }[] = [];
    const runner: LintCommandRunner = (cmd, args, opts) => {
      calls.push({ cmd, args, timeoutMs: opts.timeoutMs });
      return { code: 0, stdout: 'ok', stderr: '', timedOut: false };
    };

    const res = runPreviewLintGate({
      worktree,
      runner,
      gitStatus: () => '',
    });

    expect(res.status).toBe('pass');
    expect(res.lintHeader).toBe('pass');
    expect(calls).toHaveLength(3);
    expect(calls[0]).toMatchObject({ cmd: 'pnpm', args: ['install', '--frozen-lockfile'], timeoutMs: PREVIEW_LINT_TIMEOUT_MS });
    expect(calls[1]).toMatchObject({ cmd: 'pnpm', args: ['run', 'lint'] });
    expect(calls[2]).toMatchObject({ cmd: 'pnpm', args: ['run', 'typecheck'] });
    for (const c of calls) {
      expect(c.args).not.toContain('--fix');
    }

    // Detects npm / yarn lockfiles too
    fs.rmSync(path.join(worktree, 'pnpm-lock.yaml'));
    fs.writeFileSync(path.join(worktree, 'yarn.lock'), '');
    expect(detectRepoLintScripts(worktree).packageManager).toBe('yarn');
    fs.rmSync(path.join(worktree, 'yarn.lock'));
    fs.writeFileSync(path.join(worktree, 'package-lock.json'), '');
    expect(detectRepoLintScripts(worktree).packageManager).toBe('npm');
  });

  it('AC-42(b): transitions to inconclusive when lint mutates worktree (dirty git diff)', () => {
    writePkg({ lint: 'eslint .' }, 'package-lock.json', true);

    const res = runPreviewLintGate({
      worktree,
      runner: () => ({ code: 0, stdout: 'formatted 1 file', stderr: '', timedOut: false }),
      gitStatus: () => ' M src/index.ts\n',
    });

    expect(res.status).toBe('inconclusive');
    expect(res.lintHeader).toBe('none');
    expect(res.reason).toMatch(/git diff/);
  });

  it('AC-42(c): skips lint gate with lint: none when repo defines neither lint nor typecheck', () => {
    writePkg({ build: 'next build', test: 'vitest run' }, 'pnpm-lock.yaml', false);
    let ran = 0;

    const res = runPreviewLintGate({
      worktree,
      runner: () => {
        ran++;
        return { code: 0, stdout: '', stderr: '', timedOut: false };
      },
      gitStatus: () => '',
    });

    expect(res.status).toBe('none');
    expect(res.lintHeader).toBe('none');
    expect(res.ranCommands).toEqual([]);
    expect(ran).toBe(0);
  });

  it('AC-43(a): extracts first N errors on lint failure and blocks after 5 failed rounds', () => {
    writePkg({ lint: 'eslint .', typecheck: 'tsc --noEmit' }, 'package-lock.json', true);
    const failingRunner: LintCommandRunner = (_cmd, args) => {
      if (args.includes('lint')) {
        return {
          code: 1,
          stdout: [
            'src/a.ts:10:5 error TS2322: Type string is not assignable to number',
            'src/b.ts:22:1 error Unexpected any',
            'info: checked 42 files',
          ].join('\n'),
          stderr: '',
          timedOut: false,
        };
      }
      return { code: 0, stdout: '', stderr: '', timedOut: false };
    };

    const failRound1 = runPreviewLintGate({
      worktree,
      lintRoundsUsed: 0,
      runner: failingRunner,
      gitStatus: () => '',
    });
    expect(failRound1.status).toBe('fail');
    expect(failRound1.errors?.length).toBe(2);
    expect(failRound1.errors?.[0]).toContain('TS2322');
    expect(failRound1.ranCommands).toEqual([['npm', 'run', 'lint']]);

    expect(PREVIEW_LINT_MAX_ROUNDS).toBe(5);
    const failRound5 = runPreviewLintGate({
      worktree,
      lintRoundsUsed: 4,
      runner: failingRunner,
      gitStatus: () => '',
    });
    expect(failRound5.status).toBe('blocked');
    expect(failRound5.blockedReason).toBe('lint');
  });

  it('AC-43(b): lint timeout (> 10m) stops and produces blocked · lint (not infrastructure)', () => {
    expect(PREVIEW_LINT_TIMEOUT_MS).toBe(10 * 60_000);
    writePkg({ lint: 'eslint .' }, 'package-lock.json', true);

    const res = runPreviewLintGate({
      worktree,
      runner: () => ({
        code: null,
        stdout: '',
        stderr: 'Command timed out after 600000ms',
        timedOut: true,
      }),
      gitStatus: () => '',
    });

    expect(res.status).toBe('blocked');
    expect(res.blockedReason).toBe('lint');
  });
});
