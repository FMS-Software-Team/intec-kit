import fs from 'node:fs';
import path from 'node:path';
import type { CapacityPayload } from './capacity.js';
import type { DockerPreviewRunner } from './docker-preview.js';
import { loadEvidenceBundle, type EvidenceBundle } from './evidence-bundle.js';
import {
  PREVIEW_DEFAULT_AUTH_USERNAME, loadBasicAuthCredentials, type PreviewProjectConfig,
} from './preview-config.js';
import {
  defaultPreviewCounters, loadTodosTolerant, projectPreviewState, readJournalTail,
  type BlockedReason, type PreviewCounters, type PreviewJournalEntry, type PreviewPhaseTiming,
  type PreviewState, type TodoItemWithPreview, type TodoQueueWithPreview,
} from './preview-lifecycle.js';
import {
  type PreviewStatsCollector, computeBuildEtaP50, measureDockerDisk, readSliceStatus,
  type DockerDiskInfo, type PreviewContainerSummary, type SliceStatus,
} from './preview-stats.js';
import { VERDICT_FILE, parseVerdict, type TestVerdict } from './preview-verify-spec.js';
import { loadRegistry, type ProjectRegistry } from './projects.js';
import { capacityOf, maxRunningPreviewsOf, type StatfsFn } from './verify.js';

export type KanbanColumnId =
  | 'Queue'
  | 'Running'
  | 'Build/Test'
  | 'Fixing'
  | 'Review'
  | 'Ready'
  | 'Blocked'
  | 'Archived';

/** Seven active columns shown on the Kanban board; completed/cancelled items stay archived outside the board. */
export const KANBAN_COLUMNS = [
  'Queue',
  'Running',
  'Build/Test',
  'Fixing',
  'Review',
  'Ready',
  'Blocked',
] as const satisfies readonly KanbanColumnId[];

/** Maps the 13-state PreviewState projection to the 7 Kanban columns (GAP-07). */
export function kanbanColumnOf(state: PreviewState): KanbanColumnId {
  switch (state) {
    case 'queued':
      return 'Queue';
    case 'running':
    case 'linting':
      return 'Running';
    case 'building':
    case 'starting':
    case 'testing':
      return 'Build/Test';
    case 'fixing':
      return 'Fixing';
    case 'reviewing':
    case 'pr_open':
      return 'Review';
    case 'ready':
      return 'Ready';
    case 'blocked':
      return 'Blocked';
    case 'merged':
    case 'cancelled':
      return 'Archived';
  }
}

export function stripUrlCredentials(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    u.username = '';
    u.password = '';
    return u.toString().replace(/\/$/, '');
  } catch {
    return raw.replace(/(https?:\/\/)[^:@/\s]+:[^@/\s]+@/gi, '$1');
  }
}

export function computePhaseDurations(
  phases: Record<string, PreviewPhaseTiming> | undefined,
): Record<string, number | null> {
  if (!phases) return {};
  const out: Record<string, number | null> = {};
  for (const [k, timing] of Object.entries(phases)) {
    if (!timing.startedAt || !timing.endedAt) {
      out[k] = null;
      continue;
    }
    const start = Date.parse(timing.startedAt);
    const end = Date.parse(timing.endedAt);
    out[k] = Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : null;
  }
  return out;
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
  kanbanColumn: KanbanColumnId;
  round: number;
  maxTestRounds: number;
  previewUrl: string | null;
  basicAuthUser: string | null;
  dbState: 'shared' | null;
  phaseDurations: Record<string, number | null>;
  resources: PreviewContainerSummary | null;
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

export interface VerdictSummaryView {
  overall: TestVerdict | null;
  round: number | null;
  at: string | null;
  reason: string | null;
  acCount: number;
  passedCount: number;
  failedCount: number;
}

/**
 * The detail counters. `review` belonged to the two-session review intec no longer runs; schema "1"
 * only ever adds fields, so it is still sent, always 0, and never stored.
 */
export type TodoDetailCounters = PreviewCounters & {
  /** @deprecated always 0: intec no longer runs its own review. */
  review: 0;
};

export interface TodoDetailPayload extends TodoSummaryItem {
  schemaVersion: '1';
  generatedAt: string;
  /** What the last dispatch looked twice at without stopping; null when nothing. */
  warning: string | null;
  preview: {
    image_digest: string | null;
    context_digest: string | null;
    env_fingerprint: string | null;
    be_image_digest: string | null;
    be_sha: string | null;
    schema_fingerprint: string | null;
    base_sha: string | null;
    tls: 'caddy-internal' | 'ignored';
    lint: 'pass' | 'none' | null;
    degraded: boolean;
  };
  counters: TodoDetailCounters;
  phases: Record<string, PreviewPhaseTiming>;
  verdictSummary: VerdictSummaryView | null;
  journalTail: PreviewJournalEntry[];
  evidenceBundle: EvidenceBundle | null;
}

function readVerdictSummary(item: TodoItemWithPreview): VerdictSummaryView | null {
  if (item.worktreePath) {
    const verdictPath = path.join(item.worktreePath, 'plans', 'reports', VERDICT_FILE);
    if (fs.existsSync(verdictPath)) {
      try {
        const parsed = parseVerdict(fs.readFileSync(verdictPath, 'utf-8'));
        return {
          overall: parsed.overall,
          round: item.preview?.round ?? null,
          at: parsed.header.time ?? item.preview?.lastTest?.at ?? null,
          reason: item.preview?.lastTest?.reason ?? null,
          acCount: parsed.rows.length,
          passedCount: parsed.rows.filter((r) => r.result === 'PASS').length,
          failedCount: parsed.rows.filter((r) => r.result === 'FAIL').length,
        };
      } catch {
        // fall back to lastTest
      }
    }
  }
  if (!item.preview?.lastTest) return null;
  return {
    overall: item.preview.lastTest.verdict,
    round: item.preview.round ?? null,
    at: item.preview.lastTest.at,
    reason: item.preview.lastTest.reason ?? null,
    acCount: 0,
    passedCount: 0,
    failedCount: 0,
  };
}

function basicAuthUsernameOf(home: string): string {
  const loaded = loadBasicAuthCredentials(home);
  return loaded.credentials?.username ?? PREVIEW_DEFAULT_AUTH_USERNAME;
}

function previewConfigOf(registry: ProjectRegistry | null, item: TodoItemWithPreview): PreviewProjectConfig | null {
  return registry?.sessions.find((s) => s.name === item.projects[0])?.preview ?? null;
}

export function serializeTodoSummary(opts: {
  home: string;
  item: TodoItemWithPreview;
  queue: TodoQueueWithPreview;
  registry?: ProjectRegistry | null;
  statsCollector?: PreviewStatsCollector;
  now?: number;
}): TodoSummaryItem {
  const { home, item, queue } = opts;
  const now = opts.now ?? Date.now();
  const cfg = previewConfigOf(opts.registry ?? null, item);
  const lifecycleState = projectPreviewState(item, queue);
  const hasPreview = Boolean(item.preview || cfg);
  const blockedReason: BlockedReason | null = item.preview?.blockedReason
    ?? (lifecycleState === 'blocked' ? 'infrastructure' : null);

  return {
    id: item.id,
    title: item.name,
    project: item.projects[0] ?? '',
    projects: item.projects,
    agent: item.agent,
    model: item.model,
    state: item.state,
    lifecycleState,
    kanbanColumn: kanbanColumnOf(lifecycleState),
    round: item.preview?.round ?? 0,
    maxTestRounds: item.preview?.maxRounds ?? cfg?.maxTestRounds ?? 3,
    previewUrl: stripUrlCredentials(item.preview?.previewUrl),
    basicAuthUser: hasPreview ? basicAuthUsernameOf(home) : null,
    dbState: hasPreview ? 'shared' : null,
    phaseDurations: computePhaseDurations(item.preview?.phases),
    resources: opts.statsCollector ? opts.statsCollector.getSummary(item.id, now) : null,
    blockedReason,
    blockedMessage: item.preview?.blockedMessage ?? null,
    branch: item.branch,
    worktreePath: item.worktreePath,
    ...(item.orphanWorktrees?.length ? { orphanWorktrees: item.orphanWorktrees } : {}),
    prNumber: item.preview?.prNumber ?? null,
    prUrl: item.preview?.prUrl ?? null,
    priority: item.priority ?? 0,
    error: item.error,
  };
}

/**
 * Single serializer shared by `GET /api/todos/:id` and `intec todo show <id> --json` (R-V26 / AC-40).
 */
export function serializeTodoDetail(opts: {
  home: string;
  item: TodoItemWithPreview;
  queue: TodoQueueWithPreview;
  registry?: ProjectRegistry | null;
  statsCollector?: PreviewStatsCollector;
  now?: number;
}): TodoDetailPayload {
  const now = opts.now ?? Date.now();
  const summary = serializeTodoSummary({ ...opts, now });
  const cfg = previewConfigOf(opts.registry ?? null, opts.item);
  const p = opts.item.preview;
  return {
    schemaVersion: '1',
    generatedAt: new Date(now).toISOString(),
    ...summary,
    warning: opts.item.warning ?? null,
    preview: {
      image_digest: p?.imageDigest ?? null,
      context_digest: p?.contextDigest ?? null,
      env_fingerprint: p?.envFingerprint ?? null,
      be_image_digest: p?.beImageDigest ?? null,
      be_sha: p?.beSha ?? null,
      schema_fingerprint: p?.schemaFingerprint ?? null,
      base_sha: p?.baseSha ?? null,
      tls: p?.tls ?? (cfg?.tlsFallbackInsecure ? 'ignored' : 'caddy-internal'),
      lint: p?.lint ?? null,
      degraded: p?.sliceStatus === 'none',
    },
    counters: { ...(p?.counters ?? defaultPreviewCounters()), review: 0 },
    phases: p?.phases ? { ...p.phases } : {},
    verdictSummary: readVerdictSummary(opts.item),
    journalTail: readJournalTail(opts.home, { todoId: opts.item.id, limit: 20 }),
    evidenceBundle: loadEvidenceBundle(opts.home, opts.item.id),
  };
}

export type QueueWaitType = 'worker-slot' | 'build-slot' | 'tester-slot' | 'backend-after';

export interface QueueWaitingEntry {
  id: number;
  project: string;
  title: string;
  position: number;
  waitingSince: string;
  waitType: QueueWaitType;
  priority: number;
  etaSec: number | null;
}

export interface QueuePayload {
  schemaVersion: '1';
  generatedAt: string;
  paused: {
    global: boolean;
    projects: string[];
  };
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
  queue: QueueWaitingEntry[];
}

export function buildQueuePayload(opts: {
  home: string;
  queue?: TodoQueueWithPreview;
  registry?: ProjectRegistry | null;
  now?: number;
}): QueuePayload {
  const now = opts.now ?? Date.now();
  const queue = opts.queue ?? loadTodosTolerant(opts.home);
  let reg = opts.registry;
  if (reg === undefined) {
    try { reg = loadRegistry(opts.home); } catch { reg = null; }
  }
  const capacity = capacityOf(reg ?? {});

  const workerUsed = queue.items.filter((i) => i.state === 'running' || i.state === 'dispatching').length;
  const activeBuild = queue.items.filter((i) => i.preview?.workerPid && projectPreviewState(i, queue) === 'building').length;
  const runningStates = new Set<PreviewState>(['starting', 'testing', 'reviewing', 'pr_open', 'ready']);
  const runningPreviewsUsed = queue.items.filter((i) => i.preview && runningStates.has(projectPreviewState(i, queue))).length;
  const cpuBudgetUsed = queue.items
    .filter((i) => i.verify?.state === 'running')
    .reduce((sum, i) => sum + (reg?.sessions.find((s) => s.name === i.projects[0])?.verify?.cost.cpu ?? 1), 0)
    + (activeBuild > 0
      ? queue.items
        .filter((i) => i.preview?.workerPid && projectPreviewState(i, queue) === 'building')
        .reduce((sum, i) => sum + (previewConfigOf(reg, i)?.build.cpu ?? 2), 0)
      : 0);

  const waitingRaw: Omit<QueueWaitingEntry, 'position'>[] = [];
  for (const item of queue.items) {
    const pState = projectPreviewState(item, queue);
    const project = item.projects[0] ?? '';
    if (pState === 'queued') {
      waitingRaw.push({
        id: item.id,
        project,
        title: item.name,
        waitingSince: item.createdAt,
        waitType: 'worker-slot',
        priority: item.priority ?? 0,
        etaSec: computeBuildEtaP50(opts.home, project),
      });
    } else if (pState === 'building' && !item.preview?.workerPid) {
      waitingRaw.push({
        id: item.id,
        project,
        title: item.name,
        waitingSince: item.preview?.buildQueuedAt ?? item.createdAt,
        waitType: 'build-slot',
        priority: item.priority ?? 0,
        etaSec: computeBuildEtaP50(opts.home, project),
      });
    } else if (pState === 'testing' && !item.preview?.testing && !item.preview?.workerPid) {
      waitingRaw.push({
        id: item.id,
        project,
        title: item.name,
        waitingSince: item.preview?.phases?.test?.startedAt ?? item.createdAt,
        waitType: 'tester-slot',
        priority: item.priority ?? 0,
        etaSec: computeBuildEtaP50(opts.home, project),
      });
    }
  }

  waitingRaw.sort((a, b) => {
    if (a.waitType === 'worker-slot' && b.waitType === 'worker-slot' && b.priority !== a.priority) {
      return b.priority - a.priority;
    }
    return Date.parse(a.waitingSince) - Date.parse(b.waitingSince) || a.id - b.id;
  });

  return {
    schemaVersion: '1',
    generatedAt: new Date(now).toISOString(),
    paused: {
      global: queue.paused?.global === true,
      projects: queue.paused?.projects ?? [],
    },
    slots: {
      workerUsed,
      workerTotal: queue.maxParallel,
      previewBuildUsed: activeBuild,
      previewBuildTotal: 1,
      runningPreviewsUsed,
      maxRunningPreviews: maxRunningPreviewsOf(capacity),
      cpuBudgetUsed,
      cpuBudgetTotal: capacity.cpu_budget,
    },
    queue: waitingRaw.map((entry, idx) => ({ ...entry, position: idx + 1 })),
  };
}

export interface TodosPayload {
  schemaVersion: '1';
  generatedAt: string;
  items: TodoSummaryItem[];
}

export function buildTodosPayload(opts: {
  home: string;
  queue?: TodoQueueWithPreview;
  registry?: ProjectRegistry | null;
  statsCollector?: PreviewStatsCollector;
  now?: number;
}): TodosPayload {
  const now = opts.now ?? Date.now();
  const queue = opts.queue ?? loadTodosTolerant(opts.home);
  let reg = opts.registry;
  if (reg === undefined) {
    try { reg = loadRegistry(opts.home); } catch { reg = null; }
  }
  return {
    schemaVersion: '1',
    generatedAt: new Date(now).toISOString(),
    items: queue.items.map((item) => serializeTodoSummary({
      home: opts.home, item, queue, registry: reg, statsCollector: opts.statsCollector, now,
    })),
  };
}

export interface ExtendedCapacityPayload extends CapacityPayload {
  slice: SliceStatus;
  cpuBudget: { used: number; total: number };
  slots: {
    worker: { used: number; total: number };
    previewBuild: { used: number; total: number };
    tester: { used: number };
    runningPreviews: { used: number; total: number };
  };
  disk: DockerDiskInfo;
  containers: PreviewContainerSummary[];
}

export function buildExtendedCapacityPayload(opts: {
  home: string;
  base: CapacityPayload;
  queue?: TodoQueueWithPreview;
  registry?: ProjectRegistry | null;
  statsCollector?: PreviewStatsCollector;
  slice?: SliceStatus;
  disk?: DockerDiskInfo;
  docker?: DockerPreviewRunner;
  statfs?: StatfsFn;
  now?: number;
}): ExtendedCapacityPayload {
  const now = opts.now ?? Date.now();
  const queue = opts.queue ?? loadTodosTolerant(opts.home);
  let reg = opts.registry;
  if (reg === undefined) {
    try { reg = loadRegistry(opts.home); } catch { reg = null; }
  }
  const capacity = capacityOf(reg ?? {});
  const qPayload = buildQueuePayload({ home: opts.home, queue, registry: reg, now });
  const testerUsed = queue.items.filter((i) => Boolean(i.preview?.testing) || projectPreviewState(i, queue) === 'testing').length;
  const containers = opts.statsCollector ? opts.statsCollector.getAllSummaries(now) : [];
  const perTodoDelta: Record<number, number> = {};
  for (const c of containers) {
    const bytes = c.latest?.diskDeltaBytes ?? c.max10m?.diskDeltaBytes;
    if (typeof bytes === 'number') perTodoDelta[c.todoId] = bytes;
  }
  const slice = opts.slice ?? readSliceStatus({ runner: opts.docker });
  const disk = opts.disk ?? (opts.docker
    ? measureDockerDisk({ floorGb: capacity.disk_floor_gb, runner: opts.docker, statfs: opts.statfs, perTodoDelta })
    : {
      dockerRootDir: null,
      freeGb: null,
      buildCacheGb: null,
      floorGb: capacity.disk_floor_gb,
      perTodoDelta,
    });

  return {
    ...opts.base,
    slice,
    cpuBudget: { used: qPayload.slots.cpuBudgetUsed, total: qPayload.slots.cpuBudgetTotal },
    slots: {
      worker: { used: qPayload.slots.workerUsed, total: qPayload.slots.workerTotal },
      previewBuild: { used: qPayload.slots.previewBuildUsed, total: qPayload.slots.previewBuildTotal },
      tester: { used: testerUsed },
      runningPreviews: { used: qPayload.slots.runningPreviewsUsed, total: qPayload.slots.maxRunningPreviews },
    },
    disk,
    containers,
  };
}
