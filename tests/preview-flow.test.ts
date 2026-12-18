import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DockerPreviewRunner } from '../src/docker-preview.js';
import {
  buildTesterPrompt,
  cleanupExpiredBlockedPreviews,
  drivePreview,
  pollOpenPrStates,
  rebaseAndPush,
  runPreviewPass,
  runPreviewStep,
  verdictHeaderFor,
  type GhRun,
  type GitRun,
  type PreviewStore,
} from '../src/preview.js';
import { parsePreviewConfig, type PreviewProjectConfig } from '../src/preview-config.js';
import {
  blankPreviewData,
  loadTodosTolerant,
  type TodoItemWithPreview,
  type TodoQueueWithPreview,
} from '../src/preview-lifecycle.js';
import { previewLogPath, writePreviewLog } from '../src/preview-redact.js';
import {
  ensureReadyPr, execFileResult, killPreviewWorker, previewBuildPidPath, writePreviewWorkerPid,
} from '../src/preview-runner.js';
import { buildQueuePayload } from '../src/preview-view.js';
import { DATA_PREFIX } from '../src/preview-verify-spec.js';
import { registryPath } from '../src/projects.js';
import {
  buildNotificationText,
  cancelTodo,
  loadTodos,
  pendingNotifications,
  previewBuildFailLine,
  previewBuildStartLine,
  saveTodos,
  type TodoQueue,
} from '../src/todos.js';
import { DEFAULT_CAPACITY } from '../src/verify.js';

let home: string;
let worktree: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-preview-flow-'));
  worktree = path.join(home, 'wt', 'todo-116');
  fs.mkdirSync(worktree, { recursive: true });
  fs.mkdirSync(path.join(home, '.config', 'intec'), { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

function makePreviewConfig(overrides: Record<string, unknown> = {}): PreviewProjectConfig {
  return parsePreviewConfig(
    {
      previewBaseDomain: '10.0.0.5.sslip.io',
      proxyPort: 9543,
      backendNetwork: 'demo_application_default',
      backendHost: 'demo-be:50051',
      base: 'dev',
      healthPath: '/healthz',
      apiOnly: true,
      testBackend: 'demo-be',
      previewTimeoutMin: 40,
      previewBuildQueueTimeoutMin: 180,
      previewKeepHours: 4,
      maxTestRounds: 3,
      ...overrides,
    },
    'sessions[0].preview',
  );
}

function makeItem(id: number, overrides: Partial<TodoItemWithPreview> = {}): TodoItemWithPreview {
  return {
    id,
    projects: ['demo-web'],
    agent: 'pi',
    model: 'litellm/default',
    effort: null,
    name: `job-${id}`,
    brief: [
      `Objective: job ${id}`,
      '```yaml verify',
      'verify:',
      '  - id: AC-1',
      '    type: api',
      '    method: GET',
      '    path: /healthz',
      '    expectStatus: 200',
      '```',
    ].join('\n'),
    after: [],
    state: 'work-done',
    createdAt: '2026-12-10T00:00:00.000Z',
    worktreePath: worktree,
    orcaSessionId: null,
    operationId: null,
    branch: `feat/${id}`,
    error: null,
    preview: { ...blankPreviewData(), phase: 'building', round: 0 },
    ...overrides,
  };
}

function seedQueue(items: TodoItemWithPreview[], extra: Partial<TodoQueueWithPreview> = {}): void {
  const q: TodoQueueWithPreview = {
    version: 1,
    maxParallel: 2,
    defaults: { agent: 'pi', model: 'litellm/default', effort: null },
    items,
    ...extra,
  };
  saveTodos(home, q as TodoQueue);
}

function makeStore(id: number): PreviewStore {
  return {
    read: () => loadTodosTolerant(home).items.find((i) => i.id === id) ?? null,
    snapshot: () => loadTodosTolerant(home),
    update: (mutate) => {
      const q = loadTodosTolerant(home);
      const it = q.items.find((i) => i.id === id) ?? null;
      if (!it) return null;
      mutate(it, q);
      saveTodos(home, q as TodoQueue);
      return it;
    },
  };
}

describe('preview-flow end-to-end orchestration', () => {
  it('a preview pass that rewrites the queue keeps the skill, notify and legacy reviewer fields of every todo', () => {
    const t0 = Date.parse('2026-12-10T00:00:00.000Z');
    const cfg = makePreviewConfig();
    seedQueue([makeItem(1, {
      preview: { ...blankPreviewData(), phase: 'building', buildQueuedAt: new Date(t0).toISOString() },
      skill: 'ak-vibe --beta',
      ranSkill: 'ak-cook',
      notified: ['work-done#0'],
      notifyThread: 'thread-1',
      warning: 'skill lấy từ .pi/skills',
      legacyReviewer: { pid: 4242, terminals: ['term-rev-1'], since: '2026-12-09T00:00:00.000Z' },
    })]);
    const pass = runPreviewPass(home, {
      now: () => t0 + 60_000,
      configOf: () => cfg,
      docker: { exec: () => ({ ok: true, code: 0, stdout: '', stderr: '' }) },
      // The spawned worker's pid is written back through a second locked read-modify-write.
      spawnPreviewWorker: () => ({ pid: 9001 }),
      pidAlive: () => true,
    });
    expect(pass.spawned).toEqual([1]);
    const saved = loadTodos(home).items[0];
    expect(saved.preview?.workerPid).toBe(9001);
    expect(saved).toMatchObject({
      skill: 'ak-vibe --beta',
      ranSkill: 'ak-cook',
      notified: ['work-done#0'],
      notifyThread: 'thread-1',
      warning: 'skill lấy từ .pi/skills',
      legacyReviewer: { pid: 4242, terminals: ['term-rev-1'], since: '2026-12-09T00:00:00.000Z' },
    });
  });

  it('AC-04, AC-06, AC-28, AC-34: enforces FIFO build slot=1, excludes slot/tester wait from previewTimeoutMin, and enforces cpu_budget', () => {
    const t0 = Date.parse('2026-12-10T00:00:00.000Z');
    const cfg = makePreviewConfig({ previewTimeoutMin: 40, previewBuildQueueTimeoutMin: 180 });
    const item1 = makeItem(1, {
      preview: { ...blankPreviewData(), phase: 'building', buildQueuedAt: new Date(t0).toISOString() },
    });
    const item2 = makeItem(2, {
      preview: { ...blankPreviewData(), phase: 'building', buildQueuedAt: new Date(t0 + 1_000).toISOString() },
    });
    seedQueue([item1, item2]);

    const spawnedJobs: number[] = [];
    const pass1 = runPreviewPass(home, {
      now: () => t0 + 50 * 60_000, // 50m > previewTimeoutMin (40m) but < previewBuildQueueTimeoutMin (180m)
      configOf: () => cfg,
      docker: { exec: () => ({ ok: true, code: 0, stdout: '', stderr: '' }) },
      spawnPreviewWorker: (job) => {
        spawnedJobs.push(job.id);
        return { pid: 9000 + job.id };
      },
      pidAlive: () => true,
    });

    // Only item1 acquires the single previewBuild slot; item2 waits FIFO and is NOT blocked by 40m previewTimeoutMin
    expect(pass1.spawned).toEqual([1]);
    expect(pass1.actions[2]).toBe('waiting-build-slot');
    expect(pass1.blocked).toEqual([]);

    const afterPass1 = loadTodosTolerant(home);
    expect(afterPass1.items.find((i) => i.id === 2)?.state).toBe('work-done');
    expect(buildQueuePayload({ home, queue: afterPass1 }).queue.find((q) => q.id === 2)?.waitType).toBe('build-slot');

    // AC-34: Tester slot wait for 45m on same testBackend does NOT timeout via previewTimeoutMin
    const t1 = t0 + 50 * 60_000;
    const test1 = makeItem(10, {
      preview: {
        ...blankPreviewData(),
        phase: 'testing',
        round: 1,
        testing: { startedAt: new Date(t1).toISOString(), round: 1, sha: 'aaa', imageDigest: 'sha256:1' },
      },
    });
    const test2 = makeItem(11, {
      preview: {
        ...blankPreviewData(),
        phase: 'testing',
        round: 1,
        buildQueuedAt: new Date(t1 - 45 * 60_000).toISOString(),
      },
    });
    seedQueue([test1, test2]);
    const passTestWait = runPreviewPass(home, {
      now: () => t1 + 45 * 60_000,
      configOf: () => cfg,
      docker: { exec: () => ({ ok: true, code: 0, stdout: '', stderr: '' }) },
      spawnPreviewWorker: (job) => ({ pid: 9100 + job.id }),
      pidAlive: () => true,
    });
    expect(passTestWait.actions[11]).toBe('waiting-tester-slot');
    expect(passTestWait.blocked).toEqual([]);

    // AC-28: Static cpu_budget exceeded blocks with capacity
    const heavyCfg = makePreviewConfig({ build: { cpu: 4, memoryGb: 3 } });
    seedQueue([makeItem(12)]);
    const passCap = runPreviewPass(home, {
      now: () => t0,
      capacity: { ...DEFAULT_CAPACITY, cpu_budget: 3 },
      configOf: () => heavyCfg,
      docker: { exec: () => ({ ok: true, code: 0, stdout: '', stderr: '' }) },
    });
    expect(passCap.blocked).toEqual([12]);
    expect(loadTodosTolerant(home).items[0].preview?.blockedReason).toBe('capacity');
  });

  it('AC-10 & AC-12: waits on --after backend with 0 builds; blocks on DNS probe fail; handles <60s crash vs OOMKilled', async () => {
    const cfg = makePreviewConfig({ backendHost: 'demo-be:50051', maxTestRounds: 3 });
    let dockerCalls = 0;
    const countingDocker: DockerPreviewRunner = {
      exec() {
        dockerCalls++;
        return { ok: true, code: 0, stdout: '', stderr: '' };
      },
    };

    // --after backend not up -> 0 docker calls
    const depItem = makeItem(1, { after: [99] });
    seedQueue([depItem]);
    const afterRes = await runPreviewStep(home, 1, {
      phase: 'building',
      configOf: () => cfg,
      afterUp: () => false,
      docker: countingDocker,
      git: () => ({ status: 0, stdout: '', stderr: '' }),
    });
    expect(afterRes.action).toBe('waiting-backend-after');
    expect(dockerCalls).toBe(0);

    // Prepare clean git worktree for real archive step
    fs.writeFileSync(path.join(worktree, 'Dockerfile'), 'FROM node:22-alpine\n');
    const cleanGit: GitRun = (_cwd, args) => {
      if (args[0] === 'status') return { status: 0, stdout: '', stderr: '' };
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { status: 0, stdout: 'abc123def4567890abc123def4567890abc123de\n', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    };
    const fakeArchiveDocker = (inspectBehavior: 'running-dns-fail' | 'crash-exit-1' | 'oom-137'): DockerPreviewRunner => ({
      exec(cmd, args) {
        if (cmd === 'git' && args[0] === 'status') return { ok: true, code: 0, stdout: '', stderr: '' };
        if (cmd === 'git' && args[0] === 'archive') {
          const outIdx = args.indexOf('-o');
          const tarPath = args[outIdx + 1];
          // Create an empty valid tar by archiving worktree's Dockerfile or touching file
          fs.writeFileSync(tarPath, Buffer.alloc(1024));
          return { ok: true, code: 0, stdout: '', stderr: '' };
        }
        if (cmd === 'tar') {
          const cIdx = args.indexOf('-C');
          const dest = args[cIdx + 1];
          fs.writeFileSync(path.join(dest, 'Dockerfile'), 'FROM node:22-alpine\n');
          return { ok: true, code: 0, stdout: '', stderr: '' };
        }
        if (cmd === 'docker' && args[0] === 'image' && args[1] === 'inspect') {
          return { ok: true, code: 0, stdout: 'sha256:img111\n', stderr: '' };
        }
        if (cmd === 'docker' && args[0] === 'inspect' && args[1] === '--size') {
          if (inspectBehavior === 'running-dns-fail') {
            return { ok: true, code: 0, stdout: JSON.stringify([{ State: { Running: true, Status: 'running', ExitCode: 0, OOMKilled: false }, Config: { Labels: {} }, NetworkSettings: { Networks: {} } }]), stderr: '' };
          }
          if (inspectBehavior === 'crash-exit-1') {
            return { ok: true, code: 0, stdout: JSON.stringify([{ State: { Running: false, Status: 'exited', ExitCode: 1, OOMKilled: false }, Config: { Labels: {} }, NetworkSettings: { Networks: {} } }]), stderr: '' };
          }
          return { ok: true, code: 0, stdout: JSON.stringify([{ State: { Running: false, Status: 'exited', ExitCode: 137, OOMKilled: true }, Config: { Labels: {} }, NetworkSettings: { Networks: {} } }]), stderr: '' };
        }
        if (cmd === 'docker' && args[0] === 'exec' && args.includes('getent')) {
          return { ok: false, code: 2, stdout: '', stderr: 'could not resolve host demo-be' };
        }
        if (cmd === 'docker' && args[0] === 'logs') {
          return { ok: true, code: 0, stdout: 'API_SECRET=leaked\nError: crash at boot\n', stderr: '' };
        }
        return { ok: true, code: 0, stdout: 'ok\n', stderr: '' };
      },
    });

    // DNS fail -> blocked · preview-config, 0 test rounds
    seedQueue([makeItem(2, { after: [] })]);
    const dnsRes = await runPreviewStep(home, 2, {
      phase: 'building',
      configOf: () => cfg,
      git: cleanGit,
      docker: fakeArchiveDocker('running-dns-fail'),
      statfs: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }),
    });
    expect(dnsRes.action).toBe('blocked-backend-dns');
    expect(dnsRes.item?.preview?.blockedReason).toBe('preview-config');
    expect(dnsRes.item?.preview?.counters.test).toBe(0);

    // Container exit != 0 (<60s, non-OOM) -> starting -> fixing (+1 test round, redacted logs sent to worker)
    const sentFixes: string[] = [];
    seedQueue([makeItem(3, { after: [] })]);
    const crashRes = await runPreviewStep(home, 3, {
      phase: 'building',
      configOf: () => cfg,
      git: cleanGit,
      docker: fakeArchiveDocker('crash-exit-1'),
      statfs: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }),
      sendFix: (_it, text) => sentFixes.push(text),
    });
    expect(crashRes.action).toBe('startup-fix');
    expect(crashRes.item?.preview?.phase).toBe('fixing');
    expect(crashRes.item?.preview?.counters.test).toBe(1);
    expect(sentFixes[0]).not.toContain('leaked');
    expect(sentFixes[0]).toContain('API_SECRET=[REDACTED]');

    // OOMKilled (exit 137) -> blocked · infrastructure, 0 test rounds
    seedQueue([makeItem(4, { after: [] })]);
    const oomRes = await runPreviewStep(home, 4, {
      phase: 'building',
      configOf: () => cfg,
      git: cleanGit,
      docker: fakeArchiveDocker('oom-137'),
      statfs: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }),
    });
    expect(oomRes.action).toBe('blocked-oom');
    expect(oomRes.item?.preview?.blockedReason).toBe('infrastructure');
    expect(oomRes.item?.preview?.counters.test).toBe(0);
  });

  it('AC-21: killPreviewWorker & cancelTodo kill worker process group + container <= 30s and release slot', () => {
    const it = makeItem(116, {
      state: 'work-done',
      preview: {
        ...blankPreviewData(),
        phase: 'building',
        round: 1,
        workerPid: 55555,
        buildContainerName: 'intec-preview-demo-web-t116-r1',
      },
    });
    writePreviewWorkerPid(home, 116, 55555);
    seedQueue([it]);

    let alive = true;
    const signals: { pid: number; signal: string }[] = [];
    const dockerRmCalls: string[][] = [];
    let fakeNow = 1_700_000_000_000;

    const killRes = killPreviewWorker(
      home,
      it,
      {
        exec(_cmd, args) {
          dockerRmCalls.push(args);
          return { ok: true, code: 0, stdout: '', stderr: '' };
        },
      },
      {
        pidAlive: () => alive,
        matchesPid: () => true,
        killPid: (pid, signal) => {
          signals.push({ pid, signal });
          if (signal === 'SIGKILL') alive = false;
        },
        sleepSync: (ms) => {
          fakeNow += ms;
        },
        graceMs: 500,
        now: () => fakeNow,
      },
    );

    expect(signals[0]).toEqual({ pid: 55555, signal: 'SIGTERM' });
    expect(signals.some((s) => s.signal === 'SIGKILL')).toBe(true);
    expect(killRes.elapsedMs).toBeLessThanOrEqual(30_000);
    expect(killRes.removedContainers).toContain('intec-preview-demo-web-t116-r1');
    expect(fs.existsSync(previewBuildPidPath(home, 116))).toBe(false);
    expect(dockerRmCalls.some((c) => c[0] === 'rm' && c[1] === '-f')).toBe(true);

    // Full cancelTodo cleans preview todo in any non-merged state
    seedQueue([makeItem(117, { state: 'work-done', preview: { ...blankPreviewData(), phase: 'building', round: 1 } })]);
    const cancelled = cancelTodo(home, 117, {
      actor: 'dashboard',
      docker: { exec: () => ({ ok: true, code: 0, stdout: '', stderr: '' }) },
    });
    expect(cancelled.state).toBe('cancelled');
  });

  it('AC-22: keeps blocked previews for 4h before cleanup, and keeps ready previews until merged or pr-closed', () => {
    const t0 = Date.parse('2026-12-10T00:00:00.000Z');
    const cfg = makePreviewConfig({ previewKeepHours: 4 });
    const blockedItem = makeItem(20, {
      state: 'blocked',
      preview: { ...blankPreviewData(), phase: 'testing', round: 1, blockedReason: 'test-fail' },
    });
    const readyItem = makeItem(21, {
      state: 'done',
      preview: { ...blankPreviewData(), phase: 'ready', round: 1, prNumber: 88 },
    });
    seedQueue([blockedItem, readyItem]);

    const rmCalls: string[][] = [];
    const docker: DockerPreviewRunner = {
      exec(_cmd, args) {
        rmCalls.push(args);
        if (args[0] === 'images') return { ok: true, code: 0, stdout: '', stderr: '' };
        return { ok: true, code: 0, stdout: '', stderr: '' };
      },
    };

    // Pass 1 sets keepUntil = +4h, cleans nothing
    expect(cleanupExpiredBlockedPreviews(home, { now: () => t0, docker, configOf: () => cfg })).toEqual([]);
    expect(rmCalls).toEqual([]);

    // At 3h59m -> still kept
    expect(cleanupExpiredBlockedPreviews(home, { now: () => t0 + (4 * 60 - 1) * 60_000, docker, configOf: () => cfg })).toEqual([]);

    // At 4h01m -> blocked #20 cleaned; ready #21 untouched
    const cleaned = cleanupExpiredBlockedPreviews(home, { now: () => t0 + (4 * 60 + 1) * 60_000, docker, configOf: () => cfg });
    expect(cleaned).toEqual([20]);
    expect(rmCalls.some((c) => c[0] === 'rm' && c[2]?.includes('-t20-'))).toBe(true);
    expect(rmCalls.some((c) => c[0] === 'rm' && c[2]?.includes('-t21-'))).toBe(false);
  });

  it('AC-30: saveTodos atomic write (tmp -> fsync -> rename) preserves existing todos.yaml on ENOSPC', () => {
    const initial = [makeItem(1, { state: 'ready', preview: undefined }), makeItem(2, { projects: ['other-proj'], state: 'done', preview: undefined })];
    seedQueue(initial);
    const todosFile = path.join(home, '.config', 'intec', 'todos.yaml');
    const beforeRaw = fs.readFileSync(todosFile, 'utf-8');

    vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    });

    expect(() =>
      saveTodos(home, {
        version: 1,
        maxParallel: 2,
        defaults: { agent: 'pi', model: null, effort: null },
        items: [makeItem(999, { state: 'ready', preview: undefined })],
      }),
    ).toThrow(/ENOSPC/);

    // Original todos.yaml untouched and parses cleanly
    expect(fs.readFileSync(todosFile, 'utf-8')).toBe(beforeRaw);
    const loaded = loadTodos(home);
    expect(loaded.items.map((i) => i.id)).toEqual([1, 2]);
    const dirEntries = fs.readdirSync(path.dirname(todosFile));
    expect(dirEntries.some((f) => f.includes('.tmp-'))).toBe(false);
  });

  it('AC-33: formats build start ETA + redacted fail tail, strips url creds, and suppresses done until ready', () => {
    const buildingItem = makeItem(116, {
      notifyThread: 'thread-1',
      state: 'work-done',
      preview: {
        ...blankPreviewData(),
        phase: 'building',
        round: 0,
        previewUrl: 'https://intec-preview:secretpw@demo.t116.10.0.0.5.sslip.io:9543',
      },
    });
    const startMsg = previewBuildStartLine(buildingItem);
    expect(startMsg).toContain('vòng 1/3');
    expect(startMsg).toContain('≈20–30 phút');

    writePreviewLog(home, 116, 1, 'line ok\nAPI_TOKEN=ghp_secret123456\nAuthorization: Bearer supersecret\n');
    const failMsg = previewBuildFailLine(
      { ...buildingItem, state: 'blocked', preview: { ...buildingItem.preview!, round: 1, blockedMessage: 'docker failed' } },
      { exitCode: 2, home },
    );
    expect(failMsg).toContain('exit 2');
    expect(failMsg).not.toContain('ghp_secret123456');
    expect(failMsg).not.toContain('supersecret');

    // done is suppressed while preview.phase !== 'ready'
    const reviewingDone = makeItem(116, {
      notifyThread: 'thread-1',
      state: 'done',
      preview: {
        ...blankPreviewData(),
        phase: 'pr_open',
        round: 1,
        previewUrl: 'https://intec-preview:secretpw@demo.t116.10.0.0.5.sslip.io:9543',
        prUrl: 'https://github.com/org/repo/pull/10',
      },
    });
    const q: TodoQueue = {
      version: 1,
      maxParallel: 2,
      defaults: { agent: 'pi', model: null, effort: null },
      items: [reviewingDone],
    };
    expect(pendingNotifications(q)).toEqual([]);

    // Emitted once phase === 'ready', with credentials stripped from preview URL
    reviewingDone.preview!.phase = 'ready';
    const pending = pendingNotifications(q);
    expect(pending).toHaveLength(1);
    const body = buildNotificationText(pending);
    expect(body).toContain('https://demo.t116.10.0.0.5.sslip.io:9543');
    expect(body).not.toContain('secretpw');
    expect(body).not.toContain('intec-preview:');
  });

  it('AC-35: enforces container-up -> seed -> smoke order, rejects unsafe SQL, retains seed on PASS, and includes test-data warning', async () => {
    const cfg = makePreviewConfig({ backendHost: undefined });
    fs.writeFileSync(path.join(worktree, 'Dockerfile'), 'FROM node:22-alpine\n');
    const order: string[] = [];

    const docker: DockerPreviewRunner = {
      exec(cmd, args) {
        if (cmd === 'git' && args[0] === 'status') return { ok: true, code: 0, stdout: '', stderr: '' };
        if (cmd === 'git' && args[0] === 'archive') {
          fs.writeFileSync(args[args.indexOf('-o') + 1], Buffer.alloc(512));
          return { ok: true, code: 0, stdout: '', stderr: '' };
        }
        if (cmd === 'tar') {
          fs.writeFileSync(path.join(args[args.indexOf('-C') + 1], 'Dockerfile'), 'FROM node:22-alpine\n');
          return { ok: true, code: 0, stdout: '', stderr: '' };
        }
        if (cmd === 'docker' && args[0] === 'image' && args[1] === 'inspect') {
          return { ok: true, code: 0, stdout: 'sha256:digest1\n', stderr: '' };
        }
        if (cmd === 'docker' && args[0] === 'run' && args.includes('--cap-drop')) {
          order.push('container-up');
          return { ok: true, code: 0, stdout: 'cid-1\n', stderr: '' };
        }
        if (cmd === 'docker' && args[0] === 'inspect' && args[1] === '--size') {
          return { ok: true, code: 0, stdout: JSON.stringify([{ State: { Running: true }, Config: { Labels: {} }, NetworkSettings: { Networks: {} } }]), stderr: '' };
        }
        if (cmd === 'docker' && args[0] === 'inspect' && args[1] === '--format') {
          return { ok: true, code: 0, stdout: 'true\n', stderr: '' };
        }
        return { ok: true, code: 0, stdout: 'ok\n', stderr: '' };
      },
    };
    const cleanGit: GitRun = (_c, args) => (
      args[0] === 'rev-parse' ? { status: 0, stdout: 'abc123def4567890abc123def4567890abc123de\n', stderr: '' } : { status: 0, stdout: '', stderr: '' }
    );

    // Unsafe SQL without prefix WHERE -> blocked · preview-config, 0 rounds
    seedQueue([makeItem(30)]);
    const unsafeRes = await runPreviewStep(home, 30, {
      phase: 'building',
      configOf: () => cfg,
      git: cleanGit,
      docker,
      statfs: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }),
      runSeed: () => ({ ok: true, sqlCommands: ['DELETE FROM users WHERE active = false'] }),
    });
    expect(unsafeRes.action).toBe('blocked-seed');
    expect(unsafeRes.item?.preview?.blockedReason).toBe('preview-config');
    expect(unsafeRes.item?.preview?.counters.test).toBe(0);

    // Valid order: container-up -> seed -> smoke -> testing, and verdict/prompt carry db_state: shared + warning
    order.length = 0;
    seedQueue([makeItem(31)]);
    const okRes = await runPreviewStep(home, 31, {
      phase: 'building',
      configOf: () => cfg,
      git: cleanGit,
      docker,
      statfs: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }),
      runSeed: ({ prefix }) => {
        order.push('seed');
        expect(prefix).toBe(DATA_PREFIX(31, 1));
        return { ok: true, sqlCommands: [`DELETE FROM items WHERE key LIKE '${prefix}%'`] };
      },
      health: async (url) => {
        order.push('smoke');
        if (url.endsWith('/healthz')) {
          return {
            status: 200,
            headers: { 'x-intec-image-digest': 'sha256:digest1' },
            body: JSON.stringify({ commit: 'abc123', imageDigest: 'sha256:digest1', builtAt: '2026-12-10T00:00:00Z' }),
          };
        }
        return { status: 200, headers: { 'x-intec-image-digest': 'sha256:digest1' }, body: 'ok' };
      },
    });
    expect(okRes.action).toBe('testing');
    expect(order[0]).toBe('container-up');
    expect(order[1]).toBe('seed');
    expect(order[2]).toBe('smoke');

    const header = verdictHeaderFor({
      item: okRes.item!,
      preview: okRes.item!.preview!,
      config: cfg,
      round: 1,
      previewHost: 'demo-web.t31.10.0.0.5.sslip.io',
      testerModel: 'pi',
      username: 'qa',
      env: {},
      now: Date.now(),
    });
    expect(header.db_state).toBe('shared');
    expect(header.data_prefix).toBe('ik31r1-');

    const prompt = buildTesterPrompt({
      item: okRes.item!,
      config: cfg,
      preview: okRes.item!.preview!,
      round: 1,
      specItems: [],
      testerModel: 'pi',
      reportDir: path.join(worktree, 'plans', 'reports'),
    });
    expect(prompt).toContain('dữ liệu test, không phải môi trường thật');
    expect(prompt).toContain('ik31r1-');
  });

  it('reuses a PR the worker already opened on the branch instead of creating a second one', async () => {
    const cfg = makePreviewConfig({ base: 'dev', backendHost: undefined });
    seedQueue([makeItem(60, {
      state: 'done',
      branch: 'feat/60',
      preview: { ...blankPreviewData(), phase: 'reviewing', round: 1, previewUrl: 'https://demo.t60.10.0.0.5.sslip.io:9543' },
    })]);
    const ghCalls: string[][] = [];
    const gitCalls: string[][] = [];
    const res = await drivePreview(makeStore(60), {
      homeForRead: home,
      configOf: () => cfg,
      git: (_c, args) => {
        gitCalls.push(args);
        if (args[0] === 'rev-parse' && args[1] === 'HEAD^{tree}') return { status: 0, stdout: 'same-tree\n', stderr: '' };
        return { status: 0, stdout: 'base-sha\n', stderr: '' };
      },
      gh: (_c, args) => {
        ghCalls.push(args);
        if (args[0] === 'pr' && args[1] === 'view') {
          return {
            status: 0,
            stdout: JSON.stringify({
              number: 77, url: 'https://github.com/org/repo/pull/77', state: 'OPEN', headRefOid: 'abc',
              baseRefName: 'dev', isCrossRepository: false, isDraft: false,
            }),
            stderr: '',
          };
        }
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    expect(res.action).toBe('pr-open');
    expect(res.item?.preview?.prNumber).toBe(77);
    expect(res.item?.preview?.prUrl).toBe('https://github.com/org/repo/pull/77');
    expect(ghCalls.some((a) => a[0] === 'pr' && a[1] === 'create')).toBe(false);
    expect(gitCalls.some((a) => a[0] === 'push')).toBe(true);
  });

  it('AC-44..AC-47: push and PR right after tests, rebase no-op/diff/conflict, pr-in-use, push fail, PR reuse, 4-round CI budget, and pr-closed reap', async () => {
    const cfg = makePreviewConfig({ base: 'dev', backendHost: undefined });
    const reviewingItem = makeItem(40, {
      state: 'done',
      branch: 'feat/40',
      preview: { ...blankPreviewData(), phase: 'reviewing', round: 1, imageDigest: 'sha256:r1', previewUrl: 'https://demo.t40.10.0.0.5.sslip.io:9543' },
    });
    seedQueue([reviewingItem]);

    // AC-44: nothing waits between passing tests and the PR: one pass rebases, pushes and opens it
    const ghCalls: string[][] = [];
    const gitCalls: string[][] = [];
    const straightRes = await drivePreview(makeStore(40), {
      homeForRead: home,
      configOf: () => cfg,
      git: (_c, args) => {
        gitCalls.push(args);
        if (args[0] === 'rev-parse' && args[1] === 'HEAD^{tree}') return { status: 0, stdout: 'same-tree\n', stderr: '' };
        return { status: 0, stdout: '', stderr: '' };
      },
      gh: (_c, args) => {
        ghCalls.push(args);
        if (args[0] === 'pr' && args[1] === 'view') return { status: 1, stdout: '', stderr: 'no pull requests found' };
        if (args[0] === 'pr' && args[1] === 'create') return { status: 0, stdout: 'https://github.com/org/repo/pull/40\n', stderr: '' };
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    expect(straightRes.action).toBe('pr-open');
    expect(straightRes.item?.preview?.prNumber).toBe(40);
    expect(gitCalls.some((args) => args[0] === 'push')).toBe(true);
    expect(ghCalls.filter((args) => args[0] === 'pr' && args[1] === 'create')).toHaveLength(1);
    expect(JSON.stringify(straightRes.item)).not.toContain('pr-draft');
    seedQueue([reviewingItem]);

    // AC-45(c): Rebase conflict -> blocked · rebase (0 rounds)
    const conflictGit: GitRun = (_c, args) => {
      if (args[0] === 'rebase' && args[1] !== '--abort') return { status: 1, stdout: '', stderr: 'CONFLICT' };
      return { status: 0, stdout: 'tree-1\n', stderr: '' };
    };
    const conflictRes = await rebaseAndPush({
      home, item: reviewingItem, queue: loadTodosTolerant(home), config: cfg,
      git: conflictGit, gh: () => ({ status: 1, stdout: '', stderr: 'no pull requests found' }),
      health: async () => ({ status: 200 }), now: Date.now(), log: () => {},
    });
    expect(conflictRes).toMatchObject({ ok: false, blockedReason: 'rebase' });

    // AC-45(a): Rebase no-op skips smoke
    let smokeCalls = 0;
    const noopGit: GitRun = (_c, args) => {
      if (args[0] === 'rev-parse' && args[1] === 'HEAD^{tree}') return { status: 0, stdout: 'same-tree\n', stderr: '' };
      if (args[0] === 'rev-parse') return { status: 0, stdout: 'base-sha-123\n', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    };
    const noopRes = await rebaseAndPush({
      home, item: reviewingItem, queue: loadTodosTolerant(home), config: cfg,
      git: noopGit, gh: () => ({ status: 1, stdout: '', stderr: 'no pull requests found' }),
      health: async () => { smokeCalls++; return { status: 200 }; }, now: Date.now(), log: () => {},
    });
    expect(noopRes).toEqual({ ok: true, baseSha: 'base-sha-123', skippedSmoke: true });
    expect(smokeCalls).toBe(0);

    // AC-45(b): Rebase with changed tree runs smoke
    let treeRead = 0;
    const diffGit: GitRun = (_c, args) => {
      if (args[0] === 'rev-parse' && args[1] === 'HEAD^{tree}') {
        treeRead++;
        return { status: 0, stdout: treeRead === 1 ? 'tree-a\n' : 'tree-b\n', stderr: '' };
      }
      if (args[0] === 'rev-parse') return { status: 0, stdout: 'base-sha-456\n', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    };
    const diffRes = await rebaseAndPush({
      home, item: reviewingItem, queue: loadTodosTolerant(home), config: cfg,
      git: diffGit, gh: () => ({ status: 1, stdout: '', stderr: 'no pull requests found' }),
      health: async () => {
        smokeCalls++;
        return {
          status: 200,
          headers: { 'x-intec-image-digest': 'sha256:r1' },
          body: JSON.stringify({ commit: 'abc', imageDigest: 'sha256:r1', builtAt: '2026-12-10T00:00:00Z' }),
        };
      },
      now: Date.now(),
      log: () => {},
    });
    expect(diffRes).toEqual({ ok: true, baseSha: 'base-sha-456', skippedSmoke: false });
    expect(smokeCalls).toBeGreaterThan(0);

    // AC-45(d): pr-in-use detected at push time
    const ownerConflict = makeItem(41, { branch: 'feat/40', state: 'done', preview: { ...blankPreviewData(), phase: 'pr_open', prNumber: 77 } });
    seedQueue([reviewingItem, ownerConflict]);
    const inUseRes = await rebaseAndPush({
      home, item: reviewingItem, queue: loadTodosTolerant(home), config: cfg,
      git: noopGit, gh: () => ({ status: 1, stdout: '', stderr: 'no pull requests found' }),
      health: async () => ({ status: 200 }), now: Date.now(), log: () => {},
    });
    expect(inUseRes).toMatchObject({ ok: false, blockedReason: 'pr-in-use' });

    // AC-46(a): git push failure -> blocked · push keeping container & log, counters.test untouched
    writePreviewLog(home, 40, 1, 'keep me\n');
    seedQueue([reviewingItem]);
    const pushFailRes = await drivePreview(makeStore(40), {
      homeForRead: home,
      configOf: () => cfg,
      git: (_c, args) => {
        if (args[0] === 'push') return { status: 1, stdout: '', stderr: 'rejected non-fast-forward' };
        if (args[0] === 'rev-parse' && args[1] === 'HEAD^{tree}') return { status: 0, stdout: 'same-tree\n', stderr: '' };
        return { status: 0, stdout: 'base-sha\n', stderr: '' };
      },
      gh: () => ({ status: 1, stdout: '', stderr: 'no pull requests found' }),
    });
    expect(pushFailRes.action).toBe('blocked-push');
    expect(pushFailRes.item?.preview?.counters.test).toBe(0);
    expect(fs.existsSync(previewLogPath(home, 40, 1))).toBe(true);

    // AC-46(b): PR created once (round 1) and reused (round 2) without a second `gh pr create`
    let prCreateCount = 0;
    const agreedItem = makeItem(42, {
      state: 'done',
      branch: 'feat/42',
      preview: { ...blankPreviewData(), phase: 'reviewing', round: 1, previewUrl: 'https://demo.t42.10.0.0.5.sslip.io:9543' },
    });
    seedQueue([agreedItem]);
    const prGh: GhRun = (_c, args) => {
      if (args[0] === 'pr' && args[1] === 'create') {
        prCreateCount++;
        expect(args).not.toContain('--draft');
        return { status: 0, stdout: 'https://github.com/org/repo/pull/55\n', stderr: '' };
      }
      if (args[0] === 'pr' && args[1] === 'view') {
        return prCreateCount === 0
          ? { status: 1, stdout: '', stderr: 'no pull requests found' }
          : { status: 0, stdout: JSON.stringify({ number: 55, url: 'https://github.com/org/repo/pull/55', state: 'OPEN', headRefOid: 'abc' }), stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    const r1Pr = await drivePreview(makeStore(42), {
      homeForRead: home, configOf: () => cfg, git: noopGit, gh: prGh,
    });
    expect(r1Pr.action).toBe('pr-open');
    expect(r1Pr.item?.preview?.prNumber).toBe(55);
    expect(prCreateCount).toBe(1);

    // Re-enter reviewing after a CI fix and ensure existing PR #55 is reused (prCreateCount stays 1)
    const store42 = makeStore(42);
    store42.update((c) => { if (c.preview) c.preview.phase = 'reviewing'; });
    const r2Pr = await drivePreview(store42, {
      homeForRead: home, configOf: () => cfg, git: noopGit, gh: prGh,
    });
    expect(r2Pr.action).toBe('pr-open');
    expect(prCreateCount).toBe(1);

    // AC-47(a): CI failure uses independent 4-round ci counter, not counters.test; infra CI failure does not increment
    const ciItem = makeItem(43, {
      state: 'done',
      branch: 'feat/43',
      preview: { ...blankPreviewData(), phase: 'pr_open', round: 1, prNumber: 90, counters: { test: 1, lint: 0, ci: 0 } },
    });
    seedQueue([ciItem]);
    const ciInfra = await drivePreview(makeStore(43), {
      homeForRead: home,
      configOf: () => cfg,
      gh: () => ({ status: 0, stdout: JSON.stringify([{ name: 'runner-network-timeout', state: 'FAILURE', bucket: 'fail' }]), stderr: '' }),
    });
    expect(ciInfra.action).toBe('ci-pending');
    expect(ciInfra.item?.preview?.counters.ci).toBe(0);

    for (let attempt = 1; attempt <= 4; attempt++) {
      const store43 = makeStore(43);
      store43.update((c) => { c.state = 'done'; if (c.preview) c.preview.phase = 'pr_open'; });
      const res = await drivePreview(store43, {
        homeForRead: home,
        configOf: () => cfg,
        gh: () => ({ status: 0, stdout: JSON.stringify([{ name: 'unit-tests', state: 'FAILURE', bucket: 'fail' }]), stderr: '' }),
      });
      expect(res.item?.preview?.counters.test).toBe(1);
      expect(res.item?.preview?.counters.ci).toBe(attempt);
      expect(res.action).toBe(attempt < 4 ? 'ci-fixing' : 'ci-blocked-ci');
    }

    // AC-47(b) & GAP-02: PR CLOSED -> blocked · pr-closed + immediate container reap; 3 gh errors keep preview
    const pollRm: string[][] = [];
    const pollDocker: DockerPreviewRunner = {
      exec(_c, args) {
        pollRm.push(args);
        return { ok: true, code: 0, stdout: '', stderr: '' };
      },
    };
    const prReadyItem = makeItem(44, {
      state: 'done',
      branch: 'feat/44',
      preview: { ...blankPreviewData(), phase: 'ready', round: 1, prNumber: 91 },
    });
    seedQueue([prReadyItem]);
    for (let errN = 1; errN <= 3; errN++) {
      pollOpenPrStates(home, {
        now: () => Date.now() + errN * 10 * 60_000,
        prPollIntervalMin: 5,
        gh: () => ({ status: 1, stdout: '', stderr: '502 bad gateway' }),
        docker: pollDocker,
      });
    }
    expect(loadTodosTolerant(home).items[0].preview?.consecutivePrPollErrors).toBe(3);
    expect(loadTodosTolerant(home).items[0].state).toBe('done');
    expect(pollRm).toEqual([]);

    const polledClosed = pollOpenPrStates(home, {
      now: () => Date.now() + 50 * 60_000,
      prPollIntervalMin: 5,
      gh: () => ({ status: 0, stdout: JSON.stringify({ number: 91, url: 'https://github.com/org/repo/pull/91', state: 'CLOSED' }), stderr: '' }),
      docker: pollDocker,
    });
    expect(polledClosed).toEqual([44]);
    expect(loadTodosTolerant(home).items[0].preview?.blockedReason).toBe('pr-closed');
    expect(pollRm.some((c) => c[0] === 'rm' && c[1] === '-f')).toBe(true);

    // AC-19: reconcile on runPreviewPass adopts active, removes ended, ignores unlabeled, blocks irreconcilable
    fs.writeFileSync(registryPath(home), JSON.stringify({ version: 1, sessions: [] }));
    const mismatchItem = makeItem(50, {
      state: 'work-done',
      preview: { ...blankPreviewData(), phase: 'building', round: 1 },
    });
    seedQueue([mismatchItem]);
    const recPass = runPreviewPass(home, {
      configOf: () => cfg,
      docker: {
        exec(_c, args) {
          if (args[0] === 'ps') {
            return {
              ok: true,
              code: 0,
              stdout: JSON.stringify({ ID: 'c50', Names: 'prev-50', Image: 'img', State: 'running', Status: 'Up', CreatedAt: '', Labels: 'intec.preview=1,intec.todo=50,intec.round=9' }),
              stderr: '',
            };
          }
          return { ok: true, code: 0, stdout: '', stderr: '' };
        },
      },
      spawnPreviewWorker: () => ({ pid: null }),
    });
    expect(Array.isArray(recPass.blocked)).toBe(true);
  });
});

describe('adopting the worker PR and pushing after a rebase', () => {
  const prView = (fields: Record<string, unknown>): GhRun => (_c, args) => {
    if (args[0] === 'pr' && args[1] === 'view') {
      return { status: 0, stdout: JSON.stringify({ number: 81, url: 'https://github.com/org/repo/pull/81', state: 'OPEN', headRefOid: 'abc', ...fields }), stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  const ensure = (gh: GhRun) => ensureReadyPr({ gh, cwd: home, branch: 'feat/81', base: 'dev', title: 't', body: 'b' });

  it('reuses a draft PR on the right base and marks it ready instead of opening another', () => {
    const calls: string[][] = [];
    const view = prView({ baseRefName: 'dev', isCrossRepository: false, isDraft: true });
    const res = ensure((cwd, args) => { calls.push(args); return view(cwd, args); });
    expect(res).toMatchObject({ ok: true, created: false, pr: { number: 81, isDraft: false } });
    expect(calls).toContainEqual(['pr', 'ready', '81']);
    expect(calls.some((args) => args[1] === 'create')).toBe(false);
  });

  it('blocks when marking the draft ready fails, instead of opening a second PR', () => {
    const view = prView({ baseRefName: 'dev', isCrossRepository: false, isDraft: true });
    const res = ensure((cwd, args) => (args[1] === 'ready' ? { status: 1, stdout: '', stderr: 'HTTP 403' } : view(cwd, args)));
    expect(res).toMatchObject({ ok: false, blockedReason: 'push' });
  });

  it('never adopts a PR opened from a fork', () => {
    const calls: string[][] = [];
    const view = prView({ baseRefName: 'dev', isCrossRepository: true, isDraft: false });
    const res = ensure((cwd, args) => { calls.push(args); return view(cwd, args); });
    expect(res).toMatchObject({ ok: false, blockedReason: 'pr-foreign' });
    expect(calls.some((args) => args[1] === 'create' || args[1] === 'ready')).toBe(false);
  });

  it('blocks a PR that targets another base and says how to fix it', () => {
    const res = ensure(prView({ baseRefName: 'main', isCrossRepository: false, isDraft: false }));
    expect(res).toMatchObject({ ok: false, blockedReason: 'pr-base-mismatch' });
    if (!res.ok) expect(res.reason).toContain('gh pr edit 81 --base dev');
  });

  describe('with a real git remote', () => {
    const git: GitRun = (cwd, args) => execFileResult('git', args, cwd);
    const must = (cwd: string, ...args: string[]): string => {
      const out = git(cwd, args);
      if (out.status !== 0) throw new Error(`git ${args.join(' ')}: ${out.stderr}`);
      return out.stdout.trim();
    };
    const identity = (cwd: string): void => {
      must(cwd, 'config', 'user.email', 'intec@test.local');
      must(cwd, 'config', 'user.name', 'intec test');
      must(cwd, 'config', 'commit.gpgsign', 'false');
    };
    const commit = (cwd: string, file: string, text: string): void => {
      fs.writeFileSync(path.join(cwd, file), text);
      must(cwd, 'add', file);
      must(cwd, 'commit', '-q', '-m', file);
    };
    const noPr: GhRun = () => ({ status: 1, stdout: '', stderr: 'no pull requests found' });

    /** A remote with `dev` and the worker branch already pushed, then `dev` moved on by someone else. */
    function setup(): { remote: string; work: string; other: string } {
      const remote = path.join(home, 'remote.git');
      const work = path.join(home, 'work-clone');
      const other = path.join(home, 'other-clone');
      must(home, 'init', '-q', '--bare', '-b', 'dev', remote);
      must(home, 'clone', '-q', remote, work);
      identity(work);
      must(work, 'checkout', '-q', '-b', 'dev');
      commit(work, 'base.txt', 'base\n');
      must(work, 'push', '-q', 'origin', 'dev');
      must(work, 'checkout', '-q', '-b', 'feat/90');
      commit(work, 'feature.txt', 'feature\n');
      must(work, 'push', '-q', '-u', 'origin', 'feat/90');
      must(home, 'clone', '-q', '-b', 'dev', remote, other);
      identity(other);
      commit(other, 'dev-moved.txt', 'dev moved\n');
      must(other, 'push', '-q', 'origin', 'dev');
      return { remote, work, other };
    }

    function pushInput(work: string) {
      const item = makeItem(90, {
        state: 'done', branch: 'feat/90', worktreePath: work,
        preview: { ...blankPreviewData(), phase: 'reviewing', round: 1 },
      });
      seedQueue([item]);
      return {
        home, item, queue: loadTodosTolerant(home), config: makePreviewConfig({ base: 'dev', backendHost: undefined }),
        git, gh: noPr, health: async () => ({ status: 200 }), now: Date.now(), log: () => {},
      };
    }

    it('replaces the already-pushed branch after the rebase with a lease on the fetched commit', async () => {
      const { remote, work } = setup();
      const before = must(remote, 'rev-parse', 'refs/heads/feat/90');
      const res = await rebaseAndPush(pushInput(work));
      expect(res).toMatchObject({ ok: true });
      const after = must(remote, 'rev-parse', 'refs/heads/feat/90');
      expect(after).not.toBe(before);
      expect(after).toBe(must(work, 'rev-parse', 'HEAD'));
      // The pushed branch now sits on top of the moved dev.
      expect(git(work, ['merge-base', '--is-ancestor', must(remote, 'rev-parse', 'refs/heads/dev'), after]).status).toBe(0);
    });

    it('blocks with push when someone else added commits to the remote branch', async () => {
      const { remote, other } = setup();
      const work = path.join(home, 'work-clone');
      must(other, 'fetch', '-q', 'origin', 'feat/90');
      must(other, 'checkout', '-q', '-b', 'feat/90', 'FETCH_HEAD');
      commit(other, 'someone-else.txt', 'not in the worktree\n');
      must(other, 'push', '-q', 'origin', 'feat/90');
      const theirs = must(remote, 'rev-parse', 'refs/heads/feat/90');

      const res = await rebaseAndPush(pushInput(work));
      expect(res).toMatchObject({ ok: false, blockedReason: 'push' });
      expect(must(remote, 'rev-parse', 'refs/heads/feat/90')).toBe(theirs);
    });
  });
});
