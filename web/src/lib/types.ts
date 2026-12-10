/** Mirror of the snapshot `intec web` serves; keep in step with src/web/server.ts. */

export type TodoState =
  | 'ready' | 'dispatching' | 'running' | 'done' | 'approved'
  | 'failed' | 'blocked' | 'cancelled'
  // The agent finished but the project's verify step has not passed yet, or waits for capacity.
  | 'work-done' | 'verify-queued';

export type RunPhase = 'starting' | 'working' | 'waiting' | 'done' | 'failed' | 'unreported';

export type RunRole = 'worker' | 'reviewer';

export interface ChecklistItem {
  key: string;
  subject: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface RunActivity {
  type: string;
  label: string;
  at: string;
}

export interface RunReport {
  status: 'done' | 'failed';
  summary: string;
  doneMeans: { item: string; ok: boolean }[];
  reportedAt: string;
}

export interface RunViolation {
  at: string;
  tool: string;
  path: string;
  reason: string;
}

export interface RunState {
  version: number;
  runner: string;
  todoId: number;
  role: RunRole;
  /** Reviewer attempt; null for the worker. */
  attempt: number | null;
  phase: RunPhase;
  model: string | null;
  effort: string | null;
  configuredModel?: string | null;
  configuredEffort?: string | null;
  nonce?: string | null;
  terminalHandle?: string | null;
  oracleSessionId?: string | null;
  sessionId: string | null;
  workspace: { worktreePath: string | null; worktrees: string[] };
  startedAt: string;
  updatedAt: string;
  lastActivity: RunActivity | null;
  tokens: { used: number; contextWindow: number } | null;
  checklist: ChecklistItem[];
  report: RunReport | null;
  reportMissing: boolean;
  violations: RunViolation[];
}

export interface TodoFollowUp {
  at: string;
  text: string;
  via: 'terminal' | 'launch';
}

export type ReviewState = 'idle' | 'queued' | 'running' | 'agreed' | 'blocked';

export type TodoMailKind = 'findings' | 'question' | 'answer' | 'fix' | 'verdict';

export interface TodoMail {
  at: string;
  from: 'main' | 'reviewer';
  kind: TodoMailKind;
  text: string;
  blocking?: number;
}

export interface TodoReview {
  state: ReviewState;
  round: number;
  /** Monotonic attempt; the detached child claims the next one. */
  attempt: number;
  messages: TodoMail[];
  error?: string;
  mainTerminal?: string;
  reviewerTerminal?: string;
  pid?: number;
  startedAt?: string;
  logPath?: string;
}

export interface ReviewConfig {
  enabled?: boolean;
  rounds?: number;
  agent?: string;
  model?: string | null;
  effort?: string | null;
}

export interface TodoView {
  id: number;
  projects: string[];
  agent: string;
  model: string | null;
  effort: string | null;
  name: string;
  brief: string;
  after: number[];
  state: TodoState;
  createdAt: string;
  worktreePath: string | null;
  worktrees: string[];
  orcaSessionId: string | null;
  branch: string | null;
  error: string | null;
  /** The agent stopped for a person (Orca waiting/blocked); set by each reconcile pass. */
  needsInput?: boolean;
  question?: string | null;
  followUps?: TodoFollowUp[];
  /** Pull request opened for this todo, when the run reports one. */
  prUrl?: string | null;
  /** openmausbot chat thread this todo reports to; null when it reports nowhere. */
  notifyThread?: string | null;
  /** Event keys already reported, so the same news is never sent twice. */
  notified?: string[];
  /** Last failed send, shown as a warning in the drawer; null once a send works again. */
  notifyError?: string | null;
  /** Failed sends since the last success. */
  notifyAttempts?: number;
  /** When the last send was attempted. */
  lastNotifyAt?: string | null;
  /** Set once the retry cap was reached; the event stays unsent until a person looks. */
  notifyGaveUp?: string | null;
  reviewOrcaSessionId?: string | null;
  reviewConfig?: ReviewConfig;
  review?: TodoReview;
  /** The worker's run record. */
  run: RunState | null;
  /** The reviewer's newest attempt, labelled with role and attempt. */
  reviewRun: RunState | null;
  /** Effective models of the next dispatch and the next review. */
  runner: { agent: string; model: string | null; effort: string | null };
  reviewer: { agent: string; model: string | null; effort: string | null };
  stale: boolean;
  staleMinutes: number | null;
  agentState: string | null;
}

export interface ProjectAgentConfig {
  agent?: string;
  model?: string;
  effort?: string;
}

export interface ProjectView {
  name: string;
  cwd: string;
  role: string;
  runner?: ProjectAgentConfig;
  review?: ProjectAgentConfig;
  exists: boolean;
  inOrca: boolean;
  repoId: string | null;
}

export interface ProjectSuggestion {
  repoId: string;
  path: string;
  displayName: string;
  alias: string;
  registered: boolean;
  registryName: string | null;
}

export interface Snapshot {
  generatedAt: string;
  settings: {
    maxParallel: number;
    defaults: { agent: string; model: string | null; effort: string | null; notifyThread?: string | null; review?: ReviewConfig };
    /** Dispatch schedule: seconds between passes, and the local window (`null` = 24/7). */
    timer: { intervalSeconds: number; window: string | null };
    runner: string;
    allowedRunners: string[];
  };
  projects: ProjectView[];
  suggestions: ProjectSuggestion[];
  todos: TodoView[];
  brokenRuns: { file: string; error: string }[];
  errors: { orca?: string; queue?: string };
}

export interface ModelInfo {
  provider: string;
  id: string;
  ref: string;
  context: string;
  maxOut: string;
  thinking: boolean;
  images: boolean;
}

export interface ModelCache {
  fetchedAt: string;
  error: string | null;
  models: ModelInfo[];
}