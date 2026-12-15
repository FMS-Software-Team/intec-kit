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
}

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

