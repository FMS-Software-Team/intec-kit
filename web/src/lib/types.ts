/** Mirror of the snapshot `intec web` serves; keep in step with src/web/server.ts. */

export type TodoState =
  | 'ready' | 'dispatching' | 'running' | 'done' | 'approved'
  | 'failed' | 'blocked' | 'cancelled'
  // The agent finished but the project's verify step has not passed yet, or waits for capacity.
  | 'work-done' | 'verify-queued';

export type RunPhase = 'starting' | 'working' | 'waiting' | 'done' | 'failed' | 'unreported';

export type RunRole = 'worker';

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

export type PreviewState =
  | 'queued' | 'running' | 'linting' | 'fixing'
  | 'building' | 'starting' | 'testing' | 'reviewing'
  | 'pr_open' | 'ready' | 'blocked' | 'merged' | 'cancelled';

export type PreviewPhase =
  | 'linting' | 'fixing' | 'building' | 'starting'
  | 'testing' | 'reviewing' | 'pr_open' | 'ready' | 'merged';

export type BlockedReason =
  | 'preview-config' | 'infrastructure' | 'proxy' | 'lint'
  | 'push' | 'rebase' | 'ci' | 'test-fail'
  // `review` only labels journals written before intec dropped its own review round.
  | 'review' | 'pr-closed' | 'pr-in-use' | 'pr-foreign' | 'pr-base-mismatch' | 'capacity'
  | 'disk' | 'verify-spec' | 'reconcile';

export type PreviewActor = 'queue' | 'cli' | 'dashboard' | `bot:${string}`;

export interface PreviewCounters {
  test: number;
  lint: number;
  ci: number;
}

export interface PreviewPhaseTiming {
  startedAt: string;
  endedAt?: string;
}

export interface PreviewData {
  phase: PreviewPhase | 'queued';
  round: number;
  maxRounds: number;
  counters: PreviewCounters;
  blockedReason?: BlockedReason;
  blockedMessage?: string;
  workerPid?: number;
  buildContainerName?: string;
  buildQueuedAt?: string;
  previewHost?: string;
  previewUrl?: string;
  prNumber?: number;
  prUrl?: string;
  headSha?: string;
  imageTag?: string;
  imageDigest?: string;
  contextDigest?: string;
  envFingerprint?: string;
  beImageDigest?: string;
  beSha?: string;
  schemaFingerprint?: string;
  baseSha?: string;
  tls?: 'caddy-internal' | 'ignored';
  lint?: 'pass' | 'none';
  sliceStatus?: 'active' | 'none';
  keepUntil?: string;
  lastPrPollAt?: string;
  consecutivePrPollErrors?: number;
  phases?: Record<string, PreviewPhaseTiming>;
  testing?: { pid?: number; startedAt: string; round: number; sha: string; imageDigest: string };
  lastTest?: {
    sha: string;
    imageDigest: string;
    verdict: 'pass' | 'fail' | 'inconclusive';
    at: string;
    counted: boolean;
    reason?: string;
  };
}

/** Alias kept for callers referencing the todo's Docker preview substate. */
export type TodoPreview = PreviewData;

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
  orphanWorktrees?: string[];
  orcaSessionId: string | null;
  branch: string | null;
  error: string | null;
  /** The agent stopped for a person (Orca waiting/blocked); set by each reconcile pass. */
  needsInput?: boolean;
  question?: string | null;
  followUps?: TodoFollowUp[];
  /** Pull request opened for this todo, when the run reports one. */
  prUrl?: string | null;
  /** Queue priority (higher runs first in worker dispatch). */
  priority?: number;
  /** Docker preview + AI test substate; absent for projects without preview:. */
  preview?: PreviewData;
  /** Credential-free preview URL when surfaced directly on the view. */
  previewUrl?: string | null;
  /** Basic auth username only (password is never included in snapshots). */
  basicAuthUser?: string | null;
  /** Preview database mode ('shared' triggers test-data warning badge). */
  dbState?: 'shared' | 'isolated' | string | null;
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
  /** The worker's run record. */
  run: RunState | null;
  /** Effective models and skill of the next dispatch. */
  runner: { agent: string; model: string | null; effort: string | null; skill?: string };
  /** Skill pinned on this todo; absent resolves from the project and the defaults. */
  skill?: string | null;
  /** Skill the last dispatch started with. */
  ranSkill?: string | null;
  /** What the last dispatch looked twice at without stopping the worker; not an error. */
  warning?: string | null;
  stale: boolean;
  staleMinutes: number | null;
  agentState: string | null;
}

export interface ProjectAgentConfig {
  agent?: string;
  model?: string;
  effort?: string;
  /** `<name> [--arg …]` from `runner.skill` in projects.yaml. */
  skill?: string;
}

export interface ProjectView {
  name: string;
  cwd: string;
  role: string;
  runner?: ProjectAgentConfig;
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
  schemaVersion?: '2';
  generatedAt: string;
  settings: {
    maxParallel: number;
    defaults: {
      agent: string;
      model: string | null;
      effort: string | null;
      notifyThread?: string | null;
      skill?: string | null;
    };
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

export interface SkillInfo {
  name: string;
  description: string;
  /** `user` (installed for the machine) or `project` (`<repo>/.pi/skills`). */
  scope: string;
  path: string | null;
}

export interface SkillCatalogue {
  cwd: string;
  fetchedAt: string;
  error: string | null;
  skills: SkillInfo[];
  /** What a worker runs when neither the todo nor its project names a skill: `defaults.skill`, else the built-in default. */
  defaultSkill?: string;
  /** The built-in default skill, used when `defaults.skill` is not set. */
  builtinSkill?: string;
}

export type KanbanColumn =
  | 'Queue'
  | 'Running'
  | 'Build/Test'
  | 'Fixing'
  | 'Review'
  | 'Ready'
  | 'Blocked'
  | 'Archived';

export type QueueWaitType = 'worker-slot' | 'build-slot' | 'tester-slot' | 'backend-after';

export interface QueueItem {
  id: number;
  position: number;
  project?: string;
  title?: string;
  waitingSince: string;
  waitType: QueueWaitType;
  priority: number;
  etaSec: number | null;
}

export interface QueuePayload {
  schemaVersion: '1';
  generatedAt: string;
  paused: { global: boolean; projects: string[] };
  slots: {
    workerUsed: number;
    workerTotal: number;
    previewBuildUsed: number;
    previewBuildTotal: number;
    runningPreviewsUsed: number;
    maxRunningPreviews: number;
    cpuBudgetUsed: number;
    cpuBudgetTotal: number;
  };
  queue: QueueItem[];
}

export type CapacityWarnLevel = 'ok' | 'warn75' | 'warn90';

export interface CapacityAgent {
  todoId: number;
  agent: string;
  model: string | null;
  rssMb: number;
  estimateMb: number;
  source: string;
  state: 'running' | 'stopped';
}

export interface CapacitySlice {
  name: string;
  status: 'active' | 'none';
  memoryCurrentBytes: number | null;
  memoryHighBytes: number;
  memoryMaxBytes: number;
  cpuQuotaPct: number;
  warnLevel: CapacityWarnLevel;
}

export interface CapacityDisk {
  dockerRootDir: string | null;
  freeGb: number | null;
  buildCacheGb: number | null;
  floorGb: number;
  perTodoDelta: Record<number, number>;
}

export interface CapacityContainerLatest {
  cpuPct: number;
  memoryBytes: number;
  memoryLimitBytes: number;
  diskDeltaBytes: number;
  at: string;
}

export interface CapacityContainerMax10m {
  cpuPct: number;
  memoryBytes: number;
  diskDeltaBytes: number;
}

export interface CapacityContainer {
  todoId: number;
  containerName: string;
  alive: boolean;
  latest: CapacityContainerLatest | null;
  max10m: CapacityContainerMax10m | null;
  warnLevel: CapacityWarnLevel;
}

export interface CapacityPayload {
  schemaVersion: '1';
  generatedAt: string;
  host: { totalMb: number; availableMb: number; psiSome10: number | null };
  agents: CapacityAgent[];
  budget: { agentMemoryBudgetMb: number; reservedMb: number };
  slice?: CapacitySlice;
  cpuBudget?: { used: number; total: number };
  slots?: {
    worker: { used: number; total: number };
    previewBuild: { used: number; total: number };
    tester: { used: number };
    runningPreviews: { used: number; total: number };
  };
  disk?: CapacityDisk;
  containers?: CapacityContainer[];
}

export interface TodoSummaryItem {
  id: number;
  title: string;
  project: string;
  projects: string[];
  agent: string;
  model: string | null;
  state: string;
  lifecycleState: PreviewState;
  kanbanColumn: KanbanColumn;
  round: number;
  maxTestRounds: number;
  previewUrl: string | null;
  basicAuthUser: string | null;
  dbState: 'shared' | 'isolated' | string | null;
  phaseDurations: Record<string, number | null>;
  resources: CapacityContainer | null;
  blockedReason: BlockedReason | null;
  blockedMessage: string | null;
  branch: string | null;
  worktreePath: string | null;
  orphanWorktrees?: string[];
  prNumber: number | null;
  prUrl: string | null;
  priority: number;
  error: string | null;
}

export interface TodosPayload {
  schemaVersion: '1';
  generatedAt: string;
  items: TodoSummaryItem[];
}

export interface TodoPreviewAccessResponse {
  schemaVersion: '1';
  previewUrl: string;
  username: string;
  password: string;
}

export interface TodoPreviewLogResponse {
  schemaVersion: '1';
  todoId: number;
  round: number;
  truncated: boolean;
  log: string;
}

export interface QueuePauseResponse {
  schemaVersion: '1';
  ok: true;
  paused: { global: boolean; projects: string[] };
}

export interface TodoPriorityResponse {
  schemaVersion: '1';
  ok: true;
  id: number;
  priority: number;
}