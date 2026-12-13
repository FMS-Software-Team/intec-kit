import type { AgentMemoryKey, MemoryEstimate } from "../memory.js";
import type { ProcDeps } from "../proc-tree.js";
import type { PreviewOptions } from "../preview.js";
import type { PreviewData, QueuePausedState } from "../preview-lifecycle.js";
import type { OrcaRun } from "../projects.js";
import type { CommandRunner, DockerRun, StatfsFn } from "../verify.js";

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

/** Where one review conversation stands; `idle` only appears on a queue that names it explicitly. */
export type ReviewState = 'idle' | 'queued' | 'running' | 'agreed' | 'blocked';

/** `queued` is claimed by a pass before the detached child starts; `agreed`/`blocked` are terminal. */
export const REVIEW_STATES: readonly ReviewState[] = ['idle', 'queued', 'running', 'agreed', 'blocked'];

/** Only these five kinds travel over the review mail, so the tree and the web drawer can name them. */
export type TodoMailKind = 'findings' | 'question' | 'answer' | 'fix' | 'verdict';

export const TODO_MAIL_KINDS: readonly TodoMailKind[] = ['findings', 'question', 'answer', 'fix', 'verdict'];

/** One message between the two sessions of a todo review. */
export interface TodoMail {
  at: string;
  from: 'main' | 'reviewer';
  kind: TodoMailKind;
  /** At most REVIEW_TEXT_MAX characters; the reviewer's job is to be short. */
  text: string;
  /** How many findings the reviewer calls blocking; absent outside `findings`. */
  blocking?: number;
}

/** The review sub-process of one todo: its standing and the whole exchange. */
export interface TodoReview {
  state: ReviewState;
  /** Round reached by the review that is running (or last ran). */
  round: number;
  /** Monotonic attempt number; `intec todo review` opens the next one. 0 only on old records. */
  attempt: number;
  messages: TodoMail[];
  /** Why the review stopped at `blocked`; one short line. */
  error?: string;
  /**
   * Set by `todo send` on a blocked review: the follow-up answers its findings, so the queue may
   * open the next attempt once the worker is done. Cleared when that attempt is claimed.
   */
  reopen?: boolean;
  /** Handles of the two sessions, so a later round types into the right terminal. */
  mainTerminal?: string;
  reviewerTerminal?: string;
  /**
   * Every reviewer terminal this todo has opened, oldest first. A reviewer opens a terminal of the
   * same agent in the same worktree, so all of them must be excluded from the worker's candidates.
   * Older records only carry `reviewerTerminal`; that reads as a list of one.
   */
  reviewerTerminals?: string[];
  /** Pid of the detached `intec todo review` child that owns this attempt. */
  pid?: number;
  /** When this attempt was claimed (or started by hand). */
  startedAt?: string;
  /**
   * Last time a pass saw the reviewer working (its terminal alive and its transcript still moving).
   * A `running` record with no pid is kept alive by this mark instead of being blocked on sight.
   */
  lastSeenAt?: string;
  /** stdout/stderr of the detached child, so a crash explains itself. */
  logPath?: string;
}

/** Where a party's reply can be read: pi's own session file, the Orca transcript, or the terminal. */
export type ReviewVia = 'jsonl' | 'transcript' | 'terminal';

export const REVIEW_VIAS: readonly ReviewVia[] = ['jsonl', 'transcript', 'terminal'];

/**
 * The channel that delivered the last accepted review reply, kept on the todo rather than inside
 * `review` so the stored review shape the dashboard reads does not change.
 */
export interface ReviewChannel {
  via: ReviewVia;
  /** Session file, transcript session id or terminal handle the reply came from. */
  source: string | null;
}

/**
 * Review settings, on the queue defaults or on one todo. Every field is optional so a
 * per-todo flag only overrides the one value it names.
 */
export interface ReviewConfig {
  enabled?: boolean;
  rounds?: number;
  agent?: string;
  model?: string | null;
  effort?: string | null;
  /** Ceiling of one review turn in seconds; 60..7200, default 1800. */
  turnTimeoutSeconds?: number;
  /** How many reviews may run at once; 1..10, default 2. */
  maxParallel?: number;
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
  /** The reviewer's Orca session; one per todo, launched once for the whole conversation. */
  reviewOrcaSessionId?: string | null;
  /** Per-todo review flags; absent falls back to `queue.defaults.review`. */
  reviewConfig?: ReviewConfig;
  /** The review sub-process, absent until a review has run. */
  review?: TodoReview;
  /** The worker session, recorded once so a stopped agent can be resumed on `todo send`. */
  session?: TodoAgentSession;
  /** When the stop conditions first held, so the idle grace is measured from one place. */
  stopEligibleAt?: string;
  /** When the worker was stopped to free its RAM; cleared when it runs again. */
  stoppedAt?: string;
  /** Channel that delivered the last review reply, so `todo show` names it instead of guessing. */
  reviewChannel?: ReviewChannel;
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
  /** Absent keeps the review off, so a queue written before it exists behaves as before. */
  review?: ReviewConfig;
  /** Absent keeps the default retry cap, so an older queue keeps its old behaviour. */
  notify?: NotifyConfig;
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
/** Failed sends allowed per event before the item stops retrying; 1..10. */
export const NOTIFY_DEFAULT_MAX_ATTEMPTS = 3;
/** Built-in notification footer: the responsible master bot acts on done/review-agreed, others ignore. */
export const DEFAULT_NOTIFY_PROMPT = '→ Nếu event là done/review-agreed và bạn là master phụ trách: kiểm handoff, push, tạo PR base dev gửi PO duyệt; KHÔNG approve/merge. Nếu failed/ask/review-blocked: dừng, không push, báo PO ngắn gọn. Bot khác: bỏ qua.';
/** Rendered footer ceiling in characters; longer prompts are cut with an ellipsis, never mid-placeholder. */
export const NOTIFY_PROMPT_MAX_CHARS = 1500;
export const NOTIFY_MIN_ATTEMPTS = 1;
export const NOTIFY_MAX_ATTEMPTS = 10;
/** How long a notify record waits for a busy queue lock before it gives up loudly. */
export const NOTIFY_LOCK_RETRY_MS = 2000;
export const NOTIFY_LOCK_RETRY_INTERVAL_MS = 50;
/** Rounds a review runs by default, and the hard limits `--review-rounds` accepts. */
/** Dispatch rhythm: the default, and the range `--interval` / the Settings field accept. */
export const TIMER_INTERVAL_DEFAULT = 90;
export const TIMER_INTERVAL_MIN = 30;
export const TIMER_INTERVAL_MAX = 900;

/** Rounds a review runs by default, and the hard limits `--review-rounds` accepts. */
export const REVIEW_DEFAULT_ROUNDS = 4;
export const REVIEW_MIN_ROUNDS = 1;
export const REVIEW_MAX_ROUNDS = 10;
/** Longest mail text kept; anything longer is cut when it is read. */
export const REVIEW_TEXT_MAX = 1000;
/** How often a waiting review re-reads an agent, and how long one reply may take. */
export const REVIEW_POLL_MS = 10_000;
/** Historical ceiling of one turn, kept so a caller that imports it still compiles. */
export const REVIEW_TURN_TIMEOUT_MS = 600_000;
/** Effective default per-turn ceiling, in seconds, when neither the todo nor the queue names one. */
export const REVIEW_DEFAULT_TURN_TIMEOUT_S = 1800;
export const REVIEW_MIN_TURN_TIMEOUT_S = 60;
export const REVIEW_MAX_TURN_TIMEOUT_S = 7200;
/**
 * The per-turn wait is an idle timeout: real activity extends it, and this ceiling stops a session
 * that keeps working forever. A caller that deliberately set a shorter timeout keeps its own value.
 */
export const REVIEW_HARD_CAP_MS = 7_200_000;
export const REVIEW_MIN_HARD_CAP_MS = 600_000;
/** Consecutive read hiccups (a rotating file, a busy CLI) a turn tolerates before it blocks. */
export const REVIEW_READ_RETRIES = 3;
/** An upstream provider failure (502/429/socket reset) is worth this many waits in one round. */
export const REVIEW_UPSTREAM_RETRIES = 3;
/** No provider delay makes a review wait longer than this, whatever `retry_after` says. */
export const REVIEW_UPSTREAM_RETRY_CAP_MS = 120_000;
/** First backoff when the provider names no `retry_after`; it doubles per retry. */
export const REVIEW_UPSTREAM_RETRY_BASE_MS = 1_000;
/** Reminders sent when a pi turn ends without the mail block; then the review blocks at once. */
export const REVIEW_PROTOCOL_REMINDERS = 2;
/** Characters of an earlier attempt's mail quoted into a resumed review prompt. */
export const REVIEW_HISTORY_BUDGET = 6_000;
export const REVIEW_TERMINAL_ROWS = 400;
export const REVIEW_TRANSCRIPT_LIMIT = 40;
export const REVIEW_ERROR_MAX = 300;
/** How many reviews run at once when neither the queue nor a caller names a cap. */
export const REVIEW_DEFAULT_MAX_PARALLEL = 2;
export const REVIEW_MIN_MAX_PARALLEL = 1;
export const REVIEW_MAX_MAX_PARALLEL = 10;
/** A queued claim with no live child for this long is a lost review, not a waiting one. */
export const REVIEW_QUEUED_TIMEOUT_MS = 120_000;
/** How many trailing log lines a blocked review quotes as its reason. */
export const REVIEW_LOG_TAIL_LINES = 5;
/** Prompt outcomes that prove the brief reached the agent. */
export const DELIVERED_OUTCOMES = ['handed-to-terminal', 'journaled'];
/** A launched follow-up agent needs time to appear in `orca agent list` before it reads as done. */
export const SEND_GRACE_MS = 60_000;
export const MISSING_MODEL_ERROR =
  'Chưa cấu hình model: hãy đặt model mặc định tại intec web (Cài đặt) hoặc khai runner.model/review.model cho dự án trong ~/.config/intec/projects.yaml';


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
  /** Test seam: the review loop's blocking wait between reads, and its clock limits. */
  reviewSleep?: (ms: number) => void;
  reviewPollMs?: number;
  reviewTimeoutMs?: number;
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
  /** Test seam: starts the detached child that runs one review attempt. */
  spawnReview?: ReviewSpawn;
  /** Test seam: whether a pid is still alive (the reconcile decides by this). */
  pidAlive?: (pid: number) => boolean;
  /** Test seam & options passed through to the Docker preview pass. */
  preview?: PreviewOptions;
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


export interface ReviewJob {
  id: number;
  attempt: number;
  logPath: string;
}

export interface ReviewSpawnResult {
  pid: number | null;
  error?: string;
}

/** Test seam: starts the detached child that runs one review attempt. */
export type ReviewSpawn = (
  job: ReviewJob & { home: string },
  extra?: { reviewTimeoutMs?: number },
) => ReviewSpawnResult;

export type NotifyResult = { ok: true } | { ok: false; error: string };

/** Test seam: the pass calls this instead of spawning the chat CLI. */
export type Notify = (thread: string, text: string, sendId: string) => NotifyResult;

