import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PREVIEW_BUILDER_NAME,
  PREVIEW_BUILD_STALL_MS,
  PREVIEW_SLICE_NAME,
  applyPreviewReap,
  buildPreviewImage,
  buildRunContainerArgs,
  builderContainerName,
  createArchiveContext,
  ensurePreviewBuilder,
  planPreviewReap,
  previewImageTag,
  pruneBuildCacheIfIdle,
  reconcilePreviewContainers,
  rmPreviewContainer,
  runPreviewContainer,
  stalePreviewImagesForTodo,
  type DockerExecResult,
  type DockerPreviewRunner,
  type PreviewImageInfo,
} from '../src/docker-preview.js';
import { parsePreviewConfig, type PreviewProjectConfig } from '../src/preview-config.js';
import { blankPreviewData } from '../src/preview-lifecycle.js';
import {
  PreviewStatsCollector,
  STATS_MAX_SAMPLES,
  STATS_WINDOW_MS,
  computeBuildEtaP50,
  computeTodoDiskDelta,
  readSliceStatus,
  recordBuildDuration,
  warningLevelForRatio,
} from '../src/preview-stats.js';
import type { StackContainer } from '../src/verify.js';

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-docker-preview-'));
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(home, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeConfig(overrides: Record<string, unknown> = {}): PreviewProjectConfig {
  return parsePreviewConfig(
    {
      previewBaseDomain: '10.0.0.5.sslip.io',
      proxyPort: 9543,
      backendNetwork: 'demo_application_default',
      testBackend: 'demo-be',
      ...overrides,
    },
    'sessions[0].preview',
  );
}

describe('docker-preview (AC-01..AC-09, AC-18..AC-20, AC-27)', () => {
  it('AC-01 & AC-02: rejects dirty worktree with 0 builds, archives head-sha & submodules while excluding sensitive/ignored dirs', () => {
    const repo = path.join(home, 'app-repo');
    const subRepo = path.join(home, 'sub-proto');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(subRepo, { recursive: true });

    git(subRepo, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(subRepo, 'proto.ts'), 'export const PROTO = 1;\n');
    fs.writeFileSync(path.join(subRepo, '.gitignore'), 'node_modules/\n.env*\n');
    git(subRepo, ['add', '.']);
    git(subRepo, ['commit', '-m', 'init sub']);

    git(repo, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(repo, 'Dockerfile'), 'FROM node:22-alpine\n');
    fs.writeFileSync(path.join(repo, 'index.js'), 'console.log("ok");\n');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\nevidence/\n*.log\n.env*\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init app']);

    git(repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', subRepo, 'proto']);
    git(repo, ['commit', '-m', 'add submodule']);
    const headSha = git(repo, ['rev-parse', 'HEAD']);

    // Add ignored runtime clutter that must NOT enter git archive context
    fs.mkdirSync(path.join(repo, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'node_modules', 'pkg', 'index.js'), 'ignored');
    fs.mkdirSync(path.join(repo, 'evidence'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'evidence', 'shot.png'), 'png');
    fs.writeFileSync(path.join(repo, 'dev.log'), 'log');
    fs.writeFileSync(path.join(repo, '.env'), 'SECRET=leak');
    fs.writeFileSync(path.join(repo, '.env.local'), 'SECRET=leak2');

    // Ignored clutter inside submodule too
    fs.mkdirSync(path.join(repo, 'proto', 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'proto', 'node_modules', 'x.js'), 'ignored');
    fs.writeFileSync(path.join(repo, 'proto', '.env'), 'SUB_SECRET=leak');

    // Clean worktree archive with submodules: 'archive'
    const ctx = createArchiveContext({ worktree: repo, headSha, submodules: 'archive' });
    expect(ctx.ok).toBe(true);
    if (ctx.ok) {
      try {
        expect(ctx.files).toContain('Dockerfile');
        expect(ctx.files).toContain('index.js');
        expect(ctx.files).toContain('proto/proto.ts');
        expect(ctx.contextDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
        for (const f of ctx.files) {
          expect(f).not.toMatch(/(^|\/)\.git(\/|$)/);
          expect(f).not.toMatch(/(^|\/)node_modules(\/|$)/);
          expect(f).not.toMatch(/(^|\/)evidence(\/|$)/);
          expect(f).not.toMatch(/\.log$/);
          expect(f).not.toMatch(/(^|\/)\.env/);
        }
      } finally {
        ctx.cleanup();
      }
      expect(fs.existsSync(ctx.contextDir)).toBe(false);
    }

    // Dirty worktree is rejected before any git archive / docker build
    fs.writeFileSync(path.join(repo, 'untracked.txt'), 'dirty');
    const dirtyCalls: string[][] = [];
    const spyRunner: DockerPreviewRunner = {
      exec(cmd, args) {
        dirtyCalls.push([cmd, ...args]);
        if (cmd === 'git' && args[0] === 'status') {
          return { ok: true, code: 0, stdout: '?? untracked.txt\n', stderr: '' };
        }
        return { ok: true, code: 0, stdout: '', stderr: '' };
      },
    };
    const dirtyRes = createArchiveContext({ worktree: repo, headSha, runner: spyRunner });
    expect(dirtyRes).toMatchObject({ ok: false, blockedReason: 'preview-config' });
    expect(dirtyCalls).toEqual([['git', 'status', '--porcelain']]);
  });

  it('AC-03 & AC-05: tags intec-preview/<alias>:t<todo>-r<round>-<sha12> and constrains docker-container builder via docker update', async () => {
    const sha = 'abcdef1234567890abcdef1234567890abcdef12';
    expect(previewImageTag('demo-web', 116, 2, sha)).toBe('intec-preview/demo-web:t116-r2-abcdef123456');

    const execCalls: string[][] = [];
    const runner: DockerPreviewRunner = {
      exec(cmd, args) {
        execCalls.push([cmd, ...args]);
        if (args[0] === 'buildx' && args[1] === 'inspect') {
          return { ok: false, code: 1, stdout: '', stderr: 'no builder' };
        }
        if (args[0] === 'image' && args[1] === 'inspect') {
          return { ok: true, code: 0, stdout: 'sha256:9999\n', stderr: '' };
        }
        return { ok: true, code: 0, stdout: '', stderr: '' };
      },
    };

    const ensured = ensurePreviewBuilder({ cpu: 2, memoryGb: 3, runner });
    expect(ensured).toEqual({ ok: true });
    expect(execCalls).toContainEqual([
      'docker', 'buildx', 'create',
      '--name', PREVIEW_BUILDER_NAME,
      '--driver', 'docker-container',
      '--driver-opt', `cgroup-parent=${PREVIEW_SLICE_NAME}`,
      '--bootstrap',
    ]);
    expect(execCalls).toContainEqual([
      'docker', 'update',
      '--cpus', '2',
      '--memory', '3g',
      '--memory-swap', '3g',
      builderContainerName(PREVIEW_BUILDER_NAME),
    ]);

    const contextDir = path.join(home, 'ctx');
    fs.mkdirSync(contextDir, { recursive: true });
    fs.writeFileSync(path.join(contextDir, 'Dockerfile'), 'FROM node:22-alpine\n');

    execCalls.length = 0;
    const cfg = makeConfig({
      buildArgsPublic: ['NEXT_PUBLIC_APP_URL'],
      build: { cpu: 2, memoryGb: 3 },
    });
    const built = await buildPreviewImage({
      home,
      projectAlias: 'demo-web',
      todoId: 116,
      round: 2,
      headSha: sha,
      contextDir,
      config: cfg,
      publicArgValues: { NEXT_PUBLIC_APP_URL: 'https://demo.example', DB_SECRET: 'must-not-appear' },
      runner,
    });
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.imageTag).toBe('intec-preview/demo-web:t116-r2-abcdef123456');
      expect(built.imageDigest).toBe('sha256:9999');
    }
    const buildCall = execCalls.find((c) => c[1] === 'buildx' && c[2] === 'build');
    expect(buildCall).toBeTruthy();
    expect(buildCall).toContain('--builder');
    expect(buildCall).toContain(PREVIEW_BUILDER_NAME);
    expect(buildCall).toContain('--cgroup-parent');
    expect(buildCall).toContain(PREVIEW_SLICE_NAME);
    expect(buildCall).toContain('--load');
    expect(buildCall).not.toContain('--cpu-quota');
    expect(buildCall?.join(' ')).toContain('NEXT_PUBLIC_APP_URL=https://demo.example');
    expect(buildCall?.join(' ')).not.toContain('must-not-appear');
    expect(buildCall?.join(' ')).not.toContain('DB_SECRET');
  });

  it('AC-06 & AC-07: detects 10m build stall via fake clock and blocks non-public build-args', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));

    const contextDir = path.join(home, 'ctx');
    fs.mkdirSync(contextDir, { recursive: true });
    fs.writeFileSync(path.join(contextDir, 'Dockerfile'), 'FROM node:22-alpine\n');

    const signals: string[] = [];
    let resolveWait!: (r: DockerExecResult) => void;

    const runner: DockerPreviewRunner = {
      exec() {
        return { ok: true, code: 0, stdout: '', stderr: '' };
      },
      spawnBuild(_cmd, _args, opts) {
        opts.onOutput?.('Step 1/5 : FROM node:22-alpine\n');
        return {
          pid: 424242,
          wait: () => new Promise<DockerExecResult>((resolve) => {
            resolveWait = resolve;
          }),
          kill(signal = 'SIGTERM') {
            signals.push(signal);
            resolveWait({ ok: false, code: 143, stdout: '', stderr: 'terminated' });
          },
        };
      },
    };

    const cfg = makeConfig({ previewTimeoutMin: 40 });
    const buildPromise = buildPreviewImage({
      home,
      projectAlias: 'demo-web',
      todoId: 116,
      round: 1,
      headSha: 'abc123def4567890',
      contextDir,
      config: cfg,
      runner,
      now: () => Date.now(),
      stallTimeoutMs: PREVIEW_BUILD_STALL_MS,
    });

    await vi.advanceTimersByTimeAsync(PREVIEW_BUILD_STALL_MS + 2_000);
    const stalledRes = await buildPromise;
    expect(stalledRes.ok).toBe(false);
    if (!stalledRes.ok) {
      expect(stalledRes.stalled).toBe(true);
      expect(stalledRes.blockedReason).toBe('infrastructure');
    }
    expect(signals).toContain('SIGTERM');

    // Non-public build arg in config.buildArgsPublic is refused with preview-config
    const badCfg = { ...makeConfig(), buildArgsPublic: ['SECRET_TOKEN'] };
    const badArgRes = await buildPreviewImage({
      home,
      projectAlias: 'demo-web',
      todoId: 116,
      round: 1,
      headSha: 'abc123def4567890',
      contextDir,
      config: badCfg,
      runner: { exec: () => ({ ok: true, code: 0, stdout: '', stderr: '' }) },
    });
    expect(badArgRes).toMatchObject({ ok: false, blockedReason: 'preview-config' });
  });

  it('AC-08 & AC-09: buildRunContainerArgs applies full hardening + 4 labels and forbids -p, -v, --privileged, --network host', () => {
    const envFile = path.join(home, 'app.env');
    fs.writeFileSync(envFile, 'PORT=3000\n', { mode: 0o600 });
    fs.chmodSync(envFile, 0o600);

    const cfg = makeConfig({
      envFile,
      backendNetwork: 'demo_application_default',
      run: { cpu: 1.5, memoryGb: 2, pidsLimit: 256, nofile: 4096, user: '1000:1000', tmpfs: ['/tmp'] },
    });

    const args = buildRunContainerArgs({
      home,
      projectAlias: 'demo-web',
      todoId: 116,
      round: 2,
      imageTag: 'intec-preview/demo-web:t116-r2-abc123def456',
      imageDigest: 'sha256:deadbeef',
      config: cfg,
    });

    const joined = args.join(' ');
    expect(joined).toContain('--cap-drop ALL');
    expect(joined).toContain('--security-opt no-new-privileges');
    expect(joined).toContain('--read-only');
    expect(joined).toContain('--tmpfs /tmp:rw,noexec,nosuid,size=256m');
    expect(joined).toContain('--user 1000:1000');
    expect(joined).toContain('--pids-limit 256');
    expect(joined).toContain('--ulimit nofile=4096:4096');
    expect(joined).toContain(`--env-file ${envFile}`);
    expect(joined).toContain(`--cgroup-parent ${PREVIEW_SLICE_NAME}`);
    expect(joined).toContain('--network demo_application_default');
    expect(joined).toContain('--label intec.preview=1');
    expect(joined).toContain('--label intec.todo=116');
    expect(joined).toContain('--label intec.round=2');
    expect(joined).toContain('--label intec.image_digest=sha256:deadbeef');

    // Prohibited flags
    expect(args).not.toContain('--privileged');
    expect(args).not.toContain('-p');
    expect(args).not.toContain('--publish');
    expect(args).not.toContain('-v');
    expect(args).not.toContain('--volume');
    expect(joined).not.toContain('--network host');

    // Permissive env-file 0644 fails runPreviewContainer with preview-config and 0 docker calls
    fs.chmodSync(envFile, 0o644);
    let dockerRan = false;
    const res = runPreviewContainer({
      home,
      projectAlias: 'demo-web',
      todoId: 116,
      round: 2,
      imageTag: 'intec-preview/demo-web:t116-r2-abc123def456',
      imageDigest: 'sha256:deadbeef',
      config: cfg,
      runner: {
        exec() {
          dockerRan = true;
          return { ok: true, code: 0, stdout: '', stderr: '' };
        },
      },
    });
    expect(res).toMatchObject({ ok: false, blockedReason: 'preview-config' });
    expect(dockerRan).toBe(false);
  });

  it('AC-18, AC-19, AC-20: rm -f before round+1, keeps current+previous images, targeted idempotent reap, 3-branch reconcile', () => {
    const calls: string[][] = [];
    const envFile = path.join(home, 'app.env');
    fs.writeFileSync(envFile, 'PORT=3000\n', { mode: 0o600 });
    fs.chmodSync(envFile, 0o600);
    const cfg = makeConfig({ envFile });

    const runner: DockerPreviewRunner = {
      exec(cmd, args) {
        calls.push([cmd, ...args]);
        return { ok: true, code: 0, stdout: 'cid-new\n', stderr: '' };
      },
    };

    // AC-20: rm -f round 2 container before running round 3
    rmPreviewContainer('intec-preview-demo-web-t116-r2', runner);
    runPreviewContainer({
      home,
      projectAlias: 'demo-web',
      todoId: 116,
      round: 3,
      imageTag: 'intec-preview/demo-web:t116-r3-sha123456789',
      imageDigest: 'sha256:r3',
      config: cfg,
      runner,
    });
    const rmIdx = calls.findIndex((c) => c[1] === 'rm' && c[2] === '-f' && c[3] === 'intec-preview-demo-web-t116-r2');
    const runIdx = calls.findIndex((c) => c[1] === 'run');
    expect(rmIdx).toBeGreaterThanOrEqual(0);
    expect(runIdx).toBeGreaterThan(rmIdx);

    // Keep round 3 and round 2 images; mark round 1 stale
    const images: PreviewImageInfo[] = [1, 2, 3].map((round) => ({
      id: `img-${round}`,
      tag: `intec-preview/demo-web:t116-r${round}-sha`,
      labels: { 'intec.preview': '1', 'intec.todo': '116', 'intec.round': String(round) },
      sizeBytes: 100_000_000,
    }));
    const stale = stalePreviewImagesForTodo(images, 116, 3);
    expect(stale.map((s) => s.id)).toEqual(['img-1']);

    // AC-18: Reap A (rounds 1 & 2) without touching B, QA, or unlabeled container; idempotent on 2nd reap
    const containers: StackContainer[] = [
      { id: 'a1', name: 'intec-preview-demo-t10-r1', image: 'img-a1', state: 'exited', status: 'Exited', createdAt: '', labels: { 'intec.preview': '1', 'intec.todo': '10', 'intec.round': '1' } },
      { id: 'a2', name: 'intec-preview-demo-t10-r2', image: 'img-a2', state: 'running', status: 'Up', createdAt: '', labels: { 'intec.preview': '1', 'intec.todo': '10', 'intec.round': '2' } },
      { id: 'b1', name: 'intec-preview-demo-t20-r1', image: 'img-b1', state: 'running', status: 'Up', createdAt: '', labels: { 'intec.preview': '1', 'intec.todo': '20', 'intec.round': '1' } },
      { id: 'qa1', name: 'qa-be-1', image: 'img-qa', state: 'running', status: 'Up', createdAt: '', labels: { 'intec.qa': '1', 'intec.todo': '30' } },
      { id: 'u1', name: 'postgres-unlabeled', image: 'postgres:16', state: 'running', status: 'Up', createdAt: '', labels: {} },
    ];
    const planA = planPreviewReap({
      containers,
      todoState: () => 'work-done',
      targetTodoId: 10,
    });
    expect(planA.map((p) => p.container.name)).toEqual(['intec-preview-demo-t10-r1', 'intec-preview-demo-t10-r2']);

    const reapCalls: string[][] = [];
    const reapRunner: DockerPreviewRunner = {
      exec(_cmd, args) {
        reapCalls.push(args);
        if (args[0] === 'rm' && reapCalls.filter((c) => c[2] === args[2]).length > 1) {
          return { ok: false, code: 1, stdout: '', stderr: 'No such container' };
        }
        return { ok: true, code: 0, stdout: '', stderr: '' };
      },
    };
    const res1 = applyPreviewReap(planA, reapRunner);
    expect(res1.reaped).toEqual(['intec-preview-demo-t10-r1', 'intec-preview-demo-t10-r2']);
    expect(res1.failed).toEqual([]);
    // Unlabeled container explicitly skipped if somehow passed
    const resWithUnlabeled = applyPreviewReap(
      [...planA, { container: containers[4], todoId: null, round: null, reasons: ['test'] }],
      reapRunner,
    );
    expect(resWithUnlabeled.skippedUnlabeled).toEqual(['postgres-unlabeled']);
    expect(resWithUnlabeled.failed).toEqual([]);

    // AC-19: 3-branch reconcile (adopt active / remove ended / ignore unlabeled + flag reconcileBlocked)
    const reconcilePsOut = [
      JSON.stringify({ ID: 'c10', Names: 'prev-10', Image: 'img-10', State: 'running', Status: 'Up', CreatedAt: '', Labels: 'intec.preview=1,intec.todo=10,intec.round=2' }),
      JSON.stringify({ ID: 'c11', Names: 'prev-11', Image: 'img-11', State: 'running', Status: 'Up', CreatedAt: '', Labels: 'intec.preview=1,intec.todo=11,intec.round=1' }),
      JSON.stringify({ ID: 'c12', Names: 'prev-12', Image: 'img-12', State: 'running', Status: 'Up', CreatedAt: '', Labels: 'intec.preview=1,intec.todo=12,intec.round=5' }),
      JSON.stringify({ ID: 'c99', Names: 'other-service', Image: 'nginx', State: 'running', Status: 'Up', CreatedAt: '', Labels: 'app=other' }),
    ].join('\n');
    const reconcileImgOut = [
      JSON.stringify({ ID: 'img11', Repository: 'intec-preview/demo', Tag: 't11-r1-abc', Labels: 'intec.preview=1,intec.todo=11,intec.round=1', Size: 100 }),
    ].join('\n');
    const recCalls: string[][] = [];
    const recLogs: string[] = [];
    const recRunner: DockerPreviewRunner = {
      exec(_cmd, args) {
        recCalls.push(args);
        if (args[0] === 'ps') return { ok: true, code: 0, stdout: reconcilePsOut, stderr: '' };
        if (args[0] === 'images') return { ok: true, code: 0, stdout: reconcileImgOut, stderr: '' };
        return { ok: true, code: 0, stdout: '', stderr: '' };
      },
    };
    const outcome = reconcilePreviewContainers({
      items: [
        { id: 10, state: 'work-done', preview: { ...blankPreviewData(), phase: 'testing', round: 2 } },
        { id: 11, state: 'cancelled', preview: { ...blankPreviewData(), phase: 'ready', round: 1 } },
        { id: 12, state: 'work-done', preview: { ...blankPreviewData(), phase: 'building', round: 1 } },
      ],
      runner: recRunner,
      log: (l) => recLogs.push(l),
    });
    expect(outcome.adopted).toEqual([10]);
    expect(outcome.cleaned).toEqual([11]);
    expect(outcome.ignoredUnlabeled).toEqual(['other-service']);
    expect(outcome.reconcileBlocked).toHaveLength(1);
    expect(outcome.reconcileBlocked[0].todoId).toBe(12);
    // Ended container & image removed; active & mismatch & unlabeled NOT removed
    expect(recCalls).toContainEqual(['rm', '-f', 'c11']);
    expect(recCalls).toContainEqual(['rmi', '-f', 'intec-preview/demo:t11-r1-abc']);
    expect(recCalls.some((c) => c[0] === 'rm' && (c[2] === 'c12' || c[2] === 'c99'))).toBe(false);
    expect(recLogs.some((l) => l.includes('other-service'))).toBe(true);

    // AC-29 helper: conditional build cache prune only when idle
    expect(pruneBuildCacheIfIdle({ isBuildOrVerifyActive: true, runner })).toEqual({
      pruned: false,
      reason: 'active-build-or-verify',
    });
    const pruneCalls: string[][] = [];
    expect(
      pruneBuildCacheIfIdle({
        isBuildOrVerifyActive: false,
        runner: {
          exec(_cmd, args) {
            pruneCalls.push(args);
            return { ok: true, code: 0, stdout: '', stderr: '' };
          },
        },
      }),
    ).toEqual({ pruned: true });
    expect(pruneCalls).toEqual([['builder', 'prune', '-f']]);
  });

  it('AC-27: PreviewStatsCollector maintains 15s/10m ring, handles dead container null, computes diskDelta, 75%/90% warn, and build ETA p50', () => {
    const collector = new PreviewStatsCollector();
    const t0 = 1_700_000_000_000;

    // 45 samples spaced 15s apart -> window is 10m (40 samples max)
    for (let i = 0; i < 45; i++) {
      const at = t0 + i * 15_000;
      collector.recordSample(
        116,
        'intec-preview-demo-t116-r1',
        {
          at,
          cpuPct: i === 44 ? 60 : 40 + (i % 10),
          memoryBytes: i === 44 ? 1_550_000_000 : 1_000_000_000, // 77.5% of 2GB on last
          memoryLimitBytes: 2_000_000_000,
          diskDeltaBytes: computeTodoDiskDelta(25_000_000, 400_000_000),
        },
        at,
      );
    }
    const lastNow = t0 + 44 * 15_000;
    const summary75 = collector.getSummary(116, lastNow);
    expect(summary75?.alive).toBe(true);
    expect(summary75?.latest?.diskDeltaBytes).toBe(425_000_000);
    expect(summary75?.warnLevel).toBe('warn75');

    // Push a 92% memory sample -> warn90
    const tNext = lastNow + 15_000;
    collector.recordSample(
      116,
      'intec-preview-demo-t116-r1',
      {
        at: tNext,
        cpuPct: 80,
        memoryBytes: 1_840_000_000,
        memoryLimitBytes: 2_000_000_000,
        diskDeltaBytes: computeTodoDiskDelta(30_000_000, 400_000_000),
      },
      tNext,
    );
    expect(collector.getSummary(116, tNext)?.warnLevel).toBe('warn90');
    expect(collector.getSummary(116, tNext)?.max10m?.memoryBytes).toBe(1_840_000_000);
    expect(STATS_MAX_SAMPLES).toBe(40);
    expect(STATS_WINDOW_MS).toBe(600_000);

    // Dead container -> latest: null, alive: false, no error
    collector.recordSample(116, 'intec-preview-demo-t116-r1', null, tNext + 15_000);
    const dead = collector.getSummary(116, tNext + 15_000);
    expect(dead?.alive).toBe(false);
    expect(dead?.latest).toBeNull();

    // Threshold helper & slice status degraded when non-systemd
    expect(warningLevelForRatio(0.74)).toBe('ok');
    expect(warningLevelForRatio(0.75)).toBe('warn75');
    expect(warningLevelForRatio(0.9)).toBe('warn90');
    expect(readSliceStatus({ cgroupDriver: 'cgroupfs' }).status).toBe('none');

    // Build ETA p50: 0 -> null, 4 -> null, 5 -> median, 25 -> median of last 20
    expect(computeBuildEtaP50(home, 'demo-web')).toBeNull();
    for (const dur of [100, 300, 200, 400]) {
      recordBuildDuration(home, { project: 'demo-web', todoId: 1, round: 1, durationSec: dur, finishedAt: '2026-12-10T00:00:00Z' });
    }
    expect(computeBuildEtaP50(home, 'demo-web')).toBeNull();

    recordBuildDuration(home, { project: 'demo-web', todoId: 1, round: 1, durationSec: 500, finishedAt: '2026-12-10T00:01:00Z' });
    expect(computeBuildEtaP50(home, 'demo-web')).toBe(300);

    // Add 20 more samples (10..200 step 10) -> last 20 are [10,20,...,200], median = (100+110)/2 = 105
    for (let i = 1; i <= 20; i++) {
      recordBuildDuration(home, { project: 'demo-web', todoId: 2, round: 1, durationSec: i * 10, finishedAt: '2026-12-10T00:02:00Z' });
    }
    expect(computeBuildEtaP50(home, 'demo-web')).toBe(105);
  });
});
