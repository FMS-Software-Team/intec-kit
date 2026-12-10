import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tryPersistEvidenceBundle } from './evidence-bundle.js';
import {
  buildPreviewImage, containerTailLogs, createArchiveContext, inspectPreviewContainer, isWorktreeDirty,
  listPreviewImages, previewContainerName, pruneBuildCacheIfIdle, realDockerPreviewRunner,
  reconcilePreviewContainers, rmPreviewContainer, rmPreviewImage, runPreviewContainer,
  stalePreviewImagesForTodo, type DockerPreviewRunner,
} from './docker-preview.js';
import {
  PREVIEW_DEFAULT_PROXY_PORT, buildPreviewUrl, computeEnvFingerprint,
  ensureBasicAuthCredentials, loadPreviewGlobalConfig, loadTestAccount, parseEnvFileContent,
  resolvePreviewFile, validateMongoReadOnlyConfig, type PreviewProjectConfig,
} from './preview-config.js';
import {
  PREVIEW_COUNTER_CAPS, appendJournalEntry, blankPreviewData, loadTodosTolerant,
  projectPreviewState, transitionPreviewState, type BlockedReason, type PreviewActor,
  type TodoItemWithPreview, type TodoQueueWithPreview,
} from './preview-lifecycle.js';
import { runPreviewLintGate, type LintCommandRunner, type LintGitStatus } from './preview-lint.js';
import {
  checkProxyHealth, exportProxyCaCert, proxyCaCertPath, removeProxyRoute, upsertProxyRoute,
} from './preview-proxy.js';
import { previewLogPath, readTailLogLines, redactSecrets } from './preview-redact.js';
import {
  type PreviewStatsCollector, checkPreviewDiskPreflight, listRunningPreviewTodoContainers,
  measureDockerDisk, readSliceStatus, recordBuildDuration,
} from './preview-stats.js';
import {
  VERDICT_FILE, enforceEvidence, parseVerdict, validateVerifySpec,
} from './preview-verify-spec.js';
import {
  assertSafeSeedSql, branchOf, buildTesterPrompt, checkPrCiStatus, cleanupExpiredBlockedPreviews,
  cleanupPreviewResources, defaultGh, defaultGit, defaultSpawnPreviewWorker, ensureReadyPr,
  execFileResult, headSha, httpsProbe, isPreviewPidAlive, pollOpenPrStates, previewHostnameFor,
  reclaimDeadPreviewWorkers, reportDirOf, seedStep, smokeProbe, testerEnv, verdictHeaderFor,
  viewPr, type GhRun, type GitResult, type GitRun, type HealthProbe, type HealthResult,
  type PrState, type PreviewWorkerPhase, type PreviewWorkerSpawn,
} from './preview-runner.js';
import { loadRegistry, type ProjectRegistry } from './projects.js';
import { sendTodo } from './todos/interact.js';
import { saveTodos, withLock } from './todos/store.js';
import type { TodoItem, TodoQueue } from './todos/types.js';
import { capacityOf, maxRunningPreviewsOf, type Capacity, type StatfsFn } from './verify.js';

export {
  assertSafeSeedSql, branchOf, buildTesterPrompt, checkPrCiStatus, cleanupExpiredBlockedPreviews,
  cleanupPreviewResources, defaultGh, defaultGit, ensureReadyPr, execFileResult, headSha, httpsProbe,
  pollOpenPrStates, previewHostnameFor, reportDirOf, seedStep, smokeProbe, testerEnv,
  verdictHeaderFor, viewPr,
  type GhRun, type GitResult, type GitRun, type HealthProbe, type HealthResult, type PrState,
};

export interface TesterSpawnResult {
  pid: number | null;
  error?: string;
}

export type TesterSpawn = (job: { id: number; round: number; home: string; logPath: string }) => TesterSpawnResult;

export interface PreviewStore {
  read(): TodoItemWithPreview | null;
  update(mutate: (item: TodoItemWithPreview, queue: TodoQueueWithPreview) => unknown): TodoItemWithPreview | null;
  snapshot(): TodoQueueWithPreview;
}

export interface PreviewAdvance {
  item: TodoItemWithPreview | null;
  action: string;
}

export interface PreviewOptions {
  git?: GitRun;
  gh?: GhRun;
  docker?: DockerPreviewRunner;
  lintRunner?: LintCommandRunner;
  lintGitStatus?: LintGitStatus;
  health?: HealthProbe;
  spawnTester?: TesterSpawn;
  spawnPreviewWorker?: PreviewWorkerSpawn;
  sendFix?: (item: TodoItemWithPreview, text: string) => void;
  pidAlive?: (pid: number) => boolean;
  configOf?: (item: TodoItemWithPreview) => PreviewProjectConfig | null;
  reviewEnabled?: (item: TodoItemWithPreview) => boolean;
  homeForRead?: string;
  now?: () => number;
  log?: (line: string) => void;
  statsCollector?: PreviewStatsCollector;
  statfs?: StatfsFn;
  hashPassword?: (pw: string) => string;
  afterUp?: (backendId: string) => boolean;
  capacity?: Capacity;
  prPollIntervalMin?: number;
  abortSignal?: AbortSignal;
  buildTimeoutMs?: number;
  stallTimeoutMs?: number;
  lintTimeoutMs?: number;
  runSeed?: (input: {
    home: string; item: TodoItemWithPreview; config: PreviewProjectConfig; containerName: string; prefix: string;
  }) => { ok: boolean; reason?: string; sqlCommands?: string[] };
  runTester?: (input: {
    home: string; item: TodoItemWithPreview; config: PreviewProjectConfig; round: number;
    reportDir: string; env: Record<string, string>; prompt: string;
  }) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
}

export interface PreviewPassResult {
  spawned: number[];
  blocked: number[];
  cleaned: number[];
  polled: number[];
  reconciled: boolean;
  actions: Record<number, string>;
}

export function isQueuePausedFor(queue: Pick<TodoQueueWithPreview, 'paused'>, projectAlias?: string): boolean {
  if (queue.paused?.global === true) return true;
  if (projectAlias && queue.paused?.projects?.includes(projectAlias)) return true;
  return false;
}

function safeLoadGlobal(home: string) {
  try { return loadPreviewGlobalConfig(home); } catch { return undefined; }
}

function loadRegistrySafe(home: string): ProjectRegistry | null {
  try { return loadRegistry(home); } catch { return null; }
}

export function projectPreviewConfigOf(
  registry: ProjectRegistry | null,
  item: Pick<TodoItem, 'projects'>,
): PreviewProjectConfig | null {
  return registry?.sessions.find((s) => s.name === item.projects[0])?.preview ?? null;
}

function mutatePreviewTodo(
  home: string,
  id: number,
  fn: (item: TodoItemWithPreview, queue: TodoQueueWithPreview) => void,
): TodoItemWithPreview | null {
  return withLock(home, () => {
    const queue = loadTodosTolerant(home) as TodoQueueWithPreview;
    const item = queue.items.find((x) => x.id === id) ?? null;
    if (!item) return null;
    fn(item, queue);
    saveTodos(home, queue as TodoQueue);
    return item;
  });
}

function blockWithJournal(
  home: string,
  item: TodoItemWithPreview,
  reason: BlockedReason,
  message: string,
  now: number,
  actor: PreviewActor = 'queue',
): void {
  transitionPreviewState({ home, item, to: 'blocked', actor, blockedReason: reason, blockedMessage: message, reason, now });
  item.error = `${reason}: ${message}`;
}

function sendFixToWorker(home: string, item: TodoItemWithPreview, findingsText: string, options: PreviewOptions): void {
  if (options.sendFix) { options.sendFix(item, findingsText); return; }
  sendTodo(home, item.id, findingsText, { replace: true, log: options.log });
}

function backendReadyFor(item: TodoItemWithPreview, queue: TodoQueueWithPreview, config: PreviewProjectConfig, options: PreviewOptions): boolean {
  if (options.afterUp && !options.afterUp(config.testBackend)) return false;
  for (const depId of item.after) {
    const dep = queue.items.find((i) => i.id === depId);
    if (!dep) return false;
    if (dep.state === 'approved') continue;
    if (dep.preview && projectPreviewState(dep, queue) === 'ready') continue;
    return false;
  }
  return true;
}

export async function rebaseAndPush(input: {
  home: string; item: TodoItemWithPreview; queue: TodoQueueWithPreview; config: PreviewProjectConfig;
  git: GitRun; gh: GhRun; health: HealthProbe; now: number; log: (line: string) => void;
}): Promise<{ ok: true; baseSha: string; skippedSmoke: boolean } | { ok: false; blockedReason: BlockedReason; reason: string }> {
  const { home, item, queue, config, git, gh } = input;
  const worktree = item.worktreePath;
  const branch = branchOf(git, item);
  if (!worktree || !branch) return { ok: false, blockedReason: 'preview-config', reason: 'thiếu worktree hoặc branch để rebase/push' };

  const preTree = git(worktree, ['rev-parse', 'HEAD^{tree}']).stdout.trim();
  git(worktree, ['fetch', 'origin', config.base]);
  const baseTarget = git(worktree, ['rev-parse', `origin/${config.base}`]).status === 0 ? `origin/${config.base}` : config.base;
  const rebase = git(worktree, ['rebase', baseTarget]);
  if (rebase.status !== 0) {
    git(worktree, ['rebase', '--abort']);
    return { ok: false, blockedReason: 'rebase', reason: `rebase conflict lên ${baseTarget}: ${(rebase.stderr || rebase.stdout).trim().slice(0, 200)}` };
  }
  const baseSha = git(worktree, ['rev-parse', baseTarget]).stdout.trim() || 'unknown';
  const diffChanged = preTree !== git(worktree, ['rev-parse', 'HEAD^{tree}']).stdout.trim();
  if (diffChanged && item.preview?.previewUrl) {
    const authCreds = ensureBasicAuthCredentials(home);
    const caPath = proxyCaCertPath(home);
    const account = config.testAccountFile ? loadTestAccount(resolvePreviewFile(config.testAccountFile, home)).account : null;
    const smoke = await smokeProbe({
      previewUrl: item.preview.previewUrl, config, expectedImageDigest: item.preview.imageDigest,
      authCreds, account, caCertPath: fs.existsSync(caPath) ? caPath : undefined, health: input.health,
    });
    if (!smoke.ok) return { ok: false, blockedReason: smoke.blockedReason ?? 'preview-config', reason: `smoke sau rebase thất bại: ${smoke.reason}` };
  }
  const conflictOwner = queue.items.find((o) => o.id !== item.id && o.state !== 'cancelled' && o.state !== 'approved'
    && (o.branch === branch || (item.preview?.prNumber !== undefined && o.preview?.prNumber === item.preview.prNumber)));
  if (conflictOwner) return { ok: false, blockedReason: 'pr-in-use', reason: `branch ${branch} hoặc PR đang thuộc todo #${conflictOwner.id}` };

  const viewed = viewPr(gh, worktree, branch);
  if (viewed.pr) {
    const prOwner = queue.items.find((o) => o.id !== item.id && o.preview?.prNumber === viewed.pr?.number);
    if (prOwner) return { ok: false, blockedReason: 'pr-in-use', reason: `PR #${viewed.pr.number} đã thuộc todo #${prOwner.id}` };
  }
  const pushed = git(worktree, ['push', '-u', 'origin', branch]);
  if (pushed.status !== 0) {
    return { ok: false, blockedReason: 'push', reason: `git push thất bại: ${(pushed.stderr || pushed.stdout).trim().slice(0, 240)}` };
  }
  return { ok: true, baseSha, skippedSmoke: !diffChanged };
}

export async function testTodo(home: string, id: number, options: PreviewOptions = {}): Promise<PreviewAdvance> {
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const reg = loadRegistrySafe(home);
  const queue = loadTodosTolerant(home) as TodoQueueWithPreview;
  const item = queue.items.find((i) => i.id === id);
  if (!item?.preview) return { item: item ?? null, action: 'missing' };
  const config = (options.configOf ?? ((it) => projectPreviewConfigOf(reg, it)))(item);
  if (!config || !item.worktreePath) return { item, action: 'no-config' };

  const spec = validateVerifySpec(item.brief);
  if (!spec.ok) {
    const updated = mutatePreviewTodo(home, id, (it) => {
      if (!it.preview) return;
      it.preview.lastTest = {
        sha: it.preview.headSha ?? '', imageDigest: it.preview.imageDigest ?? '',
        verdict: 'inconclusive', at: new Date(now()).toISOString(), counted: false, reason: spec.reason,
      };
      blockWithJournal(home, it, 'verify-spec', spec.reason, now());
    });
    return { item: updated, action: 'blocked-verify-spec' };
  }

  const round = Math.max(1, item.preview.round || 1);
  const reportDir = reportDirOf(item.worktreePath);
  const account = config.testAccountFile
    ? loadTestAccount(resolvePreviewFile(config.testAccountFile, home)).account
    : { username: 'qa-tester', password: '' };
  const previewUrl = item.preview.previewUrl ?? buildPreviewUrl(
    previewHostnameFor(item, config, home), config.proxyPort ?? PREVIEW_DEFAULT_PROXY_PORT, config.basePath ?? '',
  );
  const caPath = proxyCaCertPath(home);
  const env = testerEnv({
    previewUrl, account: account ?? { username: 'qa-tester', password: '' },
    caCertPath: fs.existsSync(caPath) ? caPath : undefined, tlsFallbackInsecure: config.tlsFallbackInsecure,
  });
  const prompt = buildTesterPrompt({
    item, config, preview: item.preview, round, specItems: spec.items,
    testerModel: reg?.sessions.find((s) => s.name === item.projects[0])?.runner?.model ?? item.model ?? 'pi', reportDir,
  });

  const startMs = now();
  if (options.runTester) {
    const res = await options.runTester({ home, item, config, round, reportDir, env, prompt });
    if (!res.ok) {
      const updated = mutatePreviewTodo(home, id, (it) => {
        if (!it.preview) return;
        it.preview.lastTest = {
          sha: it.preview.headSha ?? '', imageDigest: it.preview.imageDigest ?? '',
          verdict: 'inconclusive', at: new Date(now()).toISOString(), counted: false, reason: res.error ?? 'tester runner failed',
        };
      });
      return { item: updated, action: 'tester-inconclusive' };
    }
  } else if (!fs.existsSync(path.join(reportDir, VERDICT_FILE)) && options.spawnTester) {
    const spawned = options.spawnTester({ id, round, home, logPath: previewLogPath(home, id, round) });
    if (spawned.pid) {
      const updated = mutatePreviewTodo(home, id, (it) => {
        if (it.preview?.testing) it.preview.testing.pid = spawned.pid ?? undefined;
      });
      return { item: updated, action: 'spawned-tester' };
    }
  }

  const verdictPath = path.join(reportDir, VERDICT_FILE);
  if (!fs.existsSync(verdictPath)) return { item, action: 'verdict-missing' };

  const parsed = parseVerdict(fs.readFileSync(verdictPath, 'utf-8'));
  const outcome = enforceEvidence(parsed, {
    dir: reportDir, startMs, endMs: now(),
    expectedSha: item.preview.headSha ?? '', expectedImageDigest: item.preview.imageDigest,
    expectedContextDigest: item.preview.contextDigest, expectedBaseSha: item.preview.baseSha,
    todoId: item.id, round, sliceStatus: item.preview.sliceStatus,
    baseline: { beSha: item.preview.beSha, beImageDigest: item.preview.beImageDigest, schemaFingerprint: item.preview.schemaFingerprint },
  }, spec.items);

  if (outcome.overall === 'inconclusive') {
    const reason = outcome.reasons.join('; ') || 'verdict inconclusive';
    const updated = mutatePreviewTodo(home, id, (it) => {
      if (!it.preview) return;
      it.preview.lastTest = {
        sha: it.preview.headSha ?? '', imageDigest: it.preview.imageDigest ?? '',
        verdict: 'inconclusive', at: new Date(now()).toISOString(), counted: false, reason,
      };
      delete it.preview.testing;
    });
    log(`todo #${id}: AI tester inconclusive (0 vòng tiêu): ${reason}`);
    return { item: updated, action: 'inconclusive' };
  }

  if (outcome.overall === 'fail') {
    const reason = outcome.reasons.join('; ') || 'AI tester FAIL';
    let nextPhase = 'fixing' as 'fixing' | 'blocked';
    const updated = mutatePreviewTodo(home, id, (it) => {
      if (!it.preview) return;
      it.preview.counters.test += 1;
      it.preview.lastTest = {
        sha: it.preview.headSha ?? '', imageDigest: it.preview.imageDigest ?? '',
        verdict: 'fail', at: new Date(now()).toISOString(), counted: true, reason,
      };
      delete it.preview.testing;
      if (it.preview.counters.test >= config.maxTestRounds) {
        nextPhase = 'blocked';
        blockWithJournal(home, it, 'test-fail', `test fail ${it.preview.counters.test}/${config.maxTestRounds}: ${reason}`, now());
      } else {
        transitionPreviewState({ home, item: it, to: 'fixing', actor: 'queue', reason: 'test-fail', now: now() });
      }
    });
    if (nextPhase === 'fixing' && updated) {
      sendFixToWorker(home, updated, `AI tester thất bại (vòng ${round}/${config.maxTestRounds}):\n${reason}`, options);
    }
    return { item: updated, action: nextPhase === 'blocked' ? 'blocked-test-fail' : 'test-fix' };
  }

  const updated = mutatePreviewTodo(home, id, (it) => {
    if (!it.preview) return;
    delete it.preview.testing;
    if (parsed.header.be_sha) it.preview.beSha = parsed.header.be_sha;
    if (parsed.header.be_image_digest) it.preview.beImageDigest = parsed.header.be_image_digest;
    if (parsed.header.schema_fingerprint) it.preview.schemaFingerprint = parsed.header.schema_fingerprint;
    it.preview.lastTest = {
      sha: it.preview.headSha ?? '', imageDigest: it.preview.imageDigest ?? '',
      verdict: 'pass', at: new Date(now()).toISOString(), counted: true,
    };
    transitionPreviewState({ home, item: it, to: 'reviewing', actor: 'queue', reason: 'test-pass', now: now() });
  });
  return { item: updated, action: 'reviewing' };
}

function recordInconclusive(home: string, id: number, sha: string, imageDigest: string, reason: string, now: number): TodoItemWithPreview | null {
  return mutatePreviewTodo(home, id, (it) => {
    if (!it.preview) return;
    it.preview.lastTest = { sha, imageDigest, verdict: 'inconclusive', at: new Date(now).toISOString(), counted: false, reason };
  });
}

function blockTodo(home: string, id: number, reason: BlockedReason, msg: string, now: number): TodoItemWithPreview | null {
  return mutatePreviewTodo(home, id, (it) => {
    if (it.preview) blockWithJournal(home, it, reason, msg, now);
  });
}

export async function runPreviewStep(
  home: string,
  id: number,
  options: PreviewOptions & { phase?: PreviewWorkerPhase; round?: number } = {},
): Promise<PreviewAdvance> {
  const now = options.now ?? Date.now;
  const git = options.git ?? defaultGit;
  const docker = options.docker ?? realDockerPreviewRunner;
  const reg = loadRegistrySafe(home);
  const queue = loadTodosTolerant(home) as TodoQueueWithPreview;
  const item = queue.items.find((i) => i.id === id);
  if (!item?.preview) return { item: item ?? null, action: 'missing' };
  const config = (options.configOf ?? ((it) => projectPreviewConfigOf(reg, it)))(item);
  if (!config) return { item, action: 'no-config' };

  if (!backendReadyFor(item, queue, config, options)) return { item, action: 'waiting-backend-after' };
  if (!item.worktreePath) return { item, action: 'no-worktree' };

  const statusOut = git(item.worktreePath, ['status', '--porcelain']);
  if (statusOut.status !== 0 || isWorktreeDirty(statusOut.stdout)) {
    return { item: blockTodo(home, id, 'preview-config', 'worktree còn thay đổi chưa commit — từ chối build preview', now()), action: 'blocked-dirty' };
  }

  const spec = validateVerifySpec(item.brief);
  if (!spec.ok) {
    const updated = mutatePreviewTodo(home, id, (it) => {
      if (!it.preview) return;
      it.preview.lastTest = { sha: it.preview.headSha ?? '', imageDigest: '', verdict: 'inconclusive', at: new Date(now()).toISOString(), counted: false, reason: spec.reason };
      blockWithJournal(home, it, 'verify-spec', spec.reason, now());
    });
    return { item: updated, action: 'blocked-verify-spec' };
  }

  const curState = projectPreviewState(item, queue);
  const phase = options.phase ?? (curState === 'linting' || curState === 'building' || curState === 'testing' ? curState : 'linting');

  if (phase === 'linting') {
    const lintRes = runPreviewLintGate({
      worktree: item.worktreePath, lintRoundsUsed: item.preview.counters.lint,
      timeoutMs: options.lintTimeoutMs, runner: options.lintRunner, gitStatus: options.lintGitStatus,
    });
    if (lintRes.status === 'inconclusive') {
      const updated = mutatePreviewTodo(home, id, (it) => {
        if (!it.preview) return;
        it.preview.lastTest = { sha: it.preview.headSha ?? '', imageDigest: '', verdict: 'inconclusive', at: new Date(now()).toISOString(), counted: false, reason: lintRes.reason };
        blockWithJournal(home, it, 'lint', lintRes.reason ?? 'lint đã làm thay đổi file (inconclusive)', now());
      });
      return { item: updated, action: 'lint-inconclusive' };
    }
    if (lintRes.status === 'blocked') {
      return { item: blockTodo(home, id, 'lint', lintRes.reason ?? 'lint blocked', now()), action: 'blocked-lint' };
    }
    if (lintRes.status === 'fail') {
      let capped = false;
      const updated = mutatePreviewTodo(home, id, (it) => {
        if (!it.preview) return;
        it.preview.counters.lint += 1;
        if (it.preview.counters.lint >= PREVIEW_COUNTER_CAPS.lint) {
          capped = true;
          blockWithJournal(home, it, 'lint', lintRes.reason ?? 'lint chạm trần 5 lần', now());
        } else {
          transitionPreviewState({ home, item: it, to: 'fixing', actor: 'queue', reason: 'lint-fail', now: now() });
        }
      });
      if (!capped && updated) {
        sendFixToWorker(home, updated, [`Lint gate thất bại (${lintRes.reason ?? 'exit != 0'}):`, ...(lintRes.errors ?? [])].join('\n'), options);
      }
      return { item: updated, action: capped ? 'blocked-lint' : 'lint-fix' };
    }
    const updated = mutatePreviewTodo(home, id, (it) => {
      if (!it.preview) return;
      it.preview.lint = lintRes.lintHeader;
      it.preview.buildQueuedAt = new Date(now()).toISOString();
      transitionPreviewState({ home, item: it, to: 'building', actor: 'queue', reason: `lint-${lintRes.status}`, now: now() });
    });
    return { item: updated, action: 'lint-passed' };
  }

  if (phase === 'testing') return testTodo(home, id, options);

  // phase === 'building'
  const sha = headSha(git, item.worktreePath);
  if (!sha) return { item, action: 'no-sha' };
  const capacity = options.capacity ?? capacityOf(reg ?? {});

  const disk = measureDockerDisk({ floorGb: capacity.disk_floor_gb, runner: docker, statfs: options.statfs });
  let preflight = checkPreviewDiskPreflight({ freeGb: disk.freeGb, floorGb: capacity.disk_floor_gb });
  if (!preflight.ok) {
    const anyActive = queue.items.some((i) => i.id !== id
      && (i.verify?.state === 'running' || (i.preview && ['building', 'testing'].includes(projectPreviewState(i, queue)))));
    if (!anyActive) {
      pruneBuildCacheIfIdle({ isBuildOrVerifyActive: false, runner: docker });
      const recheck = measureDockerDisk({ floorGb: capacity.disk_floor_gb, runner: docker, statfs: options.statfs });
      preflight = checkPreviewDiskPreflight({ freeGb: recheck.freeGb, floorGb: capacity.disk_floor_gb });
    }
    if (!preflight.ok) {
      return { item: blockTodo(home, id, 'disk', `đĩa Docker còn ${preflight.freeGb ?? '?'}GB < ngưỡng ${preflight.requiredGb}GB`, now()), action: 'blocked-disk' };
    }
  }

  const nextRound = Math.max(1, (item.preview.round || 0) + 1);
  const alias = item.projects[0] ?? 'app';
  const archive = createArchiveContext({ worktree: item.worktreePath, headSha: sha, submodules: config.submodules, runner: docker });
  if (!archive.ok) {
    return { item: blockTodo(home, id, archive.blockedReason, archive.reason, now()), action: 'blocked-archive' };
  }

  let envVars: Record<string, string> = {};
  if (config.envFile) {
    const resolvedEnv = resolvePreviewFile(config.envFile, home);
    if (fs.existsSync(resolvedEnv)) envVars = parseEnvFileContent(fs.readFileSync(resolvedEnv, 'utf-8'));
  }
  try {
    validateMongoReadOnlyConfig(config, envVars);
  } catch (e) {
    archive.cleanup();
    return { item: blockTodo(home, id, 'preview-config', e instanceof Error ? e.message : String(e), now()), action: 'blocked-mongo-config' };
  }

  let buildRes: Awaited<ReturnType<typeof buildPreviewImage>>;
  try {
    buildRes = await buildPreviewImage({
      home, projectAlias: alias, todoId: item.id, round: nextRound, headSha: sha, contextDir: archive.contextDir,
      config, publicArgValues: envVars, runner: docker, now,
      stallTimeoutMs: options.stallTimeoutMs, buildTimeoutMs: options.buildTimeoutMs, abortSignal: options.abortSignal,
    });
  } finally {
    archive.cleanup();
  }

  if (!buildRes.ok) {
    const tail = readTailLogLines(buildRes.logPath, 100).join('\n');
    const detail = `${buildRes.reason}${buildRes.exitCode !== null ? ` (exit ${buildRes.exitCode})` : ''}`;
    const updated = buildRes.cancelled ? item : blockTodo(home, id, buildRes.blockedReason, `${detail}${tail ? `\n${tail}` : ''}`, now());
    return { item: updated, action: buildRes.cancelled ? 'cancelled' : 'blocked-build' };
  }

  recordBuildDuration(home, {
    project: alias, todoId: item.id, round: nextRound, durationSec: Math.round(buildRes.durationMs / 1000), finishedAt: new Date(now()).toISOString(),
  });
  if (nextRound > 1) rmPreviewContainer(previewContainerName(alias, item.id, nextRound - 1), docker);
  for (const oldImg of stalePreviewImagesForTodo(listPreviewImages(docker), item.id, nextRound)) {
    rmPreviewImage(oldImg.tag || oldImg.id, docker);
  }

  const slice = readSliceStatus({ runner: docker });
  const previewHost = previewHostnameFor(item, config, home);
  const previewUrl = buildPreviewUrl(previewHost, config.proxyPort ?? PREVIEW_DEFAULT_PROXY_PORT, config.basePath ?? '');

  mutatePreviewTodo(home, id, (it) => {
    if (!it.preview) return;
    it.preview.round = nextRound;
    it.preview.headSha = sha;
    it.preview.imageTag = buildRes.imageTag;
    it.preview.imageDigest = buildRes.imageDigest;
    it.preview.contextDigest = archive.contextDigest;
    it.preview.envFingerprint = computeEnvFingerprint(envVars);
    it.preview.sliceStatus = slice.status;
    it.preview.previewHost = previewHost;
    it.preview.previewUrl = previewUrl;
    transitionPreviewState({ home, item: it, to: 'starting', actor: 'queue', reason: 'build-ok', now: now() });
  });

  const runRes = runPreviewContainer({
    home, projectAlias: alias, todoId: item.id, round: nextRound, imageTag: buildRes.imageTag, imageDigest: buildRes.imageDigest,
    config, addHostGateway: Boolean(config.backendHost?.includes('host.docker.internal')), runner: docker,
  });
  if (!runRes.ok) {
    return { item: blockTodo(home, id, runRes.blockedReason, runRes.reason, now()), action: 'blocked-run' };
  }

  const inspected = inspectPreviewContainer(runRes.containerName, docker);
  if (inspected.exists && !inspected.running) {
    const tail = redactSecrets(containerTailLogs(runRes.containerName, 100, docker));
    if (inspected.oomKilled || inspected.exitCode === 137) {
      return { item: blockTodo(home, id, 'infrastructure', `container bị OOMKilled (exit 137)\n${tail}`, now()), action: 'blocked-oom' };
    }
    let hitCap = false;
    const updated = mutatePreviewTodo(home, id, (it) => {
      if (!it.preview) return;
      it.preview.counters.test += 1;
      if (it.preview.counters.test >= config.maxTestRounds) {
        hitCap = true;
        blockWithJournal(home, it, 'test-fail', `container crash khi khởi động (exit ${inspected.exitCode ?? '?'})`, now());
      } else {
        transitionPreviewState({ home, item: it, to: 'fixing', actor: 'queue', reason: 'startup-crash', now: now() });
      }
    });
    if (!hitCap && updated) sendFixToWorker(home, updated, `Container preview thoát sớm (exit ${inspected.exitCode ?? '?'}):\n${tail}`, options);
    return { item: updated, action: hitCap ? 'blocked-startup' : 'startup-fix' };
  }

  if (config.backendHost) {
    const hostOnly = config.backendHost.split(':')[0];
    const dnsProbe = docker.exec('docker', ['exec', runRes.containerName, 'getent', 'hosts', hostOnly]);
    if (!dnsProbe.ok && /could not resolve|not found|timed out|name or service/i.test(dnsProbe.stderr)) {
      return { item: blockTodo(home, id, 'preview-config', `không resolve được backendHost ${config.backendHost}: ${dnsProbe.stderr.trim()}`, now()), action: 'blocked-backend-dns' };
    }
  }

  const proxyRes = upsertProxyRoute({
    home,
    route: { todoId: item.id, host: previewHost, upstream: `${runRes.containerName}:${config.port ?? 3000}`, imageDigest: buildRes.imageDigest },
    proxyPort: config.proxyPort, network: config.backendNetwork, runner: docker, hashPassword: options.hashPassword,
  });
  if (!proxyRes.ok || !checkProxyHealth(docker).ok) {
    return { item: blockTodo(home, id, 'proxy', !proxyRes.ok ? proxyRes.error : 'proxy container không hoạt động', now()), action: 'blocked-proxy' };
  }
  exportProxyCaCert(home, docker);

  const seed = seedStep({ home, item, config, containerName: runRes.containerName, round: nextRound, runSeed: options.runSeed });
  if (!seed.ok) {
    return { item: blockTodo(home, id, seed.blockedReason, seed.reason, now()), action: 'blocked-seed' };
  }

  const authCreds = ensureBasicAuthCredentials(home, { hashPassword: options.hashPassword });
  const account = config.testAccountFile ? loadTestAccount(resolvePreviewFile(config.testAccountFile, home)).account : null;
  const caPath = proxyCaCertPath(home);
  const smoke = await smokeProbe({
    previewUrl, config, expectedImageDigest: buildRes.imageDigest, authCreds, account,
    caCertPath: fs.existsSync(caPath) ? caPath : undefined, health: options.health ?? httpsProbe(),
  });
  if (!smoke.ok) {
    if (smoke.inconclusive) {
      return { item: recordInconclusive(home, id, sha, buildRes.imageDigest, smoke.reason, now()), action: 'smoke-inconclusive' };
    }
    return { item: blockTodo(home, id, smoke.blockedReason ?? 'preview-config', smoke.reason, now()), action: 'blocked-smoke' };
  }

  mutatePreviewTodo(home, id, (it) => {
    if (!it.preview) return;
    it.preview.testing = { startedAt: new Date(now()).toISOString(), round: nextRound, sha, imageDigest: buildRes.imageDigest };
    transitionPreviewState({ home, item: it, to: 'testing', actor: 'queue', reason: 'smoke-ok', now: now() });
  });
  return options.runTester || options.spawnTester ? testTodo(home, id, options) : {
    item: loadTodosTolerant(home).items.find((x) => x.id === id) ?? null, action: 'testing',
  };
}

export async function drivePreview(store: PreviewStore, options: PreviewOptions = {}): Promise<PreviewAdvance> {
  const item = store.read();
  if (!item) return { item: null, action: 'missing' };
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const git = options.git ?? defaultGit;
  const gh = options.gh ?? defaultGh;
  const home = options.homeForRead ?? os.homedir();
  const queue = store.snapshot();
  const state = projectPreviewState(item, queue);
  const reg = loadRegistrySafe(home);
  const config = (options.configOf ?? ((it) => projectPreviewConfigOf(reg, it)))(item);
  if (!config) return { item, action: 'no-config' };

  if (state === 'cancelled' || state === 'merged') {
    cleanupPreviewResources(home, item, options.docker ?? realDockerPreviewRunner, log, (o) => removeProxyRoute(o));
    return { item, action: 'cleanup' };
  }
  if (state === 'blocked' || state === 'ready') return { item, action: state };

  if (state === 'pr_open') {
    const ci = checkPrCiStatus({ home, item, gh, now: now(), sendFix: options.sendFix });
    const fresh = store.read();
    if (ci === 'ready' && fresh && fresh.state === 'done') {
      tryPersistEvidenceBundle({ home, item: fresh, queue: store.snapshot() as TodoQueue, now: now() });
    }
    return { item: fresh, action: `ci-${ci}` };
  }

  if (state === 'reviewing') {
    const revOn = options.reviewEnabled ? options.reviewEnabled(item) : false;
    if (revOn && item.review?.state === 'blocked') {
      const nextCount = (item.preview?.counters.review ?? 0) + 1;
      if (nextCount >= PREVIEW_COUNTER_CAPS.review) {
        store.update((c) => { if (c.preview) { c.preview.counters.review = nextCount; c.preview.blockedReason = 'review'; } c.state = 'blocked'; });
        return { item: store.read(), action: 'blocked-review' };
      }
      store.update((c) => { if (c.preview) { c.preview.counters.review = nextCount; c.preview.phase = 'fixing'; } });
      options.sendFix?.(item, item.review.error ?? 'review findings');
      return { item: store.read(), action: 'review-fix' };
    }
    if (revOn && item.review?.state !== 'agreed') return { item, action: 'review-pending' };
    const rebase = await rebaseAndPush({ home, item, queue, config, git, gh, health: options.health ?? httpsProbe(), now: now(), log });
    if (!rebase.ok) {
      store.update((c) => {
        if (c.preview) { c.preview.blockedReason = rebase.blockedReason; c.preview.blockedMessage = rebase.reason; }
        c.state = 'blocked'; c.error = rebase.reason;
      });
      return { item: store.read(), action: `blocked-${rebase.blockedReason}` };
    }
    const pr = ensureReadyPr({
      gh, cwd: item.worktreePath ?? process.cwd(), branch: branchOf(git, item) ?? `todo-${item.id}`,
      base: config.base, title: item.name, body: `Todo #${item.id} (${item.projects.join(', ')})`, existingPrNumber: item.preview?.prNumber,
    });
    if (!pr.ok) {
      store.update((c) => { if (c.preview) c.preview.blockedReason = pr.blockedReason; c.state = 'blocked'; c.error = pr.reason; });
      if (pr.blockedReason === 'pr-closed') cleanupPreviewResources(home, item, options.docker, log, (o) => removeProxyRoute(o));
      return { item: store.read(), action: `blocked-${pr.blockedReason}` };
    }
    store.update((c) => {
      if (!c.preview) return;
      c.preview.prNumber = pr.pr.number;
      if (pr.pr.url) c.preview.prUrl = pr.pr.url;
      c.preview.baseSha = rebase.baseSha;
      c.preview.counters.review = 0;
      c.preview.phase = 'pr_open';
      c.state = 'done';
    });
    const fresh = store.read();
    if (fresh && fresh.state === 'done' && (!revOn || fresh.review?.state === 'agreed')) {
      tryPersistEvidenceBundle({ home, item: fresh, queue: store.snapshot() as TodoQueue, now: now() });
    }
    return { item: fresh, action: 'pr-open' };
  }

  return runPreviewStep(home, item.id, options);
}

let reconciledInProcess = false;

export function runPreviewPass(home: string, options: PreviewOptions = {}): PreviewPassResult {
  const now = (options.now ?? Date.now)();
  const log = options.log ?? (() => {});
  const docker = options.docker ?? realDockerPreviewRunner;
  const git = options.git ?? defaultGit;
  const gh = options.gh ?? defaultGh;
  const reg = loadRegistrySafe(home);
  const configOf = options.configOf ?? ((it) => projectPreviewConfigOf(reg, it));
  const capacity = options.capacity ?? capacityOf(reg ?? {});
  const spawnWorker = options.spawnPreviewWorker ?? defaultSpawnPreviewWorker;
  const result: PreviewPassResult = { spawned: [], blocked: [], cleaned: [], polled: [], reconciled: false, actions: {} };

  withLock(home, () => {
    const queue = loadTodosTolerant(home) as TodoQueueWithPreview;
    reclaimDeadPreviewWorkers(home, queue.items, { pidAlive: options.pidAlive ?? isPreviewPidAlive, log });
    if (!reconciledInProcess) {
      const rec = reconcilePreviewContainers({ items: queue.items, runner: docker, log });
      reconciledInProcess = true;
      result.reconciled = true;
      for (const b of rec.reconcileBlocked) {
        const it = queue.items.find((x) => x.id === b.todoId);
        if (it) { it.preview ??= blankPreviewData(); blockWithJournal(home, it, 'reconcile', b.reason, now); result.blocked.push(it.id); }
      }
    }
    saveTodos(home, queue as TodoQueue);
  });

  if (options.statsCollector) {
    const running = listRunningPreviewTodoContainers(docker);
    if (running.length > 0) options.statsCollector.sampleFromDocker({ containers: running, runner: docker, now });
  }

  result.cleaned = cleanupExpiredBlockedPreviews(home, {
    now: () => now, docker, log, configOf, removeProxyRoute: (o) => removeProxyRoute(o),
  });
  result.polled = pollOpenPrStates(home, {
    now: () => now, gh, git, docker, prPollIntervalMin: options.prPollIntervalMin ?? safeLoadGlobal(home)?.prPollIntervalMin,
    log, removeProxyRoute: (o) => removeProxyRoute(o),
  });

  const queue = loadTodosTolerant(home) as TodoQueueWithPreview;
  if (isQueuePausedFor(queue)) {
    log('preview: hàng đợi đang pause toàn cục — giữ build đang chạy, không khởi động mới');
    return result;
  }

  const activeStates = new Set(['starting', 'testing', 'reviewing', 'pr_open', 'ready']);
  let runningPreviews = queue.items.filter((i) => i.preview && activeStates.has(projectPreviewState(i, queue))).length;
  const maxRunning = maxRunningPreviewsOf(capacity);
  let activeBuildId = queue.items.find((i) => i.preview?.workerPid && projectPreviewState(i, queue) === 'building')?.id ?? null;
  const jobs: { id: number; round: number; phase: PreviewWorkerPhase; logPath: string }[] = [];

  const ordered = [...queue.items].sort((a, b) => {
    const ta = Date.parse(a.preview?.buildQueuedAt ?? a.createdAt) || 0;
    const tb = Date.parse(b.preview?.buildQueuedAt ?? b.createdAt) || 0;
    return ta - tb || a.id - b.id;
  });

  for (const item of ordered) {
    if (!item.preview) continue;
    const cfg = configOf(item);
    if (!cfg || isQueuePausedFor(queue, item.projects[0])) continue;
    const pState = projectPreviewState(item, queue);

    if (pState === 'pr_open') {
      const ci = checkPrCiStatus({ home, item, gh, now, sendFix: (it, text) => sendFixToWorker(home, it, text, options) });
      if (ci === 'blocked-ci') result.blocked.push(item.id);
      result.actions[item.id] = `ci-${ci}`;
      continue;
    }
    if (pState === 'reviewing') {
      if (item.review?.state === 'blocked') {
        mutatePreviewTodo(home, item.id, (it) => {
          if (!it.preview) return;
          it.preview.counters.review += 1;
          if (it.preview.counters.review >= PREVIEW_COUNTER_CAPS.review) {
            blockWithJournal(home, it, 'review', it.review?.error ?? 'review blocked', now);
            result.blocked.push(it.id);
          } else {
            transitionPreviewState({ home, item: it, to: 'fixing', actor: 'queue', reason: 'review-findings', now });
            sendFixToWorker(home, it, it.review?.error ?? 'Sửa các findings từ review.', options);
          }
        });
      } else if (!item.review || item.review.state === 'agreed') {
        const branch = branchOf(git, item);
        if (branch && item.worktreePath) {
          const pr = ensureReadyPr({
            gh, cwd: item.worktreePath, branch, base: cfg.base, title: item.name,
            body: `Todo #${item.id} (${item.projects.join(', ')})`, existingPrNumber: item.preview.prNumber,
          });
          mutatePreviewTodo(home, item.id, (it) => {
            if (!it.preview) return;
            if (!pr.ok) {
              blockWithJournal(home, it, pr.blockedReason, pr.reason, now);
              if (pr.blockedReason === 'pr-closed') cleanupPreviewResources(home, it, docker, log, (o) => removeProxyRoute(o));
              result.blocked.push(it.id);
            } else {
              it.preview.prNumber = pr.pr.number;
              if (pr.pr.url) it.preview.prUrl = pr.pr.url;
              transitionPreviewState({ home, item: it, to: 'pr_open', actor: 'queue', reason: 'pr-created', now });
            }
          });
        }
      }
      continue;
    }
    if (pState !== 'linting' && pState !== 'building' && pState !== 'testing') continue;
    if (item.preview.workerPid) continue;

    if (cfg.build.cpu > capacity.cpu_budget || cfg.run.cpu > capacity.cpu_budget) {
      blockTodo(home, item.id, 'capacity', `yêu cầu CPU (${cfg.build.cpu}/${cfg.run.cpu}) > cpu_budget (${capacity.cpu_budget})`, now);
      result.blocked.push(item.id);
      continue;
    }
    if (!backendReadyFor(item, queue, cfg, options)) { result.actions[item.id] = 'waiting-backend-after'; continue; }
    if (pState === 'building') {
      const qAt = item.preview.buildQueuedAt ? Date.parse(item.preview.buildQueuedAt) : 0;
      if (cfg.previewBuildQueueTimeoutMin !== null && qAt > 0 && now - qAt > cfg.previewBuildQueueTimeoutMin * 60_000) {
        blockTodo(home, item.id, 'capacity', `chờ slot build quá ${cfg.previewBuildQueueTimeoutMin} phút`, now);
        result.blocked.push(item.id);
        continue;
      }
      if (activeBuildId !== null || runningPreviews >= maxRunning) { result.actions[item.id] = 'waiting-build-slot'; continue; }
      activeBuildId = item.id;
      runningPreviews += 1;
    }
    if (pState === 'testing' && queue.items.some((o) => o.id !== item.id && o.preview?.testing && configOf(o)?.testBackend === cfg.testBackend)) {
      result.actions[item.id] = 'waiting-tester-slot';
      continue;
    }
    const round = Math.max(1, item.preview.round || 1);
    jobs.push({ id: item.id, round, phase: pState, logPath: previewLogPath(home, item.id, round) });
  }

  for (const job of jobs) {
    const spawned = spawnWorker({ ...job, home });
    if (spawned.pid) {
      mutatePreviewTodo(home, job.id, (it) => { if (it.preview) it.preview.workerPid = spawned.pid ?? undefined; });
      result.spawned.push(job.id);
      result.actions[job.id] = `spawned-${job.phase}`;
      appendJournalEntry(home, {
        todo: job.id, from: job.phase, to: job.phase, actor: 'queue', reason: `spawn-worker:${job.phase}`, round: job.round,
      }, { now });
    } else if (spawned.error) {
      log(`todo #${job.id}: không spawn được worker preview: ${spawned.error}`);
    }
  }
  return result;
}
