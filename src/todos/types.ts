import type { AgentMemoryKey, MemoryEstimate } from "../memory.js";
import type { ProcDeps } from "../proc-tree.js";
import type { PreviewOptions } from "../preview.js";
import type { PreviewData, QueuePausedState } from "../preview-lifecycle.js";
import type { OrcaRun } from "../projects.js";
import type { CommandRunner, DockerRun, StatfsFn } from "../verify.js";
import type { SkillRun } from "../dashboard/skills.js";

export type TodoState =
  | 'ready' | 'dispatching' | 'running' | 'done' | 'approved'
  | 'failed' | 'blocked' | 'cancelled'
  /** The agent finished but the project's verify step has not passed yet. */
  | 'work-done'
  /** Waiting for the CPU, disk or port slot a verify run needs. */
  | 'verify-queued';

export const TODO_STATES: TodoState[] = [
  'ready', 'dispatching', 'running', 'done', 'approved', 'failed', 'blocked', 'cancelled',
  'work-done', 'verify-queued',
];

/** The conclusion of one `verify:` run; `running` only marks a run in flight. */
export type VerifyRunState = 'queued' | 'running' | 'passed' | 'failed' | 'blocked';

export const VERIFY_RUN_STATES: readonly VerifyRunState[] = ['queued', 'running', 'passed', 'failed', 'blocked'];

/** What the project's five commands concluded, kept on the todo so `list`/`show` can name it. */
export interface TodoVerifyResult {
  state: VerifyRunState;
  /** Why it did not pass; the raw output lives in `log`. */
  reason?: string;
  /** Path of the run log under `verifyOut`. */
  log?: string;
  slot?: number;
  at?: string;
  /** Set while the commands run, so admission counts this item's cpu cost. */
  startedAt?: string;
}

/**
 * One worktree `intec todo close` removed, with Orca's verdict on its local branch. Absent on a
 * todo that was never closed, so a queue written before closing existed still loads.
 */
export interface TodoClosedWorktree {
  path: string;
  /** `deleted`, `skipped`, `preserved`, `checked-out`, `not-found`, `detached`, or null (no proof). */
  branchDeleteOutcome: string | null;
}

/** The provider conclusion for one head sha; `none` means CI could not be read or does not exist. */
export type CiState = 'pending' | 'green' | 'red' | 'none';

/** The pull request / merge request a todo's CI is read from. */
export interface TodoPr {
  url: string;
  number: number;
  provider: 'github' | 'gitlab';
  /** Hostname the provider CLI queries: `github.com` or a GitLab host such as `gitlab.example.com`. */
  host: string;
  /** `owner/repo` on GitHub; the project path (subgroups included) on GitLab. */
  repo: string;
}

/** What the last CI read concluded, kept on the todo so the gate, `show` and the web can name it. */
export interface TodoCi {
  state: CiState;
  /** Head commit the conclusion belongs to; null until the provider reported one. */
  sha: string | null;
  /** Names of the failed checks, deduped and stable-ordered; never their output. */
  failed: string[];
  checkedAt: string | null;
  /** ISO time until which 0 checks still mean "the provider has not created them yet". */
  graceUntil?: string;
  /** Why the state is not a plain pass/fail: a cancelled pipeline, no checks, a closed PR. */
  reason?: string;
  /** The red run is infrastructure (cancelled/timed out), so no fix task is sent for it. */
  infra?: boolean;
  /** Consecutive provider read failures; one successful read resets it. */
  failures?: number;
  /** The PR was merged: polling stops and the gate no longer blocks. */
  merged?: true;
}

/** One request handed to a finished worker, kept so the queue explains why it runs again. */
export interface TodoFollowUp {
  at: string;
  text: string;
  via: 'terminal' | 'launch' | 'resume';
}

/**
 * The worker session a todo was launched in, recorded once so a stopped agent can be resumed.
 * pi identifies a session by its transcript file; codex and claude by an id, when they report one.
 */
export interface TodoAgentSession {
  agent: string;
  sessionFile?: string;
  sessionId?: string;
  worktree: string;
  recordedAt: string;
}

export interface TodoItem {
  id: number;
  /** Project aliases from the per-machine registry; the first one is the main repo. */
  projects: string[];
  agent: string;
  model: string | null;
  effort: string | null;
  /** Worktree name, and the dock label the agent shows. */
  name: string;
  brief: string;
  /** Ids that must be approved before this item may start. */
  after: number[];
  state: TodoState;
  createdAt: string;
  worktreePath: string | null;
  /** Extra repo worktrees created for this todo; the guard may write in these too. */
  worktrees?: string[];
  /** Worktrees a retry or unblock detached from the todo; the next close removes them too. */
  orphanWorktrees?: string[];
  orcaSessionId: string | null;
  operationId: string | null;
  branch: string | null;
  error: string | null;
  /** The agent stopped for a person (Orca state blocked/waiting); set by each reconcile pass. */
  needsInput?: boolean;
  /** The agent's last message while it waits, so the question can be read without Orca. */
  question?: string | null;
  /** Work handed to the same worktree after the first run, oldest first. */
  followUps?: TodoFollowUp[];
  /** When `intec todo close` removed the worktrees; absent while the todo still owns one. */
  closedAt?: string;
  /** What Orca did with each worktree of the close, so the branch verdict stays readable. */
  closed?: TodoClosedWorktree[];
  /**
   * A follow-up that was typed while no slot was free: it waits here instead of being refused, and
   * the next `todo run` that finds a slot sends it exactly once. One request per todo.
   */
  pendingSend?: TodoFollowUp & { reason: string };
  /** openmausbot chat thread to report done/failed/questions to; absent means report nowhere. */
  notifyThread?: string;
  /** Event keys already reported to `notifyThread`, so a pass never sends the same news twice. */
  notified?: string[];
  /** The worker session, recorded once so a stopped agent can be resumed on `todo send`. */
  session?: TodoAgentSession;
  /** When the stop conditions first held, so the idle grace is measured from one place. */
  stopEligibleAt?: string;
  /** When the worker was stopped to free its RAM; cleared when it runs again. */
  stoppedAt?: string;
  /** Outcome of the project's `verify:` step; absent means the project declares none. */
  verify?: TodoVerifyResult;
  /** Slot of the port band the run used, so a later pass names the same stack. */
  verifySlot?: number;
  /** Directory holding run.log and whatever evidence the project writes. */
  verifyOut?: string;
  /** Last send error, so a broken notify path is visible from `todo list` instead of the service log. */
  notifyError?: string;
  /** Failed sends since the last success; absent when the last send worked. */
  notifyAttempts?: number;
  /** When the last send was attempted, success or not. */
  lastNotifyAt?: string;
  /**
   * Set once the send failed `defaults.notify.maxAttempts` times: the event stays unsent and a
   * later pass stops calling the chat CLI for it, because retrying forever only floods the log.
   */
  notifyGaveUp?: string;
  /** `<thread>|<event key>` that gave up; a new attempt or a new thread re-arms the send. */
  notifyGaveUpKey?: string;
  /** Scheduling priority for queued worker slots (higher runs first; default 0). */
  priority?: number;
  /** Docker preview & AI verification substate; absent on non-preview projects. */
  preview?: PreviewData;
  /** PR/MR whose CI gates this todo's done report and approval; absent means no CI gate. */
  pr?: TodoPr;
  /** Last CI conclusion read from the provider; absent until a PR is attached. */
  ci?: TodoCi;
  /** Fix rounds already handed to the worker for a red CI, capped by {@link CI_MAX_FIX_ROUNDS}. */
  ciFixRounds?: number;
  /** Head sha the last fix task was sent for, so a finish without a new commit is caught. */
  lastFixSha?: string;
  /** Times intec asked the worker to open a PR for a finished todo that had none. */
  prRequests?: number;
  /** A PR request is being handed over: the follow-up count that proves it was delivered. */
  prRequestSending?: number;
  /** Set when a person approved despite CI, so the override stays readable on the todo. */
  ciForceApprovedBy?: string;
  ciForceReason?: string;
  /**
   * Skill the person pinned for this todo (`<name> [--arg …]`); absent or null resolves from the
   * project's `runner.skill`, then `defaults.skill`, then {@link DEFAULT_SKILL}.
   */
  skill?: string | null;
  /**
   * The skill the last dispatch actually started, recorded once at launch so a later config edit
   * cannot rewrite what this run did. Absent on a todo dispatched before skills were chosen.
   */
  ranSkill?: string | null;
  /**
   * Why the last dispatch looked twice without stopping (catalogue unreadable, fallback skill, a
   * project skill shadowing the installed one). Not an error: the worker runs. Cleared per dispatch.
   */
  warning?: string | null;
  /**
   * A reviewer an intec before the review removal left running for this todo, kept until
   * `todo run` has stopped it. Internal: never shown on the web, in `--json` or the AX view.
   */
  legacyReviewer?: LegacyReviewer;
}

/** The child pid and Orca terminals of a reviewer an older intec started for one todo. */
export interface LegacyReviewer {
  pid?: number;
  terminals: string[];
  /**
   * When intec first recorded the reviewer (ISO time). The reviewer started before it, so a
   * process holding `pid` that started later got the pid from the OS after the reviewer ended.
   */
  since?: string;
}

/** Red CI rounds intec may hand back to the worker before it blocks the todo. */
export const CI_MAX_FIX_ROUNDS = 4;
/** Times intec may ask the same todo's worker to open a PR before it blocks the todo. */
export const CI_MAX_PR_REQUESTS = 2;
/** Where intec asks a worker to open its PR when the project names no preview base. */
export const CI_DEFAULT_PR_BASE = 'dev';
/** How long after a PR is attached (or a new commit appears) 0 checks still mean "pending". */
export const CI_GRACE_MS = 90_000;
/** Failed job names kept on the todo and reported to the chat. */
export const CI_MAX_FAILED = 20;
/** Consecutive provider read failures after which CI reads as `none` instead of `pending`. */
export const CI_MAX_READ_FAILURES = 3;
/** One `gh`/`glab` call may take this long; the pass never waits on a provider for longer. */
export const CI_TIMEOUT_MS = 15_000;

/** How many failed sends one event may cost before the queue stops retrying it. */
export interface NotifyConfig {
  maxAttempts?: number;
}

/** What `intec todo add` uses when a flag is absent; edited from `intec web` Settings. */
export interface TodoDefaults {
  agent: string;
  model: string | null;
  effort: string | null;
  /** Chat thread a new todo reports to when `--notify-thread` is not passed. */
  notifyThread?: string | null;
  /**
   * One-line instruction appended to every chat notification; absent, null or blank keeps the
   * built-in `DEFAULT_NOTIFY_PROMPT`, so clearing the value resets to it. Stored normalized to
   * one line, and only written when the user actually set it.
   */
  notifyPrompt?: string | null;
  /** Absent keeps the default retry cap, so an older queue keeps its old behaviour. */
  notify?: NotifyConfig;
  /** Skill a worker starts with when neither the todo nor its project names one. */
  skill?: string | null;
}

/**
 * When `intec web` dispatches. Both fields are optional, so a queue written before the
 * timer existed keeps the old 90s/24-7 behaviour.
 */
export interface TodoTimer {
  /** Seconds between dispatch passes; absent means TIMER_INTERVAL_DEFAULT. */
  intervalSeconds?: number;
  /** `HH:MM-HH:MM` in the machine's local time; absent means 24/7. */
  window?: string;
}

/** A settings patch can clear one field with `null`, or the whole block with `timer: null`. */
export interface TimerPatch {
  intervalSeconds?: number | null;
  window?: string | null;
}

export interface TodoQueue {
  version: 1;
  maxParallel: number;
  defaults?: TodoDefaults;
  timer?: TodoTimer;
  /** Global and per-project pause state persisted across restarts (GAP-09). */
  paused?: QueuePausedState;
  items: TodoItem[];
}

export const DEFAULT_MAX_PARALLEL = 2;
export const DEFAULT_AGENT = 'pi';
/** Only pi runs todo work; the web UI shows this as a read-only runner badge. */
export const ALLOWED_RUNNERS: readonly string[] = ['pi'];
export const DEFAULT_DEFAULTS: TodoDefaults = { agent: DEFAULT_AGENT, model: null, effort: null };
/** Skill a worker starts with when nothing is configured: it reviews its own work and opens a PR. */
export const DEFAULT_SKILL = 'ak-vibe --beta';
/** What a worker runs when the built-in default skill is not installed on this machine. */
export const FALLBACK_SKILL = 'ak-cook';
/**
 * How long a skill list that lacks only the built-in default stays trusted. That miss never fails
 * a todo (it falls back), so asking pi again on every pass would only cost seconds of pi startup.
 */
export const BUILTIN_SKILL_MISS_REFRESH_MS = 10 * 60 * 1000;
/** Every follow-up turn is "more work on the same branch", whatever skill started the todo. */
export const CONTINUE_SKILL = 'ak-cook';
/** Skills that open their own pull request, so the master bot must not open a second one. */
export const PR_OPENING_SKILLS: readonly string[] = ['ak-vibe', 'intec-vibe'];
/** Longest `<name> [--arg …]` a skill setting may hold. */
export const SKILL_SPEC_MAX_CHARS = 120;
/** Failed sends allowed per event before the item stops retrying; 1..10. */
export const NOTIFY_DEFAULT_MAX_ATTEMPTS = 3;
/** Built-in notification footer: the responsible master bot acts on done, others ignore. */
export const DEFAULT_NOTIFY_PROMPT = '→ Nếu event là done và bạn là master phụ trách: kiểm handoff, push, tạo PR base dev gửi PO duyệt; todo ghi "worker đã mở PR" thì chỉ báo PO link PR, không tạo PR mới; KHÔNG approve/merge. Nếu failed/ask: dừng, không push, báo PO ngắn gọn. Bot khác: bỏ qua.';
/** Rendered footer ceiling in characters; longer prompts are cut with an ellipsis, never mid-placeholder. */
export const NOTIFY_PROMPT_MAX_CHARS = 1500;
export const NOTIFY_MIN_ATTEMPTS = 1;
export const NOTIFY_MAX_ATTEMPTS = 10;
/** How long a notify record waits for a busy queue lock before it gives up loudly. */
export const NOTIFY_LOCK_RETRY_MS = 2000;
export const NOTIFY_LOCK_RETRY_INTERVAL_MS = 50;
/** Dispatch rhythm: the default, and the range `--interval` / the Settings field accept. */
export const TIMER_INTERVAL_DEFAULT = 90;
export const TIMER_INTERVAL_MIN = 30;
export const TIMER_INTERVAL_MAX = 900;

/** Prompt outcomes that prove the brief reached the agent. */
export const DELIVERED_OUTCOMES = ['handed-to-terminal', 'journaled'];
/** A launched follow-up agent needs time to appear in `orca agent list` before it reads as done. */
export const SEND_GRACE_MS = 60_000;


export interface RunOptions {
  cmd?: string;
  run?: OrcaRun;
  log?: (line: string) => void;
  now?: () => number;
  /** Test seam: replace the chat CLI that reports todo changes to openmausbot. */
  notify?: Notify;
  /** Test seam: the per-agent peak-RAM estimator, instead of the capacity stats file. */
  estimateMemory?: (key: AgentMemoryKey) => MemoryEstimate;
  /** Test seam: the process tree of one Orca terminal, and its signals. */
  proc?: ProcDeps;
  /** Test seam: waits while a resumed agent starts and between SIGTERM and SIGKILL. */
  resumeSleep?: (ms: number) => void;
  resumePollMs?: number;
  resumeTimeoutMs?: number;
  /** Test seam: how long a resume may wait for RAM before it fails with a clear error. */
  resumeMemoryWaitMs?: number;
  /** Test seam: every verify command goes through this runner instead of a real shell. */
  verifyRunner?: CommandRunner;
  /** Test seam: docker calls (root dir, container list, remove). */
  docker?: DockerRun;
  /** Test seam: free space of the filesystem holding DockerRootDir. */
  statfs?: StatfsFn;
  /** Test seam: `git status --porcelain` of a worktree. */
  gitStatus?: (worktree: string) => string;
  /** Test seam / L2 override: where the run log and evidence of a verify live. */
  verifyOutDir?: (home: string, id: number, at: Date) => string;
  /** Test seam: whether a pid is still alive (the reconcile decides by this). */
  pidAlive?: (pid: number) => boolean;
  /** Test seam & options passed through to the Docker preview pass. */
  preview?: PreviewOptions;
  /** Test seam: the `pi --mode rpc` call that lists the skills a worker can start. */
  skillRun?: SkillRun;
  /** pi executable the skill catalogue is read with; resolved from PATH when absent. */
  piCommand?: string;
  /** Test seam: the `gh`/`glab` call that reads a PR's CI, instead of the real binaries. */
  ciRunner?: CiRunner;
  /** Test seam: the `todo send` that hands a red CI back to the worker; `false` = not delivered. */
  ciSend?: (item: TodoItem, text: string) => boolean | undefined;
}

/** One provider call: `{status, stdout, stderr}` exactly like the CLI that produced it. */
export type CiRunner = (cmd: string, args: string[]) => { status: number; stdout: string; stderr?: string };

export type AdmissionReason = 'over-slot' | 'over-cpu' | 'over-disk' | 'over-memory';

export interface AdmissionSnapshot {
  /** Items holding a worker slot right now. */
  active: number;
  /** Sum of `cost.cpu` over the verifies that are running. */
  cpuUsed: number;
  /** Free GB on the filesystem that holds DockerRootDir; null when it cannot be measured. */
  freeDiskGb: number | null;
  /** Sum of the memory estimates of every live agent; a stopped agent counts as 0. */
  agentMemoryMb?: number;
}

export type Admission = { ok: true } | { ok: false; reason: AdmissionReason; detail: string };


export const RESUME_READY_TIMEOUT_MS = 60_000;
export const RESUME_READY_POLL_MS = 1_000;
/** How long a child may outlive Orca's close before it is signalled. */
export const STOP_TREE_GRACE_MS = 10_000;


export type NotifyResult = { ok: true } | { ok: false; error: string };

/** Test seam: the pass calls this instead of spawning the chat CLI. */
export type Notify = (thread: string, text: string, sendId: string) => NotifyResult;

