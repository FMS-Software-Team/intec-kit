import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import {
  listPreviewImages, previewContainerName, realDockerPreviewRunner, rmPreviewContainer,
  rmPreviewImage, PREVIEW_CANCEL_KILL_GRACE_MS, type DockerPreviewRunner,
} from './docker-preview.js';
import {
  buildPreviewHostname, computeEnvFingerprint, loadPreviewGlobalConfig, type PreviewBasicAuthCredentials,
  type PreviewProjectConfig, type PreviewTestAccount,
} from './preview-config.js';
import {
  PREVIEW_COUNTER_CAPS, loadTodosTolerant, projectPreviewState, transitionPreviewState,
  type BlockedReason, type PreviewData, type TodoItemWithPreview, type TodoQueueWithPreview,
} from './preview-lifecycle.js';
import { verifyProxyDigestHeader } from './preview-proxy.js';
import { deletePreviewLogs } from './preview-redact.js';
import { DATA_PREFIX, REQUIRED_VERDICT_FIELDS, VERDICT_FILE, type VerifySpecItem } from './preview-verify-spec.js';
import { loadRegistry } from './projects.js';
import { saveTodos, withLock } from './todos/store.js';
import type { TodoItem, TodoQueue } from './todos/types.js';
import {
  PREVIEW_LABEL, PREVIEW_TODO_LABEL, isPreviewContainer, parseStackContainers, previewTodoId,
} from './verify.js';

export type PreviewWorkerPhase = 'linting' | 'building' | 'testing';

export interface PreviewWorkerJob {
  id: number;
  round: number;
  phase: PreviewWorkerPhase;
  home: string;
  logPath: string;
}

export interface PreviewWorkerSpawnResult {
  pid: number | null;
  error?: string;
}

export type PreviewWorkerSpawn = (job: PreviewWorkerJob) => PreviewWorkerSpawnResult;

export interface GitResult {
  status: number;
  stdout: string;
  stderr: string;
}

export type GitRun = (cwd: string, args: string[]) => GitResult;
export type GhRun = (cwd: string, args: string[]) => GitResult;

export interface PrState {
  number: number;
  url: string | null;
  state: 'OPEN' | 'CLOSED' | 'MERGED' | 'UNKNOWN';
  headSha: string | null;
  mergedAt?: string | null;
  /** Branch the PR merges into; null when gh did not say. */
  baseRefName?: string | null;
  /** The head lives in a fork: intec cannot push to it, so it never adopts such a PR. */
  isCrossRepository?: boolean;
  isDraft?: boolean;
}

export const PREVIEW_CANCEL_MAX_MS = 30_000;

export function execFileResult(command: string, args: string[], cwd: string, timeoutMs = 120_000): GitResult {
  try {
    const stdout = execFileSync(command, args, {
      cwd,
      encoding: 'utf-8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (e) {
    const error = e as { status?: number; stdout?: string | Buffer; stderr?: string | Buffer; message?: string };
    return {
      status: typeof error.status === 'number' ? error.status : 1,
      stdout: String(error.stdout ?? ''),
      stderr: String(error.stderr ?? error.message ?? ''),
    };
  }
}

export const defaultGit: GitRun = (cwd, args) => execFileResult('git', args, cwd);
export const defaultGh: GhRun = (cwd, args) => execFileResult('gh', args, cwd);

export function headSha(git: GitRun, worktree: string | null): string | null {
  if (!worktree) return null;
  const out = git(worktree, ['rev-parse', 'HEAD']);
  const sha = out.stdout.trim();
  return out.status === 0 && /^[0-9a-f]{7,64}$/.test(sha) ? sha : null;
}

export function branchOf(git: GitRun, item: TodoItem): string | null {
  if (item.branch) return item.branch;
  if (!item.worktreePath) return null;
  const out = git(item.worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = out.stdout.trim();
  return out.status === 0 && branch && branch !== 'HEAD' ? branch : null;
}

function parseGhJson(out: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(out) as Record<string, unknown>;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function viewPr(gh: GhRun, cwd: string, branch: string): { pr: PrState | null; error: string | null } {
  const out = gh(cwd, [
    'pr', 'view', branch, '--json', 'number,url,state,mergedAt,headRefOid,baseRefName,isCrossRepository,isDraft',
  ]);
  if (out.status !== 0) {
    const msg = (out.stderr || out.stdout).trim();
    if (/no pull requests found/i.test(msg)) return { pr: null, error: null };
    return { pr: null, error: msg || `gh exit ${out.status}` };
  }
  const json = parseGhJson(out.stdout);
  if (!json || typeof json.number !== 'number') return { pr: null, error: null };
  const state = json.state === 'OPEN' || json.state === 'CLOSED' || json.state === 'MERGED' ? json.state : 'UNKNOWN';
  return {
    pr: {
      number: json.number,
      url: typeof json.url === 'string' ? json.url : null,
      state,
      headSha: typeof json.headRefOid === 'string' ? json.headRefOid : null,
      mergedAt: typeof json.mergedAt === 'string' ? json.mergedAt : null,
      baseRefName: typeof json.baseRefName === 'string' && json.baseRefName ? json.baseRefName : null,
      isCrossRepository: json.isCrossRepository === true,
      isDraft: json.isDraft === true,
    },
    error: null,
  };
}

/**
 * Opens the PR for a branch that passed its tests, or adopts the one the worker already opened.
 * An adopted PR must target `base` from this repository; a draft is marked ready, because reaching
 * this point means the work is ready for a person to read.
 */
export function ensureReadyPr(input: {
  gh: GhRun;
  cwd: string;
  branch: string;
  base: string;
  title: string;
  body: string;
  existingPrNumber?: number;
}): { ok: true; pr: PrState; created: boolean } | { ok: false; blockedReason: BlockedReason; reason: string } {
  const viewed = viewPr(input.gh, input.cwd, input.branch);
  if (viewed.pr) {
    const pr = viewed.pr;
    if (pr.state === 'CLOSED') {
      return { ok: false, blockedReason: 'pr-closed', reason: `PR #${pr.number} đã đóng` };
    }
    if (pr.isCrossRepository) {
      return {
        ok: false,
        blockedReason: 'pr-foreign',
        reason: `PR #${pr.number} mở từ một fork, intec không đẩy được lên nhánh đó; đóng PR này rồi `
          + `intec todo unblock <id> để intec tự mở PR trong repo`,
      };
    }
    if (pr.baseRefName && pr.baseRefName !== input.base) {
      return {
        ok: false,
        blockedReason: 'pr-base-mismatch',
        reason: `PR #${pr.number} nhắm vào ${pr.baseRefName}, dự án cấu hình base ${input.base}; `
          + `đổi base bằng gh pr edit ${pr.number} --base ${input.base} rồi intec todo unblock <id>`,
      };
    }
    if (pr.state === 'OPEN' && pr.isDraft) {
      const ready = input.gh(input.cwd, ['pr', 'ready', String(pr.number)]);
      if (ready.status !== 0) {
        return {
          ok: false,
          blockedReason: 'push',
          reason: `gh pr ready ${pr.number} thất bại: ${(ready.stderr || ready.stdout).trim().slice(0, 240)}`,
        };
      }
      return { ok: true, pr: { ...pr, isDraft: false }, created: false };
    }
    return { ok: true, pr, created: false };
  }
  if (input.existingPrNumber) {
    return {
      ok: true,
      pr: { number: input.existingPrNumber, url: null, state: 'OPEN', headSha: null },
      created: false,
    };
  }
  const created = input.gh(input.cwd, [
    'pr', 'create', '--base', input.base, '--head', input.branch,
    '--title', input.title, '--body', input.body,
  ]);
  if (created.status !== 0) {
    return {
      ok: false,
      blockedReason: 'push',
      reason: `gh pr create thất bại: ${(created.stderr || created.stdout).trim().slice(0, 240)}`,
    };
  }
  const url = /(https?:\/\/\S+\/pull\/\d+)/.exec(created.stdout)?.[1] ?? null;
  const numMatch = url ? /\/pull\/(\d+)/.exec(url) : null;
  const pr: PrState = numMatch
    ? { number: Number(numMatch[1]), url, state: 'OPEN', headSha: null }
    : (viewPr(input.gh, input.cwd, input.branch).pr ?? { number: 0, url, state: 'OPEN', headSha: null });
  return { ok: true, pr, created: true };
}

export function previewBuildsDir(home: string): string {
  return path.join(home, '.config', 'intec', 'preview-builds');
}

export function previewBuildPidPath(home: string, id: number): string {
  return path.join(previewBuildsDir(home), `${id}.pid`);
}

export function writePreviewWorkerPid(home: string, id: number, pid: number): string {
  const file = previewBuildPidPath(home, id);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.writeFileSync(tmp, `${pid}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  return file;
}

export function readPreviewWorkerPid(home: string, id: number): number | null {
  const file = previewBuildPidPath(home, id);
  if (!fs.existsSync(file)) return null;
  try {
    const raw = fs.readFileSync(file, 'utf-8').trim();
    if (!raw) return null;
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw) as { pid?: unknown };
      return typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null;
    }
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function removePreviewWorkerPid(home: string, id: number): void {
  fs.rmSync(previewBuildPidPath(home, id), { force: true });
}

export function isPreviewPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function previewStepChildArgs(cli: string, job: PreviewWorkerJob): string[] {
  const args = [cli, 'todo', 'preview-step', String(job.id), `--round=${job.round}`, `--phase=${job.phase}`];
  if (path.resolve(job.home) !== path.resolve(os.homedir())) args.push('--home', job.home);
  return args;
}

export function defaultSpawnPreviewWorker(job: PreviewWorkerJob): PreviewWorkerSpawnResult {
  fs.mkdirSync(path.dirname(job.logPath), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(job.logPath, 'a', 0o600);
  try {
    const cli = process.argv[1];
    if (!cli) throw new Error('cannot locate the intec CLI to start a preview worker');
    const child = spawn(process.execPath, previewStepChildArgs(cli, job), {
      cwd: process.cwd(),
      detached: true,
      stdio: ['ignore', fd, fd],
      env: { ...process.env, INTEC_HOME: job.home },
    });
    child.unref();
    if (child.pid) writePreviewWorkerPid(job.home, job.id, child.pid);
    return { pid: child.pid ?? null };
  } finally {
    fs.closeSync(fd);
  }
}

export function defaultPreviewWorkerMatches(id: number, pid: number): boolean {
  try {
    const parts = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf-8').split('\0').filter(Boolean);
    const idx = parts.indexOf('preview-step');
    return idx > 0 && parts[idx - 1] === 'todo' && parts[idx + 1] === String(id);
  } catch {
    return process.platform !== 'linux';
  }
}

function defaultSleepSync(ms: number): void {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function defaultKillGroupOrPid(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    try { process.kill(pid, signal); } catch { /* dead */ }
  }
}

export function reclaimDeadPreviewWorkers(
  home: string,
  items: TodoItemWithPreview[],
  opts: { pidAlive?: (pid: number) => boolean; log?: (line: string) => void } = {},
): number[] {
  const alive = opts.pidAlive ?? isPreviewPidAlive;
  const reclaimed: number[] = [];
  for (const item of items) {
    const pid = item.preview?.workerPid ?? readPreviewWorkerPid(home, item.id);
    if (pid === null || pid === undefined || alive(pid)) continue;
    removePreviewWorkerPid(home, item.id);
    if (item.preview) {
      delete item.preview.workerPid;
      if (item.preview.testing?.pid && !alive(item.preview.testing.pid)) delete item.preview.testing.pid;
    }
    reclaimed.push(item.id);
    opts.log?.(`todo #${item.id}: đã thu hồi worker preview pid ${pid} không còn sống`);
  }
  const dir = previewBuildsDir(home);
  if (fs.existsSync(dir)) {
    const byId = new Map(items.map((it) => [it.id, it]));
    for (const file of fs.readdirSync(dir)) {
      const m = /^(\d+)\.pid$/.exec(file);
      if (!m) continue;
      const id = Number(m[1]);
      const item = byId.get(id);
      const pid = readPreviewWorkerPid(home, id);
      if (!item || item.state === 'cancelled' || item.state === 'approved' || (pid !== null && !alive(pid))) {
        removePreviewWorkerPid(home, id);
      }
    }
  }
  return reclaimed;
}

export interface KillPreviewWorkerOptions {
  pidAlive?: (pid: number) => boolean;
  killPid?: (pid: number, signal: NodeJS.Signals) => void;
  sleepSync?: (ms: number) => void;
  graceMs?: number;
  matchesPid?: (id: number, pid: number) => boolean;
  log?: (line: string) => void;
  now?: () => number;
}

export function killPreviewWorker(
  home: string,
  item: TodoItemWithPreview,
  dockerRunner: DockerPreviewRunner = realDockerPreviewRunner,
  opts: KillPreviewWorkerOptions = {},
): { killedPids: number[]; removedContainers: string[]; elapsedMs: number } {
  const now = opts.now ?? Date.now;
  const startedMs = now();
  const alive = opts.pidAlive ?? isPreviewPidAlive;
  const killPid = opts.killPid ?? defaultKillGroupOrPid;
  const sleep = opts.sleepSync ?? defaultSleepSync;
  const matches = opts.matchesPid ?? defaultPreviewWorkerMatches;
  const graceMs = Math.min(opts.graceMs ?? PREVIEW_CANCEL_KILL_GRACE_MS, PREVIEW_CANCEL_MAX_MS - 1000);

  const candidates = new Set<number>();
  if (typeof item.preview?.workerPid === 'number' && item.preview.workerPid > 0) candidates.add(item.preview.workerPid);
  const filePid = readPreviewWorkerPid(home, item.id);
  if (filePid !== null) candidates.add(filePid);
  if (typeof item.preview?.testing?.pid === 'number' && item.preview.testing.pid > 0) candidates.add(item.preview.testing.pid);

  const killedPids: number[] = [];
  for (const pid of candidates) {
    if (pid === process.pid || !matches(item.id, pid)) continue;
    if (alive(pid)) {
      killPid(pid, 'SIGTERM');
      killedPids.push(pid);
    }
  }
  if (killedPids.length > 0) {
    const deadline = startedMs + graceMs;
    const stepMs = Math.min(200, Math.max(25, Math.floor(graceMs / 10)));
    while (now() < deadline && killedPids.some((pid) => alive(pid))) sleep(stepMs);
    for (const pid of killedPids) if (alive(pid)) killPid(pid, 'SIGKILL');
  }
  removePreviewWorkerPid(home, item.id);
  if (item.preview) delete item.preview.workerPid;

  const removedSet = new Set<string>();
  const tryRm = (nameOrId: string) => {
    if (!nameOrId || removedSet.has(nameOrId)) return;
    const rm = rmPreviewContainer(nameOrId, dockerRunner);
    if (rm.ok) removedSet.add(nameOrId);
    else opts.log?.(`todo #${item.id}: không xoá được container ${nameOrId}: ${rm.error ?? 'unknown'}`);
  };
  if (item.preview?.buildContainerName) {
    tryRm(item.preview.buildContainerName);
    delete item.preview.buildContainerName;
  }
  const psRes = dockerRunner.exec('docker', [
    'ps', '-a', '--filter', `label=${PREVIEW_LABEL}=1`, '--filter', `label=${PREVIEW_TODO_LABEL}=${item.id}`, '--format', '{{json .}}',
  ]);
  if (psRes.ok) {
    for (const c of parseStackContainers(psRes.stdout)) {
      if (isPreviewContainer(c) && previewTodoId(c) === item.id) tryRm(c.name || c.id);
    }
  }
  return { killedPids, removedContainers: [...removedSet], elapsedMs: Math.max(0, now() - startedMs) };
}

export function cleanupPreviewResources(
  home: string,
  item: TodoItemWithPreview,
  docker: DockerPreviewRunner = realDockerPreviewRunner,
  log?: (line: string) => void,
  removeProxyRouteFn?: (opts: { home: string; todoId: number; runner?: DockerPreviewRunner }) => unknown,
): void {
  const alias = item.projects[0] ?? 'app';
  const round = Math.max(1, item.preview?.round ?? 1);
  for (let r = 1; r <= round; r++) rmPreviewContainer(previewContainerName(alias, item.id, r), docker);
  const psRes = docker.exec('docker', ['ps', '-a', '--filter', `${PREVIEW_TODO_LABEL}=${item.id}`, '--format', '{{.Names}}']);
  if (psRes.ok) {
    for (const name of psRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) rmPreviewContainer(name, docker);
  }
  for (const img of listPreviewImages(docker)) {
    if (Number(img.labels[PREVIEW_TODO_LABEL]) === item.id) rmPreviewImage(img.tag || img.id, docker);
  }
  removeProxyRouteFn?.({ home, todoId: item.id, runner: docker });
  deletePreviewLogs(home, item.id);
  removePreviewWorkerPid(home, item.id);
  log?.(`todo #${item.id}: đã dọn tài nguyên preview`);
}

export function cleanupExpiredBlockedPreviews(
  home: string,
  options: {
    now?: () => number;
    docker?: DockerPreviewRunner;
    log?: (line: string) => void;
    configOf?: (item: TodoItemWithPreview) => PreviewProjectConfig | null;
    removeProxyRoute?: (opts: { home: string; todoId: number; runner?: DockerPreviewRunner }) => unknown;
  } = {},
): number[] {
  const now = (options.now ?? Date.now)();
  const docker = options.docker ?? realDockerPreviewRunner;
  const cleaned: number[] = [];
  let reg = null as ReturnType<typeof loadRegistry>;
  try { reg = loadRegistry(home); } catch { reg = null; }
  const configOf = options.configOf ?? ((item) => reg?.sessions.find((s) => s.name === item.projects[0])?.preview ?? null);

  withLock(home, () => {
    const queue = loadTodosTolerant(home) as TodoQueueWithPreview;
    let changed = false;
    for (const item of queue.items) {
      if (item.state !== 'blocked' || !item.preview || item.preview.blockedReason === 'pr-closed') continue;
      const keepHours = configOf(item)?.previewKeepHours ?? 4;
      if (!item.preview.keepUntil) {
        item.preview.keepUntil = new Date(now + keepHours * 3600_000).toISOString();
        changed = true;
        continue;
      }
      const due = Date.parse(item.preview.keepUntil);
      if (Number.isFinite(due) && now >= due) {
        cleanupPreviewResources(home, item, docker, options.log, options.removeProxyRoute);
        delete item.preview.keepUntil;
        changed = true;
        cleaned.push(item.id);
      }
    }
    if (changed) saveTodos(home, queue as TodoQueue);
  });
  return cleaned;
}

export function pollOpenPrStates(
  home: string,
  options: {
    now?: () => number;
    gh?: GhRun;
    git?: GitRun;
    docker?: DockerPreviewRunner;
    prPollIntervalMin?: number;
    log?: (line: string) => void;
    removeProxyRoute?: (opts: { home: string; todoId: number; runner?: DockerPreviewRunner }) => unknown;
  } = {},
): number[] {
  const now = (options.now ?? Date.now)();
  const gh = options.gh ?? defaultGh;
  const git = options.git ?? defaultGit;
  const docker = options.docker ?? realDockerPreviewRunner;
  const pollIntervalMs = (options.prPollIntervalMin ?? 5) * 60_000;
  const polled: number[] = [];
  const candidates = loadTodosTolerant(home).items.filter((item) => {
    if (!item.preview || !item.worktreePath) return false;
    const state = projectPreviewState(item);
    if (state !== 'pr_open' && state !== 'ready') return false;
    const last = item.preview.lastPrPollAt ? Date.parse(item.preview.lastPrPollAt) : 0;
    return !Number.isFinite(last) || last === 0 || now - last >= pollIntervalMs;
  });

  for (const cand of candidates) {
    const branch = branchOf(git, cand);
    if (!branch || !cand.worktreePath) continue;
    const viewed = viewPr(gh, cand.worktreePath, branch);
    withLock(home, () => {
      const queue = loadTodosTolerant(home) as TodoQueueWithPreview;
      const item = queue.items.find((i) => i.id === cand.id);
      if (!item?.preview) return;
      item.preview.lastPrPollAt = new Date(now).toISOString();
      if (viewed.error) {
        item.preview.consecutivePrPollErrors = (item.preview.consecutivePrPollErrors ?? 0) + 1;
        options.log?.(`todo #${item.id}: poll PR lỗi (${item.preview.consecutivePrPollErrors}/3): ${viewed.error}`);
        saveTodos(home, queue as TodoQueue);
        return;
      }
      item.preview.consecutivePrPollErrors = 0;
      if (viewed.pr?.state === 'MERGED') {
        const from = projectPreviewState(item, queue);
        if (from === 'pr_open') {
          transitionPreviewState({ home, item, from: 'pr_open', to: 'ready', actor: 'queue', reason: 'pr-merged', now });
        }
        if (from === 'pr_open' || from === 'ready') {
          transitionPreviewState({ home, item, from: 'ready', to: 'merged', actor: 'queue', reason: 'pr-merged', now });
        } else {
          item.preview.phase = 'merged';
          item.state = 'done';
        }
        cleanupPreviewResources(home, item, docker, options.log, options.removeProxyRoute);
        polled.push(item.id);
      } else if (viewed.pr?.state === 'CLOSED') {
        transitionPreviewState({
          home, item, to: 'blocked', actor: 'queue', blockedReason: 'pr-closed',
          blockedMessage: `PR #${viewed.pr.number} đã bị đóng`, reason: 'pr-closed', now,
        });
        item.error = `PR #${viewed.pr.number} đã bị đóng`;
        cleanupPreviewResources(home, item, docker, options.log, options.removeProxyRoute);
        polled.push(item.id);
      }
      saveTodos(home, queue as TodoQueue);
    });
  }
  return polled;
}

export function checkPrCiStatus(input: {
  home: string;
  item: TodoItemWithPreview;
  gh: GhRun;
  now: number;
  sendFix?: (item: TodoItemWithPreview, text: string) => void;
}): 'pending' | 'ready' | 'fixing' | 'blocked-ci' {
  const { home, item, gh, now } = input;
  const prNum = item.preview?.prNumber;
  if (!prNum || !item.worktreePath) return 'pending';
  const out = gh(item.worktreePath, ['pr', 'checks', String(prNum), '--json', 'name,state,bucket']);
  if (out.status !== 0) return 'pending';
  let checks: { name?: string; state?: string; bucket?: string }[] = [];
  try {
    const parsed = JSON.parse(out.stdout);
    if (Array.isArray(parsed)) checks = parsed;
  } catch {
    return 'pending';
  }
  const hasPending = checks.some((c) => c.bucket === 'pending' || /pending|queued|in_progress/i.test(c.state ?? ''));
  const failed = checks.filter((c) => c.bucket === 'fail' || /fail|failure/i.test(c.state ?? ''));
  if (failed.length > 0) {
    const isInfra = failed.every((c) => /infra|runner|network|timed_out|cancelled/i.test(`${c.name ?? ''} ${c.state ?? ''}`));
    if (isInfra) return 'pending';
    let outcome: 'fixing' | 'blocked-ci' = 'fixing';
    withLock(home, () => {
      const queue = loadTodosTolerant(home) as TodoQueueWithPreview;
      const cur = queue.items.find((x) => x.id === item.id);
      if (!cur?.preview) return;
      cur.preview.counters.ci += 1;
      const summary = failed.map((c) => `${c.name ?? 'check'}: ${c.state ?? 'fail'}`).join(', ');
      if (cur.preview.counters.ci >= PREVIEW_COUNTER_CAPS.ci) {
        outcome = 'blocked-ci';
        transitionPreviewState({
          home, item: cur, to: 'blocked', actor: 'queue', blockedReason: 'ci',
          blockedMessage: `CI đỏ ${cur.preview.counters.ci}/${PREVIEW_COUNTER_CAPS.ci}: ${summary}`, reason: 'ci-fail', now,
        });
        cur.error = `ci: ${summary}`;
      } else {
        transitionPreviewState({ home, item: cur, to: 'fixing', actor: 'queue', reason: 'ci-fail', now });
        input.sendFix?.(cur, `CI PR #${prNum} thất bại:\n${summary}`);
      }
      saveTodos(home, queue as TodoQueue);
    });
    return outcome;
  }
  if (hasPending) return 'pending';
  withLock(home, () => {
    const queue = loadTodosTolerant(home) as TodoQueueWithPreview;
    const cur = queue.items.find((x) => x.id === item.id);
    if (!cur?.preview) return;
    cur.preview.counters.ci = 0;
    transitionPreviewState({ home, item: cur, to: 'ready', actor: 'queue', reason: 'ci-pass', now });
    saveTodos(home, queue as TodoQueue);
  });
  return 'ready';
}

export interface HealthResult {
  status: number;
  body?: string;
  headers?: Record<string, string | string[] | undefined>;
  error?: string;
  setCookie?: string[];
}

export type HealthProbe = (
  url: string,
  options: { insecure: boolean; caCertPath?: string; body?: string; method?: string; headers?: Record<string, string> },
) => Promise<HealthResult>;

export function previewHostnameFor(item: Pick<TodoItem, 'id' | 'projects'>, config: PreviewProjectConfig, home?: string): string {
  let globalCfg: ReturnType<typeof loadPreviewGlobalConfig> | undefined;
  if (home) { try { globalCfg = loadPreviewGlobalConfig(home); } catch { /* ignore */ } }
  return buildPreviewHostname(config, item.id, item.projects[0] ?? 'app', globalCfg);
}

export function httpsProbe(): HealthProbe {
  return (url, options) => new Promise<HealthResult>((resolve) => {
    let parsed: URL;
    try { parsed = new URL(url); } catch (e) {
      resolve({ status: 0, error: e instanceof Error ? e.message : String(e) });
      return;
    }
    const ca = options.caCertPath && fs.existsSync(options.caCertPath) ? fs.readFileSync(options.caCertPath, 'utf-8') : undefined;
    const lib = parsed.protocol === 'https:' ? https : http;
    const req = lib.request({
      method: options.method ?? 'GET',
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      headers: options.headers ?? {},
      timeout: 15_000,
      ...(parsed.protocol === 'https:' && ca ? { ca } : {}),
      ...(parsed.protocol === 'https:' && options.insecure ? { rejectUnauthorized: false } : {}),
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode ?? 0,
        body: Buffer.concat(chunks).toString('utf-8'),
        headers: response.headers,
        setCookie: ([] as string[]).concat(response.headers['set-cookie'] ?? []),
      }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ status: 0, error: e.message }));
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

const UNSAFE_SEED_SQL_RE = /\b(UPDATE|DELETE)\b(?![\s\S]*\bWHERE\b)/i;

export function assertSafeSeedSql(sql: string, prefix: string): void {
  for (const stmt of sql.split(';').map((s) => s.trim()).filter(Boolean)) {
    if (!/\b(UPDATE|DELETE)\b/i.test(stmt)) continue;
    if (UNSAFE_SEED_SQL_RE.test(stmt) || !stmt.includes(prefix)) {
      throw new Error(`seed từ chối UPDATE/DELETE không có WHERE tiền tố "${prefix}": ${stmt.slice(0, 120)}`);
    }
  }
}

export function seedStep(input: {
  home: string;
  item: TodoItemWithPreview;
  config: PreviewProjectConfig;
  containerName: string;
  round: number;
  runSeed?: (input: {
    home: string; item: TodoItemWithPreview; config: PreviewProjectConfig; containerName: string; prefix: string;
  }) => { ok: boolean; reason?: string; sqlCommands?: string[] };
}): { ok: true } | { ok: false; blockedReason: 'preview-config'; reason: string } {
  const prefix = DATA_PREFIX(input.item.id, input.round);
  if (!input.runSeed) return { ok: true };
  try {
    const res = input.runSeed({
      home: input.home, item: input.item, config: input.config, containerName: input.containerName, prefix,
    });
    for (const sql of res.sqlCommands ?? []) assertSafeSeedSql(sql, prefix);
    return res.ok ? { ok: true } : { ok: false, blockedReason: 'preview-config', reason: res.reason ?? 'seed thất bại' };
  } catch (e) {
    return { ok: false, blockedReason: 'preview-config', reason: e instanceof Error ? e.message : String(e) };
  }
}

export async function smokeProbe(input: {
  previewUrl: string;
  config: PreviewProjectConfig;
  expectedImageDigest?: string;
  authCreds: Pick<PreviewBasicAuthCredentials, 'username' | 'password'>;
  account?: PreviewTestAccount | null;
  caCertPath?: string;
  health: HealthProbe;
}): Promise<{ ok: true } | { ok: false; blockedReason?: BlockedReason; inconclusive?: boolean; reason: string }> {
  const headers: Record<string, string> = {
    authorization: `Basic ${Buffer.from(`${input.authCreds.username}:${input.authCreds.password}`).toString('base64')}`,
  };
  const probeOpts = { insecure: input.config.tlsFallbackInsecure === true, caCertPath: input.caCertPath, headers };
  const healthRes = await input.health(`${input.previewUrl}${input.config.healthPath}`, probeOpts);
  if (healthRes.status === 401 || healthRes.status === 403) {
    return { ok: false, blockedReason: 'proxy', reason: `proxy từ chối basic auth (${healthRes.status})` };
  }
  if (healthRes.status < 200 || healthRes.status >= 300) {
    return { ok: false, blockedReason: 'preview-config', reason: `smoke: ${input.config.healthPath} trả ${healthRes.status || healthRes.error || 'no response'}` };
  }
  if (input.expectedImageDigest) {
    const rawHeader = healthRes.headers?.['x-intec-image-digest'];
    const actual = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    const digestCheck = verifyProxyDigestHeader(actual, input.expectedImageDigest);
    if (!digestCheck.ok) return { ok: false, inconclusive: true, reason: digestCheck.reason };
  }
  if (input.config.apiOnly) {
    const hz = await input.health(`${input.previewUrl}/healthz`, probeOpts);
    if (hz.status < 200 || hz.status >= 300) {
      return { ok: false, blockedReason: 'preview-config', reason: `apiOnly thiếu /healthz (${hz.status || hz.error})` };
    }
    try {
      const json = JSON.parse(hz.body ?? '{}') as Record<string, unknown>;
      if (!json.commit || !json.imageDigest || !json.builtAt) {
        return { ok: false, blockedReason: 'preview-config', reason: '/healthz thiếu commit/imageDigest/builtAt' };
      }
      if (input.expectedImageDigest && json.imageDigest !== input.expectedImageDigest) {
        return { ok: false, inconclusive: true, reason: `/healthz imageDigest lệch (${String(json.imageDigest)})` };
      }
    } catch {
      return { ok: false, blockedReason: 'preview-config', reason: '/healthz không trả JSON hợp lệ' };
    }
  }
  if (input.config.loginPath && input.account) {
    const body = new URLSearchParams({ username: input.account.username, password: input.account.password }).toString();
    const loginRes = await input.health(`${input.previewUrl}${input.config.loginPath}`, {
      ...probeOpts, method: 'POST', body, headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
    });
    if (loginRes.status >= 400 || loginRes.status === 0) {
      return { ok: false, blockedReason: 'preview-config', reason: `smoke: đăng nhập app trả ${loginRes.status}` };
    }
    if (!loginRes.setCookie || loginRes.setCookie.length === 0) {
      return { ok: false, blockedReason: 'preview-config', reason: 'smoke: đăng nhập không đặt cookie phiên' };
    }
  }
  return { ok: true };
}

export function testerEnv(input: {
  previewUrl: string;
  account: PreviewTestAccount;
  caCertPath?: string;
  tlsFallbackInsecure?: boolean;
  base?: Record<string, string>;
}): Record<string, string> {
  return {
    ...(input.base ?? {}),
    QA_BASE_URL: input.previewUrl,
    QA_USERNAME: input.account.username,
    QA_PASSWORD: input.account.password,
    ...(!input.tlsFallbackInsecure && input.caCertPath
      ? { NODE_EXTRA_CA_CERTS: input.caCertPath, SSL_CERT_FILE: input.caCertPath }
      : {}),
  };
}

export function verdictHeaderFor(input: {
  item: TodoItemWithPreview; preview: PreviewData; config: PreviewProjectConfig; round: number;
  previewHost: string; testerModel: string; username: string; env: Record<string, string>; now: number; notTested?: string;
}): Record<string, string> {
  const { item, preview, config, round, previewHost, testerModel, username, env, now } = input;
  const header: Record<string, string> = {
    todo: String(item.id),
    project: item.projects[0] ?? '',
    branch: item.branch ?? '',
    tested_sha: preview.headSha ?? '',
    preview_host: previewHost,
    image_digest: preview.imageDigest ?? '',
    context_digest: preview.contextDigest ?? '',
    round: `${round}/${preview.maxRounds}`,
    tester_model: testerModel,
    test_account: username,
    time: new Date(now).toISOString(),
    be_sha: preview.beSha ?? 'unknown',
    be_image_digest: preview.beImageDigest ?? 'unknown',
    schema_fingerprint: preview.schemaFingerprint ?? 'unknown',
    base_sha: preview.baseSha ?? 'unknown',
    submodules: config.submodules ?? 'off',
    tls: config.tlsFallbackInsecure ? 'ignored' : 'caddy-internal',
    lint: preview.lint ?? 'none',
    env_fingerprint: preview.envFingerprint ?? computeEnvFingerprint(env),
    data_prefix: DATA_PREFIX(item.id, round),
    db_state: 'shared',
    not_tested: input.notTested ?? 'none',
    overall: 'inconclusive',
  };
  if (preview.sliceStatus === 'none') header.degraded = 'true';
  return header;
}

export function buildTesterPrompt(input: {
  item: TodoItemWithPreview; config: PreviewProjectConfig; preview: PreviewData; round: number;
  specItems: readonly VerifySpecItem[]; testerModel: string; reportDir: string;
}): string {
  const dataPrefix = DATA_PREFIX(input.item.id, input.round);
  const specLines = input.specItems.map((s) => (s.type === 'api'
    ? `- ${s.id} [api]: ${s.method} ${s.path} -> ${s.expectStatus}${s.auth ? ` (auth=${s.auth})` : ''}`
    : `- ${s.id} [ui]: ${s.steps.join(' -> ')} (expect: ${s.selector ?? s.expectText ?? ''})`));
  return [
    'Bạn là AI tester độc lập của hàng đợi intec. Bạn KHÔNG sửa code, KHÔNG commit, KHÔNG đổi cấu hình.',
    `Todo: #${input.item.id} ${input.item.name} | Project: ${input.item.projects.join(', ')} | Branch: ${input.item.branch ?? '(unknown)'}`,
    `Tested SHA: ${input.preview.headSha ?? '(unknown)'} | Image Digest: ${input.preview.imageDigest ?? '(unknown)'} | Round: ${input.round}/${input.preview.maxRounds}`,
    '',
    '## Biến môi trường: QA_BASE_URL, QA_USERNAME, QA_PASSWORD (không ghi mật khẩu vào báo cáo/URL/log).',
    '## Hợp đồng verify', ...specLines,
    '## Khu vực cấm', ...(input.config.forbiddenAreas?.length ? input.config.forbiddenAreas.map((a) => `- ${a}`) : ['- (không khai báo)']),
    '## Dữ liệu test',
    `Cảnh báo: dùng dữ liệu test, không phải môi trường thật. Chỉ tạo bản ghi với tiền tố "${dataPrefix}".`,
    '## Báo cáo bắt buộc',
    `Ghi ${path.join(input.reportDir, VERDICT_FILE)} đủ trường: ${REQUIRED_VERDICT_FIELDS.join(', ')}.`,
    ...(input.preview.sliceStatus === 'none' ? ['Ghi `degraded: true` vì host thiếu intec-preview.slice.'] : []),
  ].join('\n');
}

export function reportDirOf(worktree: string): string {
  return path.join(worktree, 'plans', 'reports');
}
