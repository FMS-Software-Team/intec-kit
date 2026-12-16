/**
 * CI for a todo's pull/merge request: URL parsing, the `gh`/`glab` adapters, the pure state
 * machine, and the poll pass `intec todo run` runs after the queue lock is released.
 *
 * The conclusion is read only here, so nothing else in intec needs to know how GitHub and GitLab
 * report a check. Unknown statuses never become green: a value this file does not recognise is
 * `pending`, and 0 checks are `none` — never a pass.
 */
import { execFileSync } from "node:child_process";
import { loadRegistry, type ProjectRegistry } from "../projects.js";
import {
  CI_GRACE_MS, CI_MAX_FAILED, CI_MAX_FIX_ROUNDS, CI_MAX_READ_FAILURES, CI_TIMEOUT_MS,
  type CiRunner, type RunOptions, type TodoCi, type TodoItem, type TodoPr, type TodoQueue,
} from "./types.js";
import {
  errorText, loadTodos, requireTodo, resolveNotifyPrompt, saveTodos, shorten, withLock,
} from "./store.js";
import {
  ciBlockedLine, ciInfraLine, ciNoneLine, ciRedLine, doneEventKey, doneLine, notifyThreadOf, notifyThreads,
  prRef, sha7Of, type TodoNotification,
} from "./notify.js";
import { sendTodo } from "./interact.js";

// ---------------------------------------------------------------------------
// the URL a person pastes

const GITHUB_PR_RE = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/i;
/** GitLab keeps nested subgroups before `/-/merge_requests`, and the host may carry a port. */
const GITLAB_MR_RE = /^https?:\/\/([^/\s]+)\/(.+?)\/-\/merge_requests\/(\d+)(?:[/?#].*)?$/i;

/** `{owner}/{repo}#12` on GitHub or a GitLab MR URL → what the provider CLIs need; null if unusable. */
export function parsePrUrl(raw: string): TodoPr | null {
  const url = raw.trim();
  const gh = GITHUB_PR_RE.exec(url);
  if (gh) {
    const [, owner, repo, n] = gh;
    const number = Number(n);
    return {
      url: `https://github.com/${owner}/${repo}/pull/${number}`,
      number,
      provider: 'github',
      host: 'github.com',
      repo: `${owner}/${repo}`,
    };
  }
  const gl = GITLAB_MR_RE.exec(url);
  if (!gl) return null;
  const [, authority, repo, n] = gl;
  const host = authority.split(':')[0].toLowerCase();
  // A GitHub PR URL that happens to carry a GitLab path is a paste mistake, not a GitLab MR.
  if (host === 'github.com') return null;
  const number = Number(n);
  return {
    url: `https://${authority}/${repo}/-/merge_requests/${number}`,
    number,
    provider: 'gitlab',
    host,
    repo,
  };
}

/**
 * Hostname of a directory's `origin` remote, so a pasted URL can be proven to belong to this
 * project. Null when the directory or its remote cannot be read; the caller then has nothing to
 * compare against and does not refuse on a guess.
 */
export function remoteHostOf(cwd: string): string | null {
  let remote: string;
  try {
    remote = execFileSync('git', ['-C', cwd, 'config', '--get', 'remote.origin.url'], {
      encoding: 'utf-8', timeout: CI_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
  if (!remote) return null;
  const scp = /^[^@/]+@([^:/]+):/.exec(remote);
  if (scp) return scp[1].toLowerCase();
  try {
    return new URL(remote).hostname.toLowerCase();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// provider reads

export interface CiCheck {
  name: string;
  status: 'passed' | 'failed' | 'pending' | 'skipped' | 'unknown';
  /** The failure is infrastructure (cancelled, timed out), not the code under test. */
  infra?: true;
}

export type PrState = 'open' | 'merged' | 'closed';

export type CiObservation =
  | { kind: 'ok'; prState: PrState; draft: boolean; headSha: string | null; checks: CiCheck[] }
  | { kind: 'error'; reason: string };

/** `execFileSync` with the pass's timeout, never a throw: a missing CLI is an observation. */
export function defaultCiRunner(cmd: string, args: string[]): { status: number; stdout: string; stderr?: string } {
  try {
    const stdout = execFileSync(cmd, args, {
      encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: CI_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024,
    });
    return { status: 0, stdout };
  } catch (e) {
    const o = e as { status?: number; stdout?: unknown; stderr?: unknown };
    return {
      status: typeof o.status === 'number' ? o.status : 1,
      stdout: textOf(o.stdout),
      stderr: textOf(o.stderr) || errorText(e),
    };
  }
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf-8');
  return '';
}

function failureOf(out: { status: number; stdout: string; stderr?: string }, cmd: string): CiObservation {
  const detail = shorten((out.stderr || out.stdout || `${cmd} exit ${out.status}`).trim(), 200);
  return { kind: 'error', reason: detail || `${cmd} exit ${out.status}` };
}

function parseJsonObject(out: { status: number; stdout: string }): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(out.stdout);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The job list of one pipeline; a non-object entry is dropped rather than guessed at. */
function parseJsonRows(out: { status: number; stdout: string }): Record<string, unknown>[] | null {
  try {
    const parsed: unknown = JSON.parse(out.stdout);
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object');
  } catch {
    return null;
  }
}

/** One `gh pr view`, reading the same fields the rollup carries per check run and per status. */
export function readGithubCi(run: CiRunner, pr: TodoPr): CiObservation {
  const out = run('gh', [
    'pr', 'view', String(pr.number), '--repo', pr.repo,
    '--json', 'number,state,isDraft,headRefOid,statusCheckRollup',
  ]);
  if (out.status !== 0) return failureOf(out, 'gh');
  const raw = parseJsonObject(out);
  if (!raw) return { kind: 'error', reason: 'gh trả JSON không đọc được' };
  const state = String(raw.state ?? '').toUpperCase();
  const prState: PrState = state === 'MERGED' ? 'merged' : state === 'CLOSED' ? 'closed' : 'open';
  const checks = Array.isArray(raw.statusCheckRollup)
    ? raw.statusCheckRollup.map(githubCheck).filter((c): c is CiCheck => c !== null)
    : [];
  return {
    kind: 'ok',
    prState,
    draft: raw.isDraft === true,
    headSha: typeof raw.headRefOid === 'string' && raw.headRefOid ? raw.headRefOid : null,
    checks,
  };
}

/** A CheckRun carries `status`+`conclusion`; a StatusContext carries only `state`. */
function githubCheck(raw: unknown): CiCheck | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const name = typeof o.name === 'string' ? o.name : typeof o.context === 'string' ? o.context : null;
  if (!name) return null;
  const status = String(o.status ?? '').toUpperCase();
  if (status && status !== 'COMPLETED') return { name, status: 'pending' };
  const conclusion = String(o.conclusion ?? '').toUpperCase();
  if (conclusion) {
    switch (conclusion) {
      case 'SUCCESS': return { name, status: 'passed' };
      case 'TIMED_OUT': return { name, status: 'failed', infra: true };
      case 'CANCELLED':
      case 'STALE': return { name, status: 'failed', infra: true };
      case 'FAILURE':
      case 'ACTION_REQUIRED': return { name, status: 'failed' };
      case 'SKIPPED':
      case 'NEUTRAL': return { name, status: 'skipped' };
      default: return { name, status: 'unknown' };
    }
  }
  const state = String(o.state ?? '').toUpperCase();
  switch (state) {
    case 'SUCCESS': return { name, status: 'passed' };
    case 'FAILURE':
    case 'ERROR': return { name, status: 'failed' };
    case 'PENDING':
    case 'EXPECTED': return { name, status: 'pending' };
    default: return { name, status: state ? 'unknown' : 'pending' };
  }
}

/**
 * One MR read plus one job list. The job list is what matters: a GitLab pipeline reports
 * `success` for `allow_failure` jobs that failed, so only per-job statuses can prove a pass.
 */
export function readGitlabCi(run: CiRunner, pr: TodoPr): CiObservation {
  const project = encodeURIComponent(pr.repo);
  const mr = run('glab', ['api', '--hostname', pr.host, `projects/${project}/merge_requests/${pr.number}`]);
  if (mr.status !== 0) return failureOf(mr, 'glab');
  const raw = parseJsonObject(mr);
  if (!raw) return { kind: 'error', reason: 'glab trả JSON không đọc được' };
  const state = String(raw.state ?? '').toLowerCase();
  // `locked` is a discussion setting on an open MR, not a closed one: only `closed` stops it.
  const prState: PrState = state === 'merged' ? 'merged' : state === 'closed' ? 'closed' : 'open';
  const diffRefs = (raw.diff_refs && typeof raw.diff_refs === 'object' ? raw.diff_refs : {}) as Record<string, unknown>;
  const headSha = typeof raw.sha === 'string' && raw.sha
    ? raw.sha
    : typeof diffRefs.head_sha === 'string' && diffRefs.head_sha ? diffRefs.head_sha : null;
  const draft = raw.draft === true || raw.work_in_progress === true;
  const pipeline = (raw.head_pipeline && typeof raw.head_pipeline === 'object' ? raw.head_pipeline : null) as
    Record<string, unknown> | null;
  if (!pipeline) return { kind: 'ok', prState, draft, headSha, checks: [] };
  const pipelineId = typeof pipeline.id === 'number' ? pipeline.id : null;
  const pipelineSha = typeof pipeline.sha === 'string' && pipeline.sha ? pipeline.sha : null;
  // A pipeline built on an older commit says nothing about the head commit.
  if (pipelineSha && headSha && pipelineSha !== headSha) {
    return { kind: 'ok', prState, draft, headSha, checks: [] };
  }
  if (pipelineId === null) {
    const status = mapGitlabStatus(String(pipeline.status ?? ''));
    return { kind: 'ok', prState, draft, headSha, checks: status ? [{ name: 'pipeline', ...status }] : [] };
  }
  const jobs = run('glab', [
    'api', '--hostname', pr.host, `projects/${project}/pipelines/${pipelineId}/jobs?per_page=100`,
  ]);
  if (jobs.status !== 0) return failureOf(jobs, 'glab');
  const list = parseJsonRows(jobs);
  if (!list) return { kind: 'error', reason: 'glab trả danh sách job không đọc được' };
  const checks: CiCheck[] = [];
  for (const o of list) {
    const name = typeof o.name === 'string' && o.name ? o.name : null;
    const status = mapGitlabStatus(String(o.status ?? ''));
    if (!name || !status) continue;
    // `allow_failure` is deliberately ignored: a failed job counts, whatever GitLab's summary says.
    checks.push({ name, ...status });
  }
  // The job list is one page and never carries bridge (child-pipeline) jobs, so a failing summary
  // still wins: no pass is claimed from a pipeline GitLab itself calls red or unfinished.
  const summary = mapGitlabStatus(String(pipeline.status ?? ''));
  if (summary && summary.status !== 'passed' && summary.status !== 'skipped') {
    checks.push({ name: 'pipeline', ...summary });
  }
  return { kind: 'ok', prState, draft, headSha, checks };
}

function mapGitlabStatus(raw: string): { status: CiCheck['status']; infra?: true } | null {
  switch (raw.toLowerCase()) {
    case 'success': return { status: 'passed' };
    case 'failed': return { status: 'failed' };
    case 'canceled':
    case 'cancelling': return { status: 'failed', infra: true };
    case 'skipped': return { status: 'skipped' };
    case 'manual': return { status: 'pending' };
    case 'created':
    case 'waiting_for_resource':
    case 'preparing':
    case 'pending':
    case 'running':
    case 'scheduled': return { status: 'pending' };
    default: return null;
  }
}

export function observeCi(run: CiRunner, pr: TodoPr): CiObservation {
  return pr.provider === 'gitlab' ? readGitlabCi(run, pr) : readGithubCi(run, pr);
}

// ---------------------------------------------------------------------------
// the state machine

export type CiOutcome = 'pending' | 'green' | 'red' | 'none' | 'merged' | 'closed';

export interface CiEvaluation {
  ci: TodoCi;
  /** What this observation means now; `undefined` work is never inferred from the previous state. */
  outcome: CiOutcome;
}

/** Pure: one observation plus the stored state → the next stored state and what it means. */
export function evaluateCi(item: TodoItem, obs: CiObservation, now: number): CiEvaluation {
  const prev: TodoCi = item.ci ?? { state: 'pending', sha: null, failed: [], checkedAt: null };
  const checkedAt = new Date(now).toISOString();
  if (obs.kind === 'error') {
    const failures = (prev.failures ?? 0) + 1;
    if (failures >= CI_MAX_READ_FAILURES) {
      return { ci: { ...prev, state: 'none', failures, reason: obs.reason, checkedAt }, outcome: 'none' };
    }
    // Nothing can be proven from an unreadable provider, so a previous pass is never carried over:
    // the gate stays closed until a read succeeds again.
    const state = prev.state === 'none' ? 'none' : 'pending';
    return { ci: { ...prev, state, failures, checkedAt }, outcome: state };
  }
  if (obs.prState === 'merged') {
    return {
      ci: { ...prev, merged: true, sha: obs.headSha ?? prev.sha, failed: [], failures: 0, reason: 'PR đã merge', checkedAt },
      outcome: 'merged',
    };
  }
  if (obs.prState === 'closed') {
    return { ci: { ...prev, state: 'none', reason: 'PR/MR đã đóng mà chưa merge', checkedAt }, outcome: 'closed' };
  }
  const ci: TodoCi = { ...prev, failures: 0 };
  delete ci.merged;
  // A new head commit is a new question: nothing decided for the old one carries over.
  if (obs.headSha && obs.headSha !== prev.sha) {
    ci.sha = obs.headSha;
    ci.state = 'pending';
    ci.failed = [];
    ci.graceUntil = new Date(now + CI_GRACE_MS).toISOString();
    delete ci.reason;
    delete ci.infra;
  }
  const graceUntil = ci.graceUntil ? Date.parse(ci.graceUntil) : Number.NaN;
  const withinGrace = Number.isFinite(graceUntil) && now < graceUntil;
  const pending = (reason?: string): CiEvaluation => ({
    ci: { ...ci, state: 'pending', failed: [], ...(reason ? { reason } : {}), checkedAt },
    outcome: 'pending',
  });
  const none = (reason: string): CiEvaluation => ({
    ci: { ...ci, state: 'none', failed: [], reason, checkedAt },
    outcome: 'none',
  });
  if (obs.draft) return pending('PR/MR đang ở dạng draft');
  const failed = obs.checks.filter((c) => c.status === 'failed');
  if (failed.length > 0) {
    const infra = failed.every((c) => c.infra) ? true : undefined;
    return {
      ci: {
        ...ci,
        state: 'red',
        failed: failedNames(failed),
        checkedAt,
        ...(infra ? { infra, reason: 'CI bị huỷ hoặc timeout' } : { reason: 'check thất bại' }),
      },
      outcome: 'red',
    };
  }
  if (obs.checks.some((c) => c.status === 'pending' || c.status === 'unknown')) return pending();
  const passed = obs.checks.filter((c) => c.status === 'passed');
  if (passed.length === 0) {
    // 0 checks right after attaching (or right after a push) is the provider not being ready yet.
    return withinGrace ? pending() : none('không có check nào chạy cho commit này');
  }
  if (!ci.sha) return pending('provider không cho biết sha của commit');
  return { ci: { ...ci, state: 'green', failed: [], checkedAt, reason: undefined, infra: undefined }, outcome: 'green' };
}

/** Deduped, stable order, capped: names only, never output that may hold a secret. */
function failedNames(checks: CiCheck[]): string[] {
  const names: string[] = [];
  for (const check of checks) {
    const name = shorten(check.name, 80);
    if (!names.includes(name)) names.push(name);
    if (names.length >= CI_MAX_FAILED) break;
  }
  return names;
}

// ---------------------------------------------------------------------------
// the gate

/** Only a green check on the head commit (or a merged PR) may unlock done/approve/wait. */
export function ciSatisfied(item: TodoItem): boolean {
  return item.ci?.state === 'green' || item.ci?.merged === true;
}

/** A project may switch the gate off with `ci: { required: false }`; a PR makes it active. */
export function ciGateRequired(registry: ProjectRegistry | null, item: TodoItem): boolean {
  if (!item.pr) return false;
  // The preview stack owns CI for its own todos and never goes through this pass.
  if (item.preview) return false;
  const entry = registry?.sessions.find((session) => session.name === item.projects[0]);
  return entry?.ci?.required !== false;
}

export function ciGateBlocks(registry: ProjectRegistry | null, item: TodoItem): boolean {
  // A person who forced the approval already took the decision; nothing waits on CI again.
  if (item.ciForceApprovedBy) return false;
  return ciGateRequired(registry, item) && !ciSatisfied(item);
}

/** The same question for callers that hold no registry snapshot; a broken file gates nothing. */
export function ciGateBlocksOf(home: string, item: TodoItem): boolean {
  return ciGateBlocks(readRegistryQuietly(home), item);
}

function readRegistryQuietly(home: string): ProjectRegistry | null {
  try {
    return loadRegistry(home);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// the poll pass

/** Todos whose CI this pass may read: a PR attached, still open work, no preview stack. */
export function ciPollTargets(queue: TodoQueue): TodoItem[] {
  return queue.items.filter((item) => Boolean(item.pr)
    && item.state !== 'approved' && item.state !== 'cancelled' && item.state !== 'blocked'
    && !item.preview && item.ci?.merged !== true);
}

interface CiPlan {
  id: number;
  sendFix: boolean;
  events: { key: string; line: string }[];
}

export interface CiPassResult {
  polled: number[];
  /** Todos a fix task was handed to. */
  sent: number[];
  /** Todos whose CI conclusion was reported to its thread. */
  reported: number[];
}

/**
 * One pass over every pollable PR: read outside the queue lock, write once under it, then send and
 * report outside it. `todo run` calls this after its own lock is released, so no `gh`/`glab` or
 * chat call ever runs while the queue is held.
 *
 * ponytail: polls run one after another (≤1 provider call in flight, inside the 2-parallel cap).
 * Go parallel only when a pass with many PRs proves slow enough to matter.
 */
export function pollTodoCi(home: string, options: RunOptions = {}, log: (line: string) => void = () => {}): CiPassResult {
  const result: CiPassResult = { polled: [], sent: [], reported: [] };
  let queue: TodoQueue;
  try {
    queue = loadTodos(home);
  } catch (e) {
    log(`không đọc được queue để kiểm CI: ${errorText(e)}`);
    return result;
  }
  const targets = ciPollTargets(queue);
  if (targets.length === 0) return result;
  const now = (options.now ?? Date.now)();
  const run = options.ciRunner ?? defaultCiRunner;
  const observations = targets.map((item) => ({
    id: item.id,
    url: (item.pr as TodoPr).url,
    rounds: item.ciFixRounds ?? 0,
    obs: observeCi(run, item.pr as TodoPr),
  }));
  result.polled = targets.map((item) => item.id);
  const plans = applyObservations(home, observations, now, log);
  const events: { id: number; key: string; line: string }[] = [];
  for (const plan of plans) {
    if (plan.sendFix) {
      if (sendFixTask(home, plan.id, options, log)) {
        const round = recordFixRound(home, plan.id);
        const fresh = loadTodos(home).items.find((item) => item.id === plan.id);
        if (round && fresh) {
          result.sent.push(plan.id);
          events.push({ id: fresh.id, key: ciEventKey(fresh, 'ci-red'), line: ciRedLine(fresh, round) });
        }
      } else {
        // The claim `applyObservations` left is released, so the next pass tries the send again.
        clearFixClaim(home, plan.id);
      }
    }
    for (const event of plan.events) events.push({ id: plan.id, ...event });
  }
  result.reported = reportCiEvents(home, events, options, now, log);
  return result;
}

function applyObservations(
  home: string,
  observations: { id: number; url: string; rounds: number; obs: CiObservation }[],
  now: number,
  log: (line: string) => void,
): CiPlan[] {
  return withLock(home, () => {
    const queue = loadTodos(home);
    const registry = readRegistryQuietly(home);
    const plans: CiPlan[] = [];
    let changed = false;
    for (const seen of observations) {
      const item = queue.items.find((entry) => entry.id === seen.id);
      // The PR was replaced, or a fix send already consumed this round: the stored state is newer.
      if (!item?.pr || item.pr.url !== seen.url) continue;
      if ((item.ciFixRounds ?? 0) !== seen.rounds) continue;
      const plan: CiPlan = { id: item.id, sendFix: false, events: [] };
      const gate = ciGateRequired(registry, item);
      const evaluated = evaluateCi(item, seen.obs, now);
      item.ci = evaluated.ci;
      changed = true;
      switch (evaluated.outcome) {
        case 'merged':
          item.ciFixRounds = 0;
          item.lastFixSha = undefined;
          break;
        case 'closed': {
          const why = `${prRef(item)} đã đóng mà chưa merge`;
          if (item.state !== 'blocked' || item.error !== why) {
            item.state = 'blocked';
            item.error = why;
          }
          break;
        }
        case 'green':
          item.ciFixRounds = 0;
          item.lastFixSha = undefined;
          if (gate && item.state === 'done') plan.events.push({ key: doneEventKey(item), line: doneLine(item) });
          break;
        case 'none':
          plan.events.push({ key: ciEventKey(item, 'ci-none'), line: ciNoneLine(item) });
          break;
        case 'red': {
          if (item.ci.infra) {
            // Infrastructure, not the code: reported, but never handed to the worker.
            plan.events.push({ key: ciEventKey(item, 'ci-red'), line: ciInfraLine(item) });
            break;
          }
          const sha = item.ci.sha;
          if (sha && item.lastFixSha === sha && item.state === 'done') {
            const why = `worker đã xong nhưng chưa push commit mới (sha ${sha.slice(0, 7)})`;
            blockItem(item, why);
            plan.events.push({ key: ciEventKey(item, 'ci-blocked'), line: ciBlockedLine(item, why) });
            break;
          }
          // Only a worker that stopped may be declared out of budget; a running one is mid-fix.
          if ((item.ciFixRounds ?? 0) >= CI_MAX_FIX_ROUNDS && item.state === 'done') {
            const jobs = item.ci.failed.join(', ') || 'không rõ job';
            blockItem(item, `CI đỏ quá ${CI_MAX_FIX_ROUNDS}/${CI_MAX_FIX_ROUNDS} vòng: ${jobs}`);
            plan.events.push({ key: ciEventKey(item, 'ci-blocked'), line: ciBlockedLine(item) });
            break;
          }
          // A fix is only useful for a finished worker; a running one is already on it. The claim
          // is written here, under the lock, so a second pass cannot send the same fix twice.
          if (gate && item.state === 'done') {
            plan.sendFix = true;
            item.lastFixSha = item.ci.sha ?? undefined;
          }
          break;
        }
        case 'pending':
          break;
      }
      if (plan.sendFix || plan.events.length > 0) plans.push(plan);
    }
    if (changed) saveTodos(home, queue);
    if (plans.length > 0) {
      log(`CI: ${plans.map((plan) => `#${plan.id}`).join(', ')} có kết luận mới`);
    }
    return plans;
  });
}

function blockItem(item: TodoItem, why: string): void {
  item.state = 'blocked';
  item.error = why;
}

function ciEventKey(item: TodoItem, kind: 'ci-red' | 'ci-blocked' | 'ci-none'): string {
  if (kind === 'ci-none') return `ci-none#${shortHashKey(item.ci?.reason ?? 'unknown')}`;
  return `${kind}#${sha7Of(item)}`;
}

/** Six hex chars of the reason, so a changed reason reports again and the same one does not. */
function shortHashKey(value: string): string {
  let hash = 0;
  for (const char of value) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return (hash >>> 0).toString(16).padStart(8, '0').slice(0, 6);
}

/** The prompt handed to the worker: what failed, on which commit, and what to do about it. */
export function ciFixPrompt(item: TodoItem): string {
  const jobs = item.ci?.failed.length ? item.ci.failed.join(', ') : 'unknown';
  const subject = item.pr ? `${prRef(item)} (${item.pr.url})` : 'the pull request';
  return [
    `CI is red on ${subject}, commit ${sha7Of(item)}.`,
    `Failed jobs: ${jobs}.`,
    'Fix the cause in this worktree, commit, and push to the same branch so CI runs again.',
    'Do not force-push or rewrite the branch history.',
  ].join('\n');
}

function sendFixTask(home: string, id: number, options: RunOptions, log: (line: string) => void): boolean {
  try {
    const item = requireTodo(loadTodos(home), id);
    const text = ciFixPrompt(item);
    if (options.ciSend) {
      // A seamed send answers `false` when it could not deliver, exactly like a queued request.
      if (options.ciSend(item, text) === false) {
        log(`todo #${id}: việc sửa CI chưa giao được — lượt sau thử lại`);
        return false;
      }
    } else if (sendTodo(home, id, text, { log }).via === 'queued') {
      // No slot: the request waits on the todo, so this pass must not count a round for it.
      return false;
    }
    log(`todo #${id}: CI đỏ — đã giao việc sửa cho worker`);
    return true;
  } catch (e) {
    // No round is consumed: the next pass reads the same sha as red and tries again.
    log(`todo #${id}: không giao được việc sửa CI (${errorText(e)}) — lượt sau thử lại`);
    return false;
  }
}

/** Drops the `lastFixSha` claim of a send that never landed, so the next pass retries it. */
function clearFixClaim(home: string, id: number): void {
  withLock(home, () => {
    const queue = loadTodos(home);
    const item = queue.items.find((entry) => entry.id === id);
    if (!item || item.lastFixSha !== item.ci?.sha) return;
    item.lastFixSha = undefined;
    saveTodos(home, queue);
  });
}

/** Counts a round only after the send landed, so a failed hand-off never burns the budget. */
function recordFixRound(home: string, id: number): number {
  return withLock(home, () => {
    const queue = loadTodos(home);
    const item = queue.items.find((entry) => entry.id === id);
    if (!item) return 0;
    item.ciFixRounds = (item.ciFixRounds ?? 0) + 1;
    item.lastFixSha = item.ci?.sha ?? undefined;
    saveTodos(home, queue);
    return item.ciFixRounds;
  });
}

/** One message per thread; the queue's own dedupe (`notified`) is checked again right here. */
function reportCiEvents(
  home: string,
  events: { id: number; key: string; line: string }[],
  options: RunOptions,
  now: number,
  log: (line: string) => void,
): number[] {
  if (events.length === 0) return [];
  let queue: TodoQueue;
  try {
    queue = loadTodos(home);
  } catch (e) {
    log(`không đọc được queue để báo CI: ${errorText(e)}`);
    return [];
  }
  const pending: TodoNotification[] = [];
  const ids = new Set<number>();
  for (const event of events) {
    const item = queue.items.find((entry) => entry.id === event.id);
    if (!item) continue;
    const thread = notifyThreadOf(item, queue);
    if (!thread) continue;
    if ((item.notified ?? []).includes(event.key)) continue;
    if (pending.some((entry) => entry.item.id === item.id && entry.key === event.key)) continue;
    pending.push({ item, thread, key: event.key, line: event.line });
    ids.add(item.id);
  }
  if (pending.length === 0) return [];
  notifyThreads(home, pending, options, log, new Date(now).toISOString(), resolveNotifyPrompt(queue));
  return [...ids];
}