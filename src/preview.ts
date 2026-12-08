import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import http from 'node:http';
import os from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import {
  CoolifyApiError, deploymentBelongsTo, envFingerprint, httpCoolifyAdapter, loadCoolifyConnection,
  loadTestAccount, previewBaseUrl, previewHost,
  type CoolifyAdapter, type CoolifyConnection, type CoolifyConnectionRead, type CoolifyProjectConfig,
  type DeploymentInfo, type FetchLike, type PreviewCreateResult,
} from './coolify.js';
import type { TodoItem, TodoQueue } from './todos.js';

/**
 * The optional `preview` substate of a todo: the queue pushes the task branch, opens a draft PR,
 * asks Coolify to build a preview at the exact head SHA, runs an AI tester against it, loops the
 * worker for fixes and finally marks the PR ready. Nothing here creates a new top-level todo state;
 * a Coolify todo simply waits in `work-done` until its preview flow concludes.
 */

export type PreviewPhase =
  | 'pr-draft' | 'preview-building' | 'ai-testing' | 'fixing' | 'reviewing' | 'pr-ready';

export const PREVIEW_PHASES: readonly PreviewPhase[] = [
  'pr-draft', 'preview-building', 'ai-testing', 'fixing', 'reviewing', 'pr-ready',
];

export type PreviewBlockReason = 'infrastructure' | 'test fail' | 'PR closed' | 'coolify-config' | 'auth' | 'pr-in-use';

export const PREVIEW_BLOCK_PREFIX = 'blocked:';

export type TestVerdict = 'pass' | 'fail' | 'inconclusive';

/** Everything the queue remembers about one todo's preview; absent means "not a Coolify todo". */
export interface TodoPreview {
  phase: PreviewPhase;
  prNumber?: number;
  prUrl?: string;
  headSha?: string;
  deploymentUuid?: string;
  deploymentUrl?: string;
  previewHost?: string;
  previewUrl?: string;
  /** Tester runs already consumed for this todo. */
  round: number;
  maxRounds: number;
  /** Clock start of the current SHA's build; cleared once the deployment concluded (R7). */
  buildStartedAt?: string;
  buildFinishedAt?: string;
  lastPollAt?: string;
  consecutiveApiFailures?: number;
  warned75?: boolean;
  blockedReason?: PreviewBlockReason;
  /** A tester child in flight; its blob is what limits one tester per backend (D7). */
  testing?: { pid?: number; startedAt: string; deploymentUuid: string; sha: string; round: number };
  lastTest?: { deploymentUuid: string; sha: string; verdict: TestVerdict; at: string; counted: boolean; reason?: string };
  /** Baseline the next run compares against so a redeploy during a run is inconclusive (R8e). */
  baseline?: { beSha: string | null; beDeploymentUuid: string | null; dbSchemaVersion: string | null };
  /** Consecutive inconclusive runs that were not counted (R8e caps the retries). */
  inconclusive?: number;
  /** Preview deletion has been requested; the call stays idempotent. */
  cleanedAt?: string;
  logPath?: string;
}

export interface PreviewStore {
  /** Fresh snapshot of this todo, or null when the todo is gone. */
  read(): TodoItem | null;
  /** Applies `mutate` under the queue lock and saves; returns the stored item. */
  update(mutate: (item: TodoItem, queue: TodoQueue) => boolean | void): TodoItem | null;
  /** Whole-queue snapshot, read-only. */
  snapshot(): TodoQueue;
}

export interface GitResult {
  status: number;
  stdout: string;
  stderr: string;
}

export type GitRun = (cwd: string, args: string[]) => GitResult;
export type GhRun = (cwd: string, args: string[]) => GitResult;

export interface HealthResult {
  status: number;
  /** Set when the request never completed; a health check that cannot connect fails. */
  error?: string;
  setCookie?: string[];
}

export type HealthProbe = (url: string, options: { insecure: boolean; body?: string; method?: string; headers?: Record<string, string> }) => Promise<HealthResult>;

export interface TesterSpawnResult {
  pid: number | null;
  error?: string;
}

export type TesterSpawn = (job: { id: number; round: number; home: string; logPath: string }) => TesterSpawnResult;

export interface PreviewOptions {
  /** Test seam: the adapter built from the connection. */
  adapter?: (connection: CoolifyConnection) => CoolifyAdapter;
  git?: GitRun;
  gh?: GhRun;
  health?: HealthProbe;
  spawnTester?: TesterSpawn;
  /** Test seam: hand the fix request to the worker instead of running the real send. */
  sendFix?: (item: TodoItem, text: string) => void;
  pidAlive?: (pid: number) => boolean;
  configOf?: (item: TodoItem) => CoolifyProjectConfig | null;
  /** The queue's review master switch, so a pass knows when `gh pr ready` may run. */
  reviewEnabled?: (item: TodoItem) => boolean;
  /** Home the connection is read from; `todos.ts` passes the queue's home. */
  homeForRead?: string;
  now?: () => number;
  log?: (line: string) => void;
  fetchImpl?: FetchLike;
}

// ---------------------------------------------------------------------------
// shell seams

/** One sync exec; kept behind a seam so tests never start git or gh. */
export function execFileResult(command: string, args: string[], cwd: string, timeoutMs = 120_000): GitResult {
  try {
    const stdout = execFileSync(command, args, { cwd, encoding: 'utf-8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] });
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

/** `git rev-parse HEAD` in the worker's worktree, or null while it cannot be read. */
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

/** The host a preview is served from, so TLS leniency is scoped to it and nothing else (R8). */
export function previewHostname(item: TodoItem, config: CoolifyProjectConfig): string | null {
  if (item.preview?.previewHost) return item.preview.previewHost;
  const prNumber = item.preview?.prNumber;
  return prNumber ? previewHost(config, prNumber) : null;
}

function isPreviewHost(hostname: string, config: CoolifyProjectConfig, item: TodoItem): boolean {
  const expected = previewHostname(item, config);
  if (expected && hostname === expected) return true;
  // The configured tenant prefix is the documented shape of every preview host, so a sibling PR
  // host belonging to the same test tenant is still our test infrastructure.
  if (config.tenantHostPrefix) return hostname.split('.')[0] === config.tenantHostPrefix;
  return false;
}

/** Real HTTPS probe with certificate leniency limited to the project's own preview hosts. */
export function httpsProbe(config: CoolifyProjectConfig, item: TodoItem): HealthProbe {
  return (url, options) => new Promise<HealthResult>((resolve) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch (e) {
      resolve({ status: 0, error: e instanceof Error ? e.message : String(e) });
      return;
    }
    const insecure = parsed.protocol === 'https:' && isPreviewHost(parsed.hostname, config, item);
    const lib = parsed.protocol === 'https:' ? https : http;
    const request = lib.request({
      method: options.method ?? 'GET',
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      headers: options.headers ?? {},
      // Certificate leniency applies only to the preview host checked just above.
      ...(insecure ? { rejectUnauthorized: false } : {}),
      timeout: 15_000,
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode ?? 0,
        setCookie: ([] as string[]).concat(response.headers['set-cookie'] ?? []),
      }));
    });
    request.on('timeout', () => request.destroy(new Error('timeout')));
    request.on('error', (e) => resolve({ status: 0, error: e.message }));
    if (options.body !== undefined) request.write(options.body);
    request.end();
  });
}

// ---------------------------------------------------------------------------
// PR plumbing (only the queue pushes, R4)

export interface PrState {
  number: number;
  url: string | null;
  state: 'OPEN' | 'CLOSED' | 'MERGED' | 'UNKNOWN';
  headSha: string | null;
  isDraft: boolean;
}

function parseGhJson(out: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(out) as Record<string, unknown>;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** `gh pr view <branch>`; a branch with no PR yet is `null`, not an error. */
export function viewPr(gh: GhRun, cwd: string, branch: string): PrState | null {
  const out = gh(cwd, ['pr', 'view', branch, '--json', 'number,url,state,headRefOid,isDraft']);
  if (out.status !== 0) return null;
  const json = parseGhJson(out.stdout);
  if (!json || typeof json.number !== 'number') return null;
  const state = json.state === 'OPEN' || json.state === 'CLOSED' || json.state === 'MERGED' ? json.state : 'UNKNOWN';
  return {
    number: json.number,
    url: typeof json.url === 'string' ? json.url : null,
    state,
    headSha: typeof json.headRefOid === 'string' ? json.headRefOid : null,
    isDraft: json.isDraft === true,
  };
}

export function pushBranch(git: GitRun, worktree: string, branch: string): GitResult {
  return git(worktree, ['push', '-u', 'origin', branch]);
}

/** Creates the draft PR, or reuses the open one for the same branch (R4). */
export function ensureDraftPr(
  gh: GhRun, cwd: string, input: { branch: string; base: string; title: string; body: string },
): { pr: PrState | null; error: string | null; created: boolean } {
  const existing = viewPr(gh, cwd, input.branch);
  if (existing && existing.state === 'OPEN') return { pr: existing, error: null, created: false };
  if (existing && existing.state !== 'OPEN') {
    // A closed or merged PR is a business rule, not a reason to open a second one for the branch.
    return { pr: existing, error: null, created: false };
  }
  const created = gh(cwd, [
    'pr', 'create', '--draft', '--base', input.base, '--head', input.branch,
    '--title', input.title, '--body', input.body,
  ]);
  if (created.status !== 0) {
    return { pr: null, error: `gh pr create failed: ${(created.stderr || created.stdout).trim().slice(0, 300)}`, created: false };
  }
  const url = /(https?:\/\/\S+\/pull\/\d+)/.exec(created.stdout)?.[1] ?? null;
  const number = url ? Number(/\/pull\/(\d+)/.exec(url)?.[1]) : null;
  const pr = number ? { number, url, state: 'OPEN' as const, headSha: null, isDraft: true } : null;
  return { pr: pr ?? viewPr(gh, cwd, input.branch), error: null, created: true };
}

export function markPrReady(gh: GhRun, cwd: string, prNumber: number): string | null {
  const out = gh(cwd, ['pr', 'ready', String(prNumber)]);
  return out.status === 0 ? null : `gh pr ready failed: ${(out.stderr || out.stdout).trim().slice(0, 300)}`;
}

// ---------------------------------------------------------------------------
// preview lifecycle

export function previewBlocked(item: TodoItem, reason: PreviewBlockReason): boolean {
  return item.preview?.blockedReason === reason;
}

/** The reason text the dashboard, `todo show` and notify show after `blocked`. */
export function blockLabel(item: TodoItem): string | null {
  return previewLabel(item.preview);
}

export function previewLabel(preview: TodoPreview | undefined): string | null {
  if (!preview) return null;
  if (preview.blockedReason) {
    return preview.blockedReason === 'test fail'
      ? `test fail ${preview.round}/${preview.maxRounds}`
      : preview.blockedReason;
  }
  switch (preview.phase) {
    case 'pr-draft': return 'pr-draft';
    case 'preview-building': return 'preview-building';
    case 'ai-testing': return `ai-testing ${Math.min(preview.round + 1, preview.maxRounds)}/${preview.maxRounds}`;
    case 'fixing': return `fixing ${Math.min(preview.round, preview.maxRounds)}/${preview.maxRounds}`;
    case 'reviewing': return 'reviewing';
    case 'pr-ready': return 'pr-ready';
    default: return null;
  }
}

/** Blocks the todo and records why; every later pass sees a terminal preview and does nothing. */
function block(
  store: PreviewStore,
  reason: PreviewBlockReason,
  message: string,
  log: (line: string) => void,
): TodoItem | null {
  const item = store.update((current) => {
    const preview = current.preview ?? blankPreview();
    current.preview = { ...preview, blockedReason: reason };
    current.state = 'blocked';
    current.error = reason === 'test fail'
      ? `test fail ${preview.round}/${preview.maxRounds}`
      : `preview: ${message}`;
  });
  log(`todo #${(item?.id ?? 0)}: preview blocked (${reason}) — ${message}`);
  return item;
}

export function blankPreview(maxRounds = 3): TodoPreview {
  return { phase: 'pr-draft', round: 0, maxRounds };
}

/** Only this one preview of this one application may be deleted; anything else is refused (R11). */
export function assertCleanupAllowed(config: CoolifyProjectConfig, appUuid: string, prNumber: number): void {
  if (!Number.isInteger(prNumber) || prNumber <= 0) throw new Error(`invalid pull request id ${String(prNumber)}`);
  if (appUuid !== config.appUuid) {
    throw new Error(`refusing to delete a preview of application ${appUuid} (this todo owns ${config.appUuid})`);
  }
}

/** Deletes the todo's preview; 404 means already gone, and a failure only warns (R11/D8). */
export async function cleanupPreview(
  adapter: CoolifyAdapter,
  config: CoolifyProjectConfig,
  prNumber: number,
  log: (line: string) => void,
): Promise<'deleted' | 'missing' | 'failed'> {
  try {
    assertCleanupAllowed(config, config.appUuid, prNumber);
    const result = await adapter.deletePreview(config.appUuid, prNumber);
    log(`todo: preview của PR #${prNumber} ${result === 'missing' ? 'đã bị xoá trước đó' : 'đã gửi lệnh xoá'}`);
    return result;
  } catch (e) {
    log(`todo: xoá preview PR #${prNumber} lỗi (chỉ cảnh báo): ${e instanceof Error ? e.message : String(e)}`);
    return 'failed';
  }
}

// ---------------------------------------------------------------------------
// the machine, one step per pass

interface MachineContext {
  item: TodoItem;
  config: CoolifyProjectConfig;
  connection: CoolifyConnection;
  adapter: CoolifyAdapter;
  store: PreviewStore;
  git: GitRun;
  gh: GhRun;
  health: HealthProbe;
  spawnTester: TesterSpawn;
  sendFix: (item: TodoItem, text: string) => void;
  pidAlive: (pid: number) => boolean;
  reviewEnabled: (item: TodoItem) => boolean;
  configOfFor: (item: TodoItem) => CoolifyProjectConfig | null;
  now: () => number;
  log: (line: string) => void;
  home: string;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** A change to the preview blob that only applies while the deployment it describes is current. */
function updatePreview(
  store: PreviewStore,
  expect: { deploymentUuid?: string; sha?: string },
  mutate: (preview: TodoPreview, item: TodoItem) => void,
): TodoItem | null {
  return store.update((item) => {
    if (!item.preview) return;
    if (expect.sha && item.preview.headSha !== expect.sha) return;
    if (expect.deploymentUuid && item.preview.deploymentUuid !== expect.deploymentUuid) return;
    mutate(item.preview, item);
  });
}

export interface PreviewAdvance {
  item: TodoItem | null;
  /** What the pass did, for logs and the run report. */
  action: string;
}

/**
 * One step of the preview flow for one todo. Network, git and gh calls happen outside the queue
 * lock; every write re-checks the SHA/deployment it was computed for, so a slow poll can never
 * overwrite a newer build.
 */
export async function drivePreview(store: PreviewStore, options: PreviewOptions = {}): Promise<PreviewAdvance> {
  const start = store.read();
  if (!start) return { item: null, action: 'missing' };
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const git = options.git ?? defaultGit;
  const gh = options.gh ?? defaultGh;
  const configOf = options.configOf ?? (() => null);
  const config = configOf(start);
  if (!config) {
    // The block was removed from the registry: nothing to drive, and nothing to block.
    return { item: start, action: 'no-config' };
  }
  const read: CoolifyConnectionRead = loadCoolifyConnection(options.homeForRead ?? homedir());
  if (!read.connection) {
    if (start.preview?.cleanedAt) return { item: start, action: 'cleaned' };
    block(store, 'coolify-config', read.error ?? 'chưa cấu hình kết nối Coolify', log);
    return { item: store.read(), action: 'blocked-coolify-config' };
  }

  const ctx: MachineContext = {
    item: start,
    config,
    connection: read.connection,
    adapter: (options.adapter ?? defaultAdapterFactory(read.connection))(read.connection),
    store,
    git,
    gh,
    health: options.health ?? httpsProbe(config, start),
    spawnTester: options.spawnTester ?? defaultSpawnTester,
    sendFix: options.sendFix ?? (() => { throw new Error('sendFix seam missing'); }),
    pidAlive: options.pidAlive ?? ((pid) => pid > 0),
    reviewEnabled: options.reviewEnabled ?? (() => false),
    configOfFor: configOf,
    now,
    log,
    home: options.homeForRead ?? homedir(),
  };
  return step(ctx);
}

function homedir(): string {
  return os.homedir();
}

function defaultAdapterFactory(connection: CoolifyConnection) {
  return (_conn: CoolifyConnection): CoolifyAdapter => httpCoolifyAdapter(connection);
}

async function step(ctx: MachineContext): Promise<PreviewAdvance> {
  const { item, config, store } = ctx;

  // A person settled the todo: cancel a live build and delete the preview, keep the draft PR.
  if (item.state === 'approved' || item.state === 'cancelled') {
    return { item: await settleCleanup(ctx), action: 'cleanup' };
  }
  if (item.state === 'blocked' && item.preview?.blockedReason) return { item, action: 'blocked' };

  const preview = item.preview ?? blankPreview(config.maxTestRounds);
  if (!item.preview) {
    store.update((current) => { current.preview = { ...preview }; });
  }
  if (preview.phase === 'pr-ready') return { item, action: 'ready' };

  // A test pass hands the todo to the existing review machinery; finish when it concludes.
  if (item.state === 'done' && preview.phase === 'reviewing') {
    return finishReview(ctx);
  }

  // Everything below needs a settled verify (IK-9 runs first, R4) and the worker's worktree.
  if (item.state !== 'work-done') return { item, action: 'waiting' };
  if (!item.worktreePath) return { item, action: 'no-worktree' };

  const sha = headSha(ctx.git, item.worktreePath);
  if (!sha) return { item, action: 'no-sha' };

  if (!preview.headSha) return beginPreview(ctx, sha);

  if (sha !== preview.headSha) {
    // A fix round (or a foreign commit) moved the branch: discard old results, build the new SHA.
    return replacePreview(ctx, sha, preview);
  }

  if (preview.phase === 'fixing') {
    // The worker committed its fix; verify re-ran and passed, so push and rebuild this SHA.
    return replacePreview(ctx, sha, preview, { reuseSha: true });
  }

  if (preview.phase === 'ai-testing' && preview.testing) {
    return reconcileTester(ctx, preview);
  }

  return pollPreview(ctx, preview);
}

async function settleCleanup(ctx: MachineContext): Promise<TodoItem | null> {
  const { item, config, store, now, log } = ctx;
  const preview = item.preview;
  if (!preview || preview.cleanedAt) return item;
  // A cancelled todo keeps its draft PR but never keeps a running deployment (R12).
  if (preview.deploymentUuid && !preview.buildFinishedAt && item.state === 'cancelled') {
    try {
      await ctx.adapter.cancelDeployment(preview.deploymentUuid);
      log(`todo #${item.id}: đã huỷ deployment ${preview.deploymentUuid} của todo bị cancel`);
    } catch (e) {
      log(`todo #${item.id}: huỷ deployment lỗi (chỉ cảnh báo): ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (preview.prNumber) {
    await cleanupPreview(ctx.adapter, config, preview.prNumber, (line) => log(`todo #${item.id}: ${line}`));
  }
  return store.update((current) => {
    if (!current.preview) return;
    current.preview = { ...current.preview, cleanedAt: iso(now()) };
  });
}

/** `gh pr ready` once the review passed (or is disabled), then report the ready PR (R10). */
function finishReview(ctx: MachineContext): PreviewAdvance {
  const { item, store, gh, log } = ctx;
  const preview = item.preview;
  if (!preview?.prNumber) return { item, action: 'no-pr' };
  const reviewEnabled = ctx.reviewEnabled(item);
  const review = item.review;
  const agreed = review?.state === 'agreed';
  if (reviewEnabled && review?.state === 'blocked') {
    // R10: a review that asks for changes after a test pass returns to the fix loop and retests;
    // the review's own rounds limit already decided it could not agree, and this is not a test round.
    const findings = [...review.messages].reverse().find((mail) => mail.from === 'reviewer' && mail.kind === 'findings');
    const request = [
      `Reviewer yêu cầu sửa sau khi AI test đã pass (todo #${item.id}).`,
      findings?.text ? findings.text : review.error ?? 'xem mail review trong intec todo show',
      '',
      'Sửa và commit; queue sẽ push SHA mới rồi test lại.',
    ].join('\n');
    try {
      ctx.sendFix(item, request);
    } catch (e) {
      block(store, 'infrastructure', `không gửi được findings review: ${e instanceof Error ? e.message : String(e)}`, log);
      return { item: store.read(), action: 'blocked-review-fix' };
    }
    return {
      item: store.update((current) => {
        if (!current.preview) return;
        current.preview = { ...current.preview, phase: 'fixing' };
      }),
      action: 'review-fix',
    };
  }
  if (reviewEnabled && !agreed) return { item, action: 'review-pending' };
  const failure = markPrReady(gh, item.worktreePath as string, preview.prNumber);
  if (failure) {
    block(store, 'infrastructure', failure, log);
    return { item: store.read(), action: 'blocked-pr-ready' };
  }
  return {
    item: store.update((current) => {
      if (!current.preview) return;
      current.preview = { ...current.preview, phase: 'pr-ready' };
      current.state = 'done';
      current.error = null;
    }),
    action: 'pr-ready',
  };
}

async function beginPreview(ctx: MachineContext, sha: string): Promise<PreviewAdvance> {
  const { item, config, store, git, gh, now, log } = ctx;
  const branch = branchOf(git, item);
  if (!branch) {
    block(store, 'infrastructure', 'không đọc được branch của worktree', log);
    return { item: store.read(), action: 'blocked-no-branch' };
  }
  const pushed = pushBranch(git, item.worktreePath as string, branch);
  if (pushed.status !== 0) {
    block(store, 'infrastructure', `git push failed: ${(pushed.stderr || pushed.stdout).trim().slice(0, 300)}`, log);
    return { item: store.read(), action: 'blocked-push' };
  }
  const created = ensureDraftPr(gh, item.worktreePath as string, {
    branch,
    base: config.base,
    title: item.name,
    body: `Draft PR do intec tạo cho todo #${item.id}.\n\nProject: ${item.projects.join(', ')}\n`,
  });
  const pr = created.pr;
  if (!pr) {
    block(store, 'infrastructure', created.error ?? 'không tạo được draft PR', log);
    return { item: store.read(), action: 'blocked-pr-create' };
  }
  if (pr.state !== 'OPEN') {
    block(store, 'PR closed', `PR #${pr.number} đang ${pr.state}`, log);
    return { item: store.read(), action: 'blocked-pr-closed' };
  }
  // One todo <-> one branch <-> one PR: a branch shared with another todo is refused (R12).
  const other = store.snapshot().items.find((entry) => entry.id !== item.id && entry.preview?.prNumber === pr.number);
  if (other) {
    block(store, 'pr-in-use', `PR #${pr.number} đã thuộc todo #${other.id}`, log);
    return { item: store.read(), action: 'blocked-pr-in-use' };
  }
  const saved = store.update((current) => {
    current.preview = {
      ...(current.preview ?? blankPreview(config.maxTestRounds)),
      phase: 'preview-building',
      prNumber: pr.number,
      ...(pr.url ? { prUrl: pr.url } : {}),
      headSha: sha,
      buildStartedAt: iso(now()),
      round: 0,
      maxRounds: config.maxTestRounds,
      consecutiveApiFailures: 0,
      warned75: false,
    };
    current.state = 'work-done';
    current.error = null;
  });
  return requestBuild(ctx, saved, sha, pr.number);
}

async function replacePreview(
  ctx: MachineContext,
  sha: string,
  preview: TodoPreview,
  extra: { reuseSha?: boolean } = {},
): Promise<PreviewAdvance> {
  const { item, store, git, now, log } = ctx;
  const branch = branchOf(git, item);
  if (!branch) {
    block(store, 'infrastructure', 'không đọc được branch của worktree', log);
    return { item: store.read(), action: 'blocked-no-branch' };
  }
  // A newer SHA while the old deployment still builds: cancel it first, then create the new one.
  if (preview.deploymentUuid && !preview.buildFinishedAt) {
    try {
      await ctx.adapter.cancelDeployment(preview.deploymentUuid);
    } catch (e) {
      log(`todo #${item.id}: huỷ deployment cũ lỗi (bỏ qua): ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (!extra.reuseSha) {
    const pushed = pushBranch(git, item.worktreePath as string, branch);
    if (pushed.status !== 0) {
      block(store, 'infrastructure', `git push failed: ${(pushed.stderr || pushed.stdout).trim().slice(0, 300)}`, log);
      return { item: store.read(), action: 'blocked-push' };
    }
    log(`todo #${item.id}: branch ${branch} có SHA mới ${sha.slice(0, 8)} — bỏ kết quả cũ, build lại`);
  }
  if (!preview.prNumber) return beginPreview(ctx, sha);
  const saved = store.update((current) => {
    if (!current.preview || current.preview.headSha === sha) return;
    const next: TodoPreview = {
      phase: 'preview-building',
      prNumber: current.preview.prNumber,
      prUrl: current.preview.prUrl,
      headSha: sha,
      buildStartedAt: iso(now()),
      round: current.preview.round,
      maxRounds: current.preview.maxRounds,
      warned75: false,
      consecutiveApiFailures: 0,
      lastPollAt: iso(now()),
      ...(current.preview.testing ? { testing: current.preview.testing } : {}),
      ...(current.preview.lastTest ? { lastTest: current.preview.lastTest } : {}),
      ...(current.preview.baseline ? { baseline: current.preview.baseline } : {}),
      ...(current.preview.previewHost ? { previewHost: current.preview.previewHost } : {}),
      ...(current.preview.previewUrl ? { previewUrl: current.preview.previewUrl } : {}),
    };
    current.preview = next;
  });
  return requestBuild(ctx, saved, sha, preview.prNumber);
}

async function requestBuild(
  ctx: MachineContext,
  item: TodoItem | null,
  sha: string,
  prNumber: number,
): Promise<PreviewAdvance> {
  const { config, store, now, log } = ctx;
  if (!item?.preview) return { item, action: 'lost' };
  let created: PreviewCreateResult;
  try {
    created = await ctx.adapter.createPreview(config.appUuid, { pullRequestId: prNumber, commit: sha });
  } catch (e) {
    const reason: PreviewBlockReason = e instanceof CoolifyApiError && e.kind === 'auth' ? 'auth' : 'infrastructure';
    block(store, reason, `POST previews lỗi: ${e instanceof Error ? e.message : String(e)}`, log);
    return { item: store.read(), action: reason === 'auth' ? 'blocked-auth' : 'blocked-api' };
  }
  const host = created.previewUrl ? safeHost(created.previewUrl) : previewHost(config, prNumber);
  const saved = store.update((current) => {
    if (!current.preview || current.preview.headSha !== sha) return;
    current.preview = {
      ...current.preview,
      deploymentUuid: created.deploymentUuid,
      ...(created.previewUrl ? { deploymentUrl: created.previewUrl } : {}),
      ...(host ? { previewHost: host } : {}),
      ...(host ? { previewUrl: previewBaseUrl(host, config) } : {}),
      lastPollAt: iso(now()),
      consecutiveApiFailures: 0,
    };
  });
  log(`todo #${item.id}: preview PR #${prNumber} @ ${sha.slice(0, 8)} → deployment ${created.deploymentUuid}`);
  return { item: saved, action: 'requested-build' };
}

function safeHost(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

function pollDue(preview: TodoPreview, config: CoolifyProjectConfig, now: number): boolean {
  const last = preview.lastPollAt ? Date.parse(preview.lastPollAt) : 0;
  return !Number.isFinite(last) || last === 0 || now - last >= config.fallbackPollMin * 60_000;
}

async function pollPreview(ctx: MachineContext, preview: TodoPreview): Promise<PreviewAdvance> {
  const { item, config, store, now, log } = ctx;
  if (!preview.deploymentUuid || !preview.prNumber) {
    // A preview request was never acknowledged; ask again instead of waiting forever.
    return requestBuild(ctx, item, preview.headSha as string, preview.prNumber ?? 0);
  }
  const timeoutAt = preview.buildStartedAt
    ? Date.parse(preview.buildStartedAt) + config.previewTimeoutMin * 60_000
    : null;
  if (timeoutAt && !preview.buildFinishedAt) {
    if (now() > timeoutAt) {
      block(store, 'infrastructure', `preview quá ${config.previewTimeoutMin} phút chưa xong`, log);
      return { item: store.read(), action: 'blocked-timeout' };
    }
    if (!preview.warned75 && now() > timeoutAt - config.previewTimeoutMin * 60_000 * 0.25) {
      store.update((current) => {
        if (current.preview) current.preview = { ...current.preview, warned75: true };
      });
      log(`todo #${item.id}: preview đã dùng 75% của ${config.previewTimeoutMin} phút`);
    }
  }
  if (!pollDue(preview, config, now())) return { item, action: 'waiting-poll' };

  let deployment: DeploymentInfo;
  try {
    deployment = await ctx.adapter.getDeployment(preview.deploymentUuid);
  } catch (e) {
    const kind = e instanceof CoolifyApiError ? e.kind : 'http';
    if (kind === 'auth') {
      block(store, 'auth', 'Coolify từ chối token (401/403)', log);
      return { item: store.read(), action: 'blocked-auth' };
    }
    if (kind === 'not-found') {
      // The preview vanished (deleted outside the flow): rebuild it at the current SHA.
      return replacePreview(ctx, preview.headSha as string, preview, { reuseSha: true });
    }
    const failures = (preview.consecutiveApiFailures ?? 0) + 1;
    const saved = updatePreview(store, { deploymentUuid: preview.deploymentUuid }, (current) => {
      current.consecutiveApiFailures = failures;
      current.lastPollAt = iso(now());
    });
    if (failures >= 3) {
      block(store, 'infrastructure', `đọc deployment lỗi 3 lần liên tiếp: ${e instanceof Error ? e.message : String(e)}`, log);
      return { item: store.read(), action: 'blocked-api' };
    }
    log(`todo #${item.id}: đọc deployment lỗi lần ${failures}/3 — sẽ thử lại`);
    return { item: saved, action: 'poll-error' };
  }

  // Decide only from REST, and only for this app, this PR and this exact SHA (R6).
  if (!deploymentBelongsTo(deployment, config.appUuid, preview.prNumber)
    || (deployment.commit && deployment.commit !== preview.headSha)
    || (deployment.pullRequestId !== null && deployment.pullRequestId !== preview.prNumber)) {
    log(`todo #${item.id}: bỏ qua deployment ${deployment.uuid} (commit/PR không khớp SHA ${String(preview.headSha).slice(0, 8)})`);
    store.update((current) => {
      if (current.preview) current.preview = { ...current.preview, lastPollAt: iso(now()) };
    });
    return { item, action: 'ignored-stale-deployment' };
  }

  if (deployment.status === 'failed' || deployment.status === 'cancelled-by-user') {
    block(store, 'infrastructure', `deployment ${deployment.status}${deployment.deploymentUrl ? ` · ${deployment.deploymentUrl}` : ''}`, log);
    return { item: store.read(), action: 'blocked-build' };
  }

  if (deployment.status !== 'finished') {
    const saved = updatePreview(store, { deploymentUuid: preview.deploymentUuid }, (current) => {
      current.lastPollAt = iso(now());
      current.consecutiveApiFailures = 0;
      if (deployment.deploymentUrl) current.deploymentUrl = deployment.deploymentUrl;
    });
    return { item: saved, action: 'building' };
  }

  // The build finished: the timeout clock stops here, so a long tester slot wait cannot expire it.
  const base = preview.previewUrl
    ?? (preview.previewHost ? previewBaseUrl(preview.previewHost, config) : null);
  if (!base) {
    block(store, 'coolify-config', 'không xác định được host preview', log);
    return { item: store.read(), action: 'blocked-host' };
  }
  if (await prClosedOutsideFlow(ctx, preview)) {
    return { item: store.read(), action: 'blocked-pr-closed' };
  }

  const health = await ctx.health(`${base}${config.healthPath}`, { insecure: true });
  if (health.status < 200 || health.status >= 300) {
    block(store, 'infrastructure', `preview không healthy (${config.healthPath} → ${health.status || health.error || 'no response'})`, log);
    return { item: store.read(), action: 'blocked-unhealthy' };
  }

  const saved = updatePreview(store, { deploymentUuid: preview.deploymentUuid }, (current) => {
    current.lastPollAt = iso(now());
    current.consecutiveApiFailures = 0;
    current.buildFinishedAt = iso(now());
    if (deployment.deploymentUrl) current.deploymentUrl = deployment.deploymentUrl;
    if (!current.previewUrl) current.previewUrl = base;
    if (deployment.appUuid) current.baseline = current.baseline ?? {
      beSha: null, beDeploymentUuid: null, dbSchemaVersion: null,
    };
  });
  return startTester(ctx, saved ?? item);
}

/** A PR closed or merged outside the flow stops everything and deletes the preview (R12). */
async function prClosedOutsideFlow(ctx: MachineContext, preview: TodoPreview): Promise<boolean> {
  const { item, store, gh, log, config } = ctx;
  if (!preview.prNumber || !item.worktreePath) return false;
  const branch = branchOf(ctx.git, item);
  if (!branch) return false;
  const pr = viewPr(gh, item.worktreePath, branch);
  if (!pr || pr.number !== preview.prNumber || pr.state === 'OPEN') return false;
  log(`todo #${item.id}: PR #${pr.number} đã ${pr.state} bên ngoài luồng — dừng test, xoá preview`);
  await cleanupPreview(ctx.adapter, config, pr.number, (line) => log(`todo #${item.id}: ${line}`));
  block(store, 'PR closed', `PR #${pr.number} ${pr.state}`, log);
  store.update((current) => {
    if (current.preview) current.preview = { ...current.preview, cleanedAt: iso(ctx.now()) };
  });
  return true;
}

function testerBusy(store: PreviewStore, configOf: (item: TodoItem) => CoolifyProjectConfig | null, item: TodoItem, config: CoolifyProjectConfig): TodoItem | null {
  return store.snapshot().items.find((entry) => entry.id !== item.id
    && entry.preview?.testing
    && configOf(entry)?.testBackend === config.testBackend) ?? null;
}

async function startTester(ctx: MachineContext, item: TodoItem): Promise<PreviewAdvance> {
  const { config, store, now, log } = ctx;
  const preview = item.preview;
  if (!preview || preview.phase === 'ai-testing') return { item, action: 'already-testing' };
  // R8: a Coolify brief must carry a numbered acceptance criteria section; testing without one
  // would be a verdict about nothing.
  if (!acceptanceCriteriaOf(item.brief)) {
    block(store, 'coolify-config', 'brief thiếu mục "## Acceptance criteria" có đánh số', log);
    return { item: store.read(), action: 'blocked-acceptance' };
  }
  const account = loadTestAccount(absoluteAccountFile(ctx.home, config.testAccountFile));
  if (!account.account) {
    block(store, 'coolify-config', `tài khoản test lỗi: ${account.error}`, log);
    return { item: store.read(), action: 'blocked-account' };
  }
  // R8b: a preview that cannot answer health or accept the test account is a config problem.
  const probe = await smokeProbe(ctx, item, account.account);
  if (probe) {
    block(store, 'coolify-config', probe, log);
    return { item: store.read(), action: 'blocked-smoke' };
  }
  // D7: one tester per test backend; the wait never counts toward the build timeout.
  const busy = testerBusy(store, ctx.configOfFor ?? (() => null), item, config);
  if (busy) {
    log(`todo #${item.id}: chờ tester của todo #${busy.id} (backend ${config.testBackend}) xong`);
    return { item, action: 'waiting-tester-slot' };
  }
  const round = preview.round + 1;
  const testing = {
    startedAt: iso(now()),
    deploymentUuid: preview.deploymentUuid as string,
    sha: preview.headSha as string,
    round,
  };
  const claimed = store.update((current) => {
    if (!current.preview || current.preview.phase === 'ai-testing') return;
    current.preview = { ...current.preview, phase: 'ai-testing', testing, round };
  });
  if (!claimed) return { item: store.read(), action: 'lost' };
  const logPath = testerLogPath(ctx.home, item.id, round);
  let spawned: TesterSpawnResult;
  try {
    spawned = ctx.spawnTester({ id: item.id, round, home: ctx.home, logPath });
  } catch (e) {
    spawned = { pid: null, error: e instanceof Error ? e.message : String(e) };
  }
  if (!spawned.pid) {
    // Nothing ran, so nothing is counted: this is an infrastructure failure, not a failed round.
    block(store, 'infrastructure', spawned.error ?? 'không spawn được tiến trình test', log);
    return { item: store.read(), action: 'blocked-spawn' };
  }
  store.update((current) => {
    if (!current.preview?.testing) return;
    current.preview.testing = { ...current.preview.testing, pid: spawned.pid as number };
    current.preview.logPath = logPath;
  });
  log(`todo #${item.id}: AI tester vòng ${round}/${preview.maxRounds} chạy nền (pid ${spawned.pid})`);
  return { item: store.read(), action: 'started-tester' };
}

function absoluteAccountFile(home: string, file: string): string {
  if (file === '~') return home;
  return file.startsWith('~/') ? path.join(home, file.slice(2)) : file;
}

/** R8b: health 2xx, a login attempt with the test account, and a page after login. */
async function smokeProbe(
  ctx: MachineContext,
  item: TodoItem,
  account: { username: string; password: string },
): Promise<string | null> {
  const preview = item.preview;
  const base = preview?.previewUrl;
  if (!base) return 'không có URL preview để probe';
  const health = await ctx.health(`${base}${ctx.config.healthPath}`, { insecure: true });
  if (health.status < 200 || health.status >= 300) {
    return `smoke: health ${ctx.config.healthPath} trả ${health.status || health.error || 'no response'}`;
  }
  // The login endpoint is app-specific; a project names it, and the probe only runs when it does.
  if (!ctx.config.loginPath) return null;
  const body = new URLSearchParams({ username: account.username, password: account.password }).toString();
  const login = await ctx.health(`${base}${ctx.config.loginPath}`, {
    insecure: true,
    method: 'POST',
    body,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  });
  if (login.status >= 400) return `smoke: đăng nhập trả ${login.status}`;
  if (!login.setCookie || login.setCookie.length === 0) return 'smoke: đăng nhập không đặt cookie phiên';
  return null;
}

/** A tester child that died or hung is reconciled here, before a new one is allowed (R9). */
function reconcileTester(ctx: MachineContext, preview: TodoPreview): PreviewAdvance {
  const { item, config, store, now, log } = ctx;
  const testing = preview.testing;
  if (!testing) return { item, action: 'no-testing' };
  const started = Date.parse(testing.startedAt);
  const age = Number.isFinite(started) ? now() - started : 0;
  const alive = testing.pid !== undefined && ctx.pidAlive(testing.pid);
  const ceiling = Math.max(config.previewTimeoutMin, 30) * 60_000 * 2;
  if (alive && age < ceiling) return { item, action: 'testing' };
  // Nothing will settle this attempt; it is not a counted round, so retry it.
  log(`todo #${item.id}: tester vòng ${preview.round} ${alive ? 'quá lâu' : 'đã chết'} — tính là lỗi hạ tầng`);
  block(store, 'infrastructure', `tester ${alive ? 'quá thời gian' : 'dừng bất thường'}`, log);
  return { item: store.read(), action: 'blocked-tester-lost' };
}

export function testerLogPath(home: string, id: number, round: number): string {
  return path.join(home, '.local', 'state', 'intec', 'logs', `test-${id}-${round}.log`);
}

// ---------------------------------------------------------------------------
// the tester contract (R8c/R8d/R8e)

export const VERDICT_FILE = 'verdict.md';
export const DATA_PREFIX = (todoId: number, round: number): string => `ik${todoId}r${round}-`;

export const REQUIRED_VERDICT_FIELDS = [
  'todo', 'project', 'branch', 'tested_sha', 'preview_host', 'deployment_uuid', 'round',
  'tester_model', 'test_account', 'time', 'be_sha', 'be_deployment_uuid', 'db_schema_version',
  'submodules', 'tls', 'env_fingerprint', 'data_prefix', 'db_state', 'not_tested', 'overall',
] as const;

export type VerdictResult = 'PASS' | 'FAIL' | 'BLOCKED';

export interface VerdictRow {
  id: string;
  result: VerdictResult;
  steps: string;
  evidence: string;
  expected: string;
  actual: string;
}

export interface ParsedVerdict {
  header: Record<string, string>;
  rows: VerdictRow[];
  overall: 'pass' | 'fail' | 'inconclusive';
  /** Header fields that are absent; an inbox verdict is inconclusive, never a pass. */
  missing: string[];
}

function splitRow(line: string): string[] {
  return line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
}

/**
 * Reads the machine-readable verdict: `key: value` header lines, then one `|`-separated row per AC.
 * Anything unreadable makes the run inconclusive instead of guessing (R8c).
 */
export function parseVerdict(text: string): ParsedVerdict {
  const header: Record<string, string> = {};
  const rows: VerdictRow[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('|')) {
      const cells = splitRow(line);
      if (cells.length < 6) continue;
      const result = cells[1].toUpperCase();
      if (result !== 'PASS' && result !== 'FAIL' && result !== 'BLOCKED') continue;
      if (/^(ac(-?id)?|acceptance)$/i.test(cells[0])) continue;
      rows.push({
        id: cells[0], result, steps: cells[2], evidence: cells[3], expected: cells[4], actual: cells.slice(5).join(' | '),
      });
      continue;
    }
    const match = /^([a-z][a-z0-9_]*)\s*:\s*(.*)$/i.exec(line);
    if (match) header[match[1].toLowerCase()] = match[2].trim();
  }
  const missing = REQUIRED_VERDICT_FIELDS.filter((field) => !header[field]);
  const overallRaw = (header.overall ?? '').toLowerCase();
  const overall = overallRaw === 'pass' || overallRaw === 'fail' ? overallRaw : 'inconclusive';
  return { header, rows, overall, missing };
}

export interface EvidenceContext {
  /** Directory the verdict lives in; evidence paths are relative to it or absolute. */
  dir: string;
  /** Window the run may have produced files in. */
  startMs: number;
  endMs: number;
  expectedSha: string;
  todoId: number;
  round: number;
  baseline?: TodoPreview['baseline'];
}

export interface EvidenceOutcome {
  overall: TestVerdict;
  /** Why a PASS was downgraded or the whole run is inconclusive. */
  reasons: string[];
  rows: VerdictRow[];
}

const IMAGE_EXT = /\.(png|jpe?g|webp|gif)$/i;

function evidenceFile(ctx: EvidenceContext, reference: string): { ok: boolean; why?: string } {
  const candidate = path.isAbsolute(reference) ? reference : path.join(ctx.dir, reference);
  if (!fs.existsSync(candidate)) return { ok: false, why: `evidence không tồn tại: ${reference}` };
  const stat = fs.statSync(candidate);
  if (!stat.isFile() || stat.size === 0) return { ok: false, why: `evidence rỗng: ${reference}` };
  // A little slack on both sides absorbs the clock skew of a container writing the file.
  if (stat.mtimeMs < ctx.startMs - 5_000 || stat.mtimeMs > ctx.endMs + 60_000) {
    return { ok: false, why: `evidence ngoài khoảng thời gian test: ${reference}` };
  }
  return { ok: true };
}

function isLoginRow(row: VerdictRow): boolean {
  return /login|đăng nhập|sign in/i.test(`${row.id} ${row.steps} ${row.expected}`);
}

/**
 * The queue enforces evidence itself, so a verdict that claims PASS without a fresh evidence file
 * does not pass (R8d). A FAIL caused by data of another round, or by a backend redeploy during the
 * run, is inconclusive rather than a failed round (R8e).
 */
export function enforceEvidence(verdict: ParsedVerdict, ctx: EvidenceContext): EvidenceOutcome {
  /** Reasons the run cannot be attributed to this round at all: rerun, never a failed round. */
  const inconclusive: string[] = [];
  /** Reasons a PASS could not prove itself: the AC did not hold. */
  const failures: string[] = [];
  if (verdict.missing.length) {
    return { overall: 'inconclusive', reasons: [`verdict thiếu trường: ${verdict.missing.join(', ')}`], rows: verdict.rows };
  }
  if (verdict.header.tested_sha !== ctx.expectedSha) {
    return {
      overall: 'inconclusive',
      reasons: [`verdict test SHA ${verdict.header.tested_sha} ≠ PR head ${ctx.expectedSha}`],
      rows: verdict.rows,
    };
  }
  if (verdict.header.data_prefix !== DATA_PREFIX(ctx.todoId, ctx.round)) {
    inconclusive.push(`data_prefix ${verdict.header.data_prefix} ≠ ${DATA_PREFIX(ctx.todoId, ctx.round)}`);
  }
  if (ctx.baseline) {
    const schema = verdict.header.db_schema_version;
    const beSha = verdict.header.be_sha;
    if (ctx.baseline.dbSchemaVersion && schema && schema !== 'unknown' && schema !== ctx.baseline.dbSchemaVersion) {
      inconclusive.push(`db_schema_version đổi giữa run (${ctx.baseline.dbSchemaVersion} → ${schema})`);
    }
    if (ctx.baseline.beSha && beSha && beSha !== 'unknown' && beSha !== ctx.baseline.beSha) {
      inconclusive.push(`backend SHA đổi giữa run (${ctx.baseline.beSha.slice(0, 8)} → ${beSha.slice(0, 8)})`);
    }
  }
  if (verdict.rows.length === 0) inconclusive.push('verdict không có dòng AC nào');

  const foreignPrefix = new RegExp(`ik${ctx.todoId}r(?!${ctx.round}-)\\d+-`);
  const rows = verdict.rows.map((row): VerdictRow => {
    if (row.result === 'BLOCKED') {
      inconclusive.push(`${row.id}: BLOCKED (cần người)`);
      return row;
    }
    if (row.result === 'FAIL') {
      // A FAIL based on data from another round cannot be attributed to this round (R8e).
      if (foreignPrefix.test(`${row.steps} ${row.actual}`)) {
        inconclusive.push(`${row.id}: FAIL dựa trên dữ liệu của vòng khác (tiền tố ${DATA_PREFIX(ctx.todoId, ctx.round)})`);
      }
      return row;
    }
    const refs = row.evidence.split(/[,;\s]+/).filter(Boolean);
    if (refs.length === 0) {
      failures.push(`${row.id}: PASS nhưng không có evidence`);
      return { ...row, result: 'FAIL' };
    }
    const checks = refs.map((ref) => ({ ref, ...evidenceFile(ctx, ref) }));
    const usable = checks.filter((check) => check.ok);
    if (usable.length === 0) {
      failures.push(`${row.id}: PASS nhưng ${checks[0]?.why ?? 'evidence không đọc được'}`);
      return { ...row, result: 'FAIL' };
    }
    if (isLoginRow(row) && !usable.some((check) => IMAGE_EXT.test(check.ref))) {
      failures.push(`${row.id}: AC đăng nhập cần ảnh chụp màn hình`);
      return { ...row, result: 'FAIL' };
    }
    return row;
  });

  if (inconclusive.length) return { overall: 'inconclusive', reasons: [...inconclusive, ...failures], rows };
  const anyFail = rows.some((row) => row.result === 'FAIL');
  if (anyFail || verdict.overall === 'fail') return { overall: 'fail', reasons: failures, rows };
  if (verdict.overall !== 'pass') {
    return { overall: 'inconclusive', reasons: ['verdict không kết luận pass'], rows };
  }
  return { overall: 'pass', reasons: [], rows };
}

// ---------------------------------------------------------------------------
// the tester prompt: names env vars, never values (R2b/R3)

export interface TesterPromptInput {
  item: TodoItem;
  config: CoolifyProjectConfig;
  preview: TodoPreview;
  round: number;
  dataPrefix: string;
  /** Acceptance criteria lines extracted from the brief. */
  acceptanceCriteria: string;
  testerModel: string;
  reportDir: string;
}

/** The numbered `## Acceptance criteria` section a Coolify brief must carry (R8). */
export function acceptanceCriteriaOf(brief: string): string | null {
  const match = /^##\s+Acceptance criteria\s*$/im.exec(brief);
  if (!match) return null;
  const rest = brief.slice(match.index + match[0].length);
  const next = /^##\s+/m.exec(rest);
  const section = (next ? rest.slice(0, next.index) : rest).trim();
  if (!section || !/\d+[.)]/.test(section)) return null;
  return section;
}

export function buildTesterPrompt(input: TesterPromptInput): string {
  const { item, config, preview, round, dataPrefix, acceptanceCriteria, testerModel, reportDir } = input;
  return [
    'Bạn là AI tester độc lập của hàng đợi intec. Bạn KHÔNG sửa code, KHÔNG commit, KHÔNG đổi cấu hình.',
    '',
    `Todo: #${item.id} ${item.name}`,
    `Project: ${item.projects.join(', ')}`,
    `Branch: ${item.branch ?? '(unknown)'}`,
    `Tested SHA: ${preview.headSha ?? '(unknown)'}`,
    `Preview: ${preview.previewHost ?? '(unknown)'}`,
    `Round: ${round}/${preview.maxRounds}`,
    `Tester model: ${testerModel}`,
    '',
    '## Biến môi trường đã có sẵn',
    'QA_BASE_URL, QA_USERNAME, QA_PASSWORD. Chỉ dùng các biến này; không tìm file tài khoản hay bí mật ở nơi khác',
    'và không bao giờ ghi giá trị của chúng vào báo cáo, log hay tên file.',
    '',
    '## Acceptance criteria',
    acceptanceCriteria,
    '',
    '## Khu vực cấm',
    ...(config.forbiddenAreas.length
      ? config.forbiddenAreas.map((area) => `- ${area}`)
      : ['- (không khai báo)']),
    'Một AC chạm vùng cấm, hoặc cần đổi env riêng cho PR này, phải ghi BLOCKED và cần người, không phải FAIL.',
    '',
    '## Dữ liệu test',
    `DB test là dùng chung và KHÔNG reset. Mọi bản ghi bạn tạo phải mang tiền tố "${dataPrefix}"`,
    'và bạn chỉ được assert trên các bản ghi có đúng tiền tố của vòng này.',
    '',
    '## Báo cáo bắt buộc',
    `Ghi ${path.join(reportDir, VERDICT_FILE)} với header dạng "key: value" đủ các trường:`,
    REQUIRED_VERDICT_FIELDS.join(', '),
    'time phải là ISO có timezone; test_account chỉ ghi username; env_fingerprint là hash, không phải giá trị.',
    'Sau header, mỗi AC một dòng: | AC-id | PASS/FAIL/BLOCKED | steps | evidence path | expected | actual |',
    'evidence phải là file thật, khác rỗng, tạo trong lượt test này; AC đăng nhập cần ảnh chụp màn hình.',
    '',
    'TLS: chỉ bỏ qua lỗi chứng chỉ cho host preview của dự án này; mọi host khác phải verify bình thường.',
    'Nếu worktree bẩn (bạn lỡ sửa file), hãy dừng và ghi overall: inconclusive.',
  ].join('\n');
}

/** The env the tester child gets; the account values come from the one credential file. */
export function testerEnv(input: {
  previewUrl: string;
  account: { username: string; password: string };
  base?: Record<string, string>;
}): Record<string, string> {
  return {
    ...(input.base ?? {}),
    QA_BASE_URL: input.previewUrl,
    QA_USERNAME: input.account.username,
    QA_PASSWORD: input.account.password,
  };
}

/** R8c: the header values the queue can verify itself, plus the env fingerprint. */
export function verdictHeaderFor(input: {
  item: TodoItem;
  preview: TodoPreview;
  round: number;
  previewHost: string;
  testerModel: string;
  username: string;
  env: Record<string, string>;
  now: number;
  notTested?: string;
}): Record<string, string> {
  const { item, preview, round, previewHost, testerModel, username, env, now } = input;
  return {
    todo: String(item.id),
    project: item.projects[0] ?? '',
    branch: item.branch ?? '',
    tested_sha: preview.headSha ?? '',
    preview_host: previewHost,
    deployment_uuid: preview.deploymentUuid ?? '',
    round: `${round}/${preview.maxRounds}`,
    tester_model: testerModel,
    test_account: username,
    time: new Date(now).toISOString(),
    be_sha: preview.baseline?.beSha ?? 'unknown',
    be_deployment_uuid: preview.baseline?.beDeploymentUuid ?? 'unknown',
    db_schema_version: preview.baseline?.dbSchemaVersion ?? 'unknown',
    submodules: 'off',
    tls: 'self-signed-ignored',
    env_fingerprint: envFingerprint(env),
    data_prefix: DATA_PREFIX(item.id, round),
    db_state: 'shared',
    not_tested: input.notTested ?? 'none',
    overall: 'inconclusive',
  };
}

/** The worktree report folder; the same place every worker writes its handoff. */
export function reportDirOf(worktree: string): string {
  return path.join(worktree, 'plans', 'reports');
}

/** A worktree with anything but `plans/` left dirty makes the run inconclusive (R8). */
export function worktreeDirty(git: GitRun, worktree: string): boolean {
  const out = git(worktree, ['status', '--porcelain']);
  if (out.status !== 0) return true;
  return out.stdout.split('\n').map((line) => line.trimEnd()).filter(Boolean)
    .some((line) => !/^\?\?\s+plans\//.test(line));
}

/** The child argv for one tester run; `--round` makes a late child a no-op. */
export function testerChildArgs(cli: string, job: { id: number; round: number; home: string }): string[] {
  const args = [cli, 'todo', 'test', String(job.id), '--round', String(job.round)];
  if (path.resolve(job.home) !== path.resolve(os.homedir())) args.push('--home', job.home);
  return args;
}

export function defaultSpawnTester(job: { id: number; round: number; home: string; logPath: string }): TesterSpawnResult {
  fs.mkdirSync(path.dirname(job.logPath), { recursive: true });
  const fd = fs.openSync(job.logPath, 'a');
  try {
    const cli = process.argv[1];
    if (!cli) throw new Error('cannot locate the intec CLI to start a tester child');
    const child = spawn(process.execPath, testerChildArgs(cli, job), {
      cwd: process.cwd(),
      detached: true,
      stdio: ['ignore', fd, fd],
      env: { ...process.env, INTEC_HOME: job.home },
    });
    child.unref();
    return { pid: child.pid ?? null };
  } finally {
    fs.closeSync(fd);
  }
}

/** Allows the advertise-only path to keep the file name used by the docs. */
export const PREVIEW_SUBSTATE_DOC = 'preview';
