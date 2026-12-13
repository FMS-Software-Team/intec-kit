import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import {
  DEFAULT_DEFAULTS, DEFAULT_MAX_PARALLEL, type TodoItem, type TodoQueue, type TodoState,
} from './todos/types.js';

export const PREVIEW_STATES = [
  'queued',
  'running',
  'linting',
  'fixing',
  'building',
  'starting',
  'testing',
  'reviewing',
  'pr_open',
  'ready',
  'blocked',
  'merged',
  'cancelled',
] as const;

export type PreviewState = (typeof PREVIEW_STATES)[number];

export const PREVIEW_PHASES = [
  'linting',
  'fixing',
  'building',
  'starting',
  'testing',
  'reviewing',
  'pr_open',
  'ready',
  'merged',
] as const;

export type PreviewPhase = (typeof PREVIEW_PHASES)[number];

export const BLOCKED_REASONS = [
  'preview-config',
  'infrastructure',
  'proxy',
  'lint',
  'push',
  'rebase',
  'ci',
  'test-fail',
  'review',
  'pr-closed',
  'pr-in-use',
  'capacity',
  'disk',
  'verify-spec',
  'reconcile',
] as const;

export type BlockedReason = (typeof BLOCKED_REASONS)[number];

export type PreviewActor = 'queue' | 'cli' | 'dashboard' | `bot:${string}`;

export interface PreviewCounters {
  test: number;   // cap 3; reset on manual retry/unblock
  review: number; // cap 4; reset on review agreed or manual retry/unblock
  lint: number;   // cap 5; reset on lint pass or manual retry/unblock
  ci: number;     // cap 4; reset on CI pass or manual retry/unblock
}

export const PREVIEW_COUNTER_CAPS: PreviewCounters = {
  test: 3,
  review: 4,
  lint: 5,
  ci: 4,
};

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

export interface QueuePausedState {
  global?: boolean;
  projects?: string[];
}

export type TodoQueueWithPreview = TodoQueue & {
  paused?: QueuePausedState;
};

export type TodoItemWithPreview = TodoItem & {
  priority?: number;
  preview?: PreviewData;
};

export class PreviewTransitionError extends Error {
  readonly code = 'INVALID_TRANSITION' as const;
  constructor(
    readonly from: PreviewState,
    readonly to: PreviewState,
    message?: string,
  ) {
    super(message ?? `invalid preview state transition: ${from} -> ${to}`);
    this.name = 'PreviewTransitionError';
  }
}

export function defaultPreviewCounters(): PreviewCounters {
  return { test: 0, review: 0, lint: 0, ci: 0 };
}

export function blankPreviewData(maxRounds = 3): PreviewData {
  return {
    phase: 'queued',
    round: 0,
    maxRounds,
    counters: defaultPreviewCounters(),
  };
}

const LEGACY_PHASE_MAP: Record<string, PreviewPhase> = {
  'pr-draft': 'building',
  'preview-building': 'building',
  'ai-testing': 'testing',
  'pr-ready': 'ready',
};

export function migrateLegacyPreviewPhase(
  rawPhase: string,
  onWarn?: (msg: string) => void,
  where = 'preview.phase',
): PreviewPhase | 'queued' {
  if (rawPhase === 'queued' || PREVIEW_PHASES.includes(rawPhase as PreviewPhase)) {
    return rawPhase as PreviewPhase | 'queued';
  }
  const migrated = LEGACY_PHASE_MAP[rawPhase];
  if (migrated) return migrated;
  onWarn?.(`${where}: unknown phase "${rawPhase}", preserving as queued`);
  return 'queued';
}

function asObj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function nonNegInt(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : fallback;
}

function optStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function parseCounters(raw: unknown): PreviewCounters {
  const o = asObj(raw);
  if (!o) return defaultPreviewCounters();
  return {
    test: nonNegInt(o.test, 0),
    review: nonNegInt(o.review, 0),
    lint: nonNegInt(o.lint, 0),
    ci: nonNegInt(o.ci, 0),
  };
}

function parsePhases(raw: unknown): Record<string, PreviewPhaseTiming> | undefined {
  const o = asObj(raw);
  if (!o) return undefined;
  const out: Record<string, PreviewPhaseTiming> = {};
  for (const [k, v] of Object.entries(o)) {
    const timing = asObj(v);
    if (!timing || typeof timing.startedAt !== 'string' || !timing.startedAt) continue;
    out[k] = {
      startedAt: timing.startedAt,
      ...(typeof timing.endedAt === 'string' && timing.endedAt ? { endedAt: timing.endedAt } : {}),
    };
  }
  return Object.keys(out).length ? out : undefined;
}

export function parsePreviewData(
  raw: unknown,
  where = 'preview',
  onWarn?: (msg: string) => void,
): PreviewData | undefined {
  if (raw === undefined || raw === null) return undefined;
  const o = asObj(raw);
  if (!o) {
    onWarn?.(`${where}: preview block is not a mapping, ignoring`);
    return undefined;
  }
  const rawPhase = typeof o.phase === 'string' ? o.phase : 'queued';
  const phase = migrateLegacyPreviewPhase(rawPhase, onWarn, `${where}.phase`);

  let blockedReason: BlockedReason | undefined;
  if (typeof o.blockedReason === 'string' && o.blockedReason.trim()) {
    const r = o.blockedReason.trim();
    if (BLOCKED_REASONS.includes(r as BlockedReason)) {
      blockedReason = r as BlockedReason;
    } else {
      onWarn?.(`${where}.blockedReason "${r}" is unknown`);
      blockedReason = 'infrastructure';
    }
  }

  const testingObj = asObj(o.testing);
  const testing = testingObj && typeof testingObj.startedAt === 'string'
    ? {
      ...(typeof testingObj.pid === 'number' && Number.isInteger(testingObj.pid) ? { pid: testingObj.pid } : {}),
      startedAt: testingObj.startedAt,
      round: nonNegInt(testingObj.round, 1),
      sha: typeof testingObj.sha === 'string' ? testingObj.sha : '',
      imageDigest: typeof testingObj.imageDigest === 'string' ? testingObj.imageDigest : '',
    }
    : undefined;

  const lastTestObj = asObj(o.lastTest);
  const verdictRaw = lastTestObj?.verdict;
  const verdict = verdictRaw === 'pass' || verdictRaw === 'fail' || verdictRaw === 'inconclusive'
    ? verdictRaw
    : null;
  const lastTest: PreviewData['lastTest'] = lastTestObj && verdict
    ? {
      sha: typeof lastTestObj.sha === 'string' ? lastTestObj.sha : '',
      imageDigest: typeof lastTestObj.imageDigest === 'string' ? lastTestObj.imageDigest : '',
      verdict,
      at: typeof lastTestObj.at === 'string' ? lastTestObj.at : new Date(0).toISOString(),
      counted: Boolean(lastTestObj.counted),
      ...(typeof lastTestObj.reason === 'string' && lastTestObj.reason ? { reason: lastTestObj.reason } : {}),
    }
    : undefined;

  const phases = parsePhases(o.phases);
  const tls = o.tls === 'caddy-internal' || o.tls === 'ignored' ? o.tls : undefined;
  const lint = o.lint === 'pass' || o.lint === 'none' ? o.lint : undefined;
  const sliceStatus = o.sliceStatus === 'active' || o.sliceStatus === 'none' ? o.sliceStatus : undefined;

  return {
    phase,
    round: nonNegInt(o.round, 0),
    maxRounds: typeof o.maxRounds === 'number' && Number.isInteger(o.maxRounds) && o.maxRounds >= 1 ? o.maxRounds : 3,
    counters: parseCounters(o.counters),
    ...(blockedReason ? { blockedReason } : {}),
    ...(optStr(o.blockedMessage) ? { blockedMessage: optStr(o.blockedMessage) } : {}),
    ...(typeof o.workerPid === 'number' && Number.isInteger(o.workerPid) ? { workerPid: o.workerPid } : {}),
    ...(optStr(o.buildContainerName) ? { buildContainerName: optStr(o.buildContainerName) } : {}),
    ...(optStr(o.buildQueuedAt) ? { buildQueuedAt: optStr(o.buildQueuedAt) } : {}),
    ...(optStr(o.previewHost) ? { previewHost: optStr(o.previewHost) } : {}),
    ...(optStr(o.previewUrl) ? { previewUrl: optStr(o.previewUrl) } : {}),
    ...(typeof o.prNumber === 'number' && Number.isInteger(o.prNumber) ? { prNumber: o.prNumber } : {}),
    ...(optStr(o.prUrl) ? { prUrl: optStr(o.prUrl) } : {}),
    ...(optStr(o.headSha) ? { headSha: optStr(o.headSha) } : {}),
    ...(optStr(o.imageTag) ? { imageTag: optStr(o.imageTag) } : {}),
    ...(optStr(o.imageDigest) ? { imageDigest: optStr(o.imageDigest) } : {}),
    ...(optStr(o.contextDigest) ? { contextDigest: optStr(o.contextDigest) } : {}),
    ...(optStr(o.envFingerprint) ? { envFingerprint: optStr(o.envFingerprint) } : {}),
    ...(optStr(o.beImageDigest) ? { beImageDigest: optStr(o.beImageDigest) } : {}),
    ...(optStr(o.beSha) ? { beSha: optStr(o.beSha) } : {}),
    ...(optStr(o.schemaFingerprint) ? { schemaFingerprint: optStr(o.schemaFingerprint) } : {}),
    ...(optStr(o.baseSha) ? { baseSha: optStr(o.baseSha) } : {}),
    ...(tls ? { tls } : {}),
    ...(lint ? { lint } : {}),
    ...(sliceStatus ? { sliceStatus } : {}),
    ...(optStr(o.keepUntil) ? { keepUntil: optStr(o.keepUntil) } : {}),
    ...(optStr(o.lastPrPollAt) ? { lastPrPollAt: optStr(o.lastPrPollAt) } : {}),
    ...(typeof o.consecutivePrPollErrors === 'number' && Number.isInteger(o.consecutivePrPollErrors)
      ? { consecutivePrPollErrors: o.consecutivePrPollErrors }
      : {}),
    ...(phases ? { phases } : {}),
    ...(testing ? { testing } : {}),
    ...(lastTest ? { lastTest } : {}),
  };
}

export function serializePreviewData(preview: PreviewData): Record<string, unknown> {
  return {
    phase: preview.phase,
    round: preview.round,
    maxRounds: preview.maxRounds,
    counters: {
      test: preview.counters.test,
      review: preview.counters.review,
      lint: preview.counters.lint,
      ci: preview.counters.ci,
    },
    ...(preview.blockedReason ? { blockedReason: preview.blockedReason } : {}),
    ...(preview.blockedMessage ? { blockedMessage: preview.blockedMessage } : {}),
    ...(preview.workerPid !== undefined ? { workerPid: preview.workerPid } : {}),
    ...(preview.buildContainerName ? { buildContainerName: preview.buildContainerName } : {}),
    ...(preview.buildQueuedAt ? { buildQueuedAt: preview.buildQueuedAt } : {}),
    ...(preview.previewHost ? { previewHost: preview.previewHost } : {}),
    ...(preview.previewUrl ? { previewUrl: preview.previewUrl } : {}),
    ...(preview.prNumber !== undefined ? { prNumber: preview.prNumber } : {}),
    ...(preview.prUrl ? { prUrl: preview.prUrl } : {}),
    ...(preview.headSha ? { headSha: preview.headSha } : {}),
    ...(preview.imageTag ? { imageTag: preview.imageTag } : {}),
    ...(preview.imageDigest ? { imageDigest: preview.imageDigest } : {}),
    ...(preview.contextDigest ? { contextDigest: preview.contextDigest } : {}),
    ...(preview.envFingerprint ? { envFingerprint: preview.envFingerprint } : {}),
    ...(preview.beImageDigest ? { beImageDigest: preview.beImageDigest } : {}),
    ...(preview.beSha ? { beSha: preview.beSha } : {}),
    ...(preview.schemaFingerprint ? { schemaFingerprint: preview.schemaFingerprint } : {}),
    ...(preview.baseSha ? { baseSha: preview.baseSha } : {}),
    ...(preview.tls ? { tls: preview.tls } : {}),
    ...(preview.lint ? { lint: preview.lint } : {}),
    ...(preview.sliceStatus ? { sliceStatus: preview.sliceStatus } : {}),
    ...(preview.keepUntil ? { keepUntil: preview.keepUntil } : {}),
    ...(preview.lastPrPollAt ? { lastPrPollAt: preview.lastPrPollAt } : {}),
    ...(preview.consecutivePrPollErrors !== undefined ? { consecutivePrPollErrors: preview.consecutivePrPollErrors } : {}),
    ...(preview.phases && Object.keys(preview.phases).length ? { phases: preview.phases } : {}),
    ...(preview.testing ? { testing: preview.testing } : {}),
    ...(preview.lastTest ? { lastTest: preview.lastTest } : {}),
  };
}

/** Tolerant reader for todos.yaml used by Dashboard/Preview/CLI show without dropping unknown states (AC-23b). */
export function loadTodosTolerant(
  home: string,
  opts: { onWarn?: (msg: string) => void } = {},
): TodoQueueWithPreview {
  const file = path.join(home, '.config', 'intec', 'todos.yaml');
  if (!fs.existsSync(file)) {
    return { version: 1, maxParallel: DEFAULT_MAX_PARALLEL, defaults: { ...DEFAULT_DEFAULTS }, items: [] };
  }
  const rawUnknown: unknown = YAML.parse(fs.readFileSync(file, 'utf-8'));
  const raw = asObj(rawUnknown);
  if (!raw) {
    opts.onWarn?.(`${file}: root is not a mapping`);
    return { version: 1, maxParallel: DEFAULT_MAX_PARALLEL, defaults: { ...DEFAULT_DEFAULTS }, items: [] };
  }
  const maxParallel = typeof raw.maxParallel === 'number' && Number.isInteger(raw.maxParallel) && raw.maxParallel >= 1
    ? raw.maxParallel
    : DEFAULT_MAX_PARALLEL;
  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items: TodoItemWithPreview[] = [];

  for (let i = 0; i < rawItems.length; i++) {
    const o = asObj(rawItems[i]);
    if (!o || typeof o.id !== 'number' || !Number.isInteger(o.id) || o.id <= 0) {
      opts.onWarn?.(`${file}: items[${i}] missing valid numeric id`);
      continue;
    }
    const rawState = typeof o.state === 'string' ? o.state : 'ready';
    const knownStates: readonly string[] = [
      'ready', 'dispatching', 'running', 'done', 'approved', 'failed', 'blocked', 'cancelled', 'work-done', 'verify-queued',
    ];
    if (!knownStates.includes(rawState)) {
      opts.onWarn?.(`${file}: items[${i}] (#${o.id}) has unknown state "${rawState}"`);
    }
    const preview = parsePreviewData(o.preview, `${file}: items[${i}].preview`, opts.onWarn);
    const priority = typeof o.priority === 'number' && Number.isFinite(o.priority) ? o.priority : undefined;
    const item: TodoItemWithPreview = {
      id: o.id,
      projects: Array.isArray(o.projects) ? o.projects.filter((p): p is string => typeof p === 'string') : [],
      agent: typeof o.agent === 'string' && o.agent ? o.agent : 'pi',
      model: typeof o.model === 'string' ? o.model : null,
      effort: typeof o.effort === 'string' ? o.effort : null,
      name: typeof o.name === 'string' && o.name ? o.name : `todo-${o.id}`,
      brief: typeof o.brief === 'string' ? o.brief : '',
      after: Array.isArray(o.after) ? o.after.filter((n): n is number => typeof n === 'number') : [],
      state: rawState as TodoState,
      createdAt: typeof o.createdAt === 'string' ? o.createdAt : new Date(0).toISOString(),
      worktreePath: typeof o.worktreePath === 'string' ? o.worktreePath : null,
      ...(Array.isArray(o.worktrees) ? { worktrees: o.worktrees.filter((w): w is string => typeof w === 'string') } : {}),
      orcaSessionId: typeof o.orcaSessionId === 'string' ? o.orcaSessionId : null,
      operationId: typeof o.operationId === 'string' ? o.operationId : null,
      branch: typeof o.branch === 'string' ? o.branch : null,
      error: typeof o.error === 'string' ? o.error : null,
      ...(o.needsInput === true ? { needsInput: true, question: typeof o.question === 'string' ? o.question : null } : {}),
      ...(o.reviewConfig && typeof o.reviewConfig === 'object' ? { reviewConfig: o.reviewConfig as TodoItem['reviewConfig'] } : {}),
      ...(o.review && typeof o.review === 'object' ? { review: o.review as TodoItem['review'] } : {}),
      ...(o.verify && typeof o.verify === 'object' ? { verify: o.verify as TodoItem['verify'] } : {}),
      ...(typeof o.verifySlot === 'number' ? { verifySlot: o.verifySlot } : {}),
      ...(typeof o.verifyOut === 'string' ? { verifyOut: o.verifyOut } : {}),
      ...(priority !== undefined ? { priority } : {}),
      ...(preview ? { preview } : {}),
    };
    items.push(item);
  }
  items.sort((a, b) => a.id - b.id);
  const defaults = asObj(raw.defaults) ? (raw.defaults as unknown as TodoQueue['defaults']) : { ...DEFAULT_DEFAULTS };
  const pausedObj = asObj(raw.paused);
  const paused: QueuePausedState | undefined = pausedObj
    ? {
      ...(pausedObj.global === true ? { global: true } : {}),
      ...(Array.isArray(pausedObj.projects)
        ? { projects: pausedObj.projects.filter((p): p is string => typeof p === 'string') }
        : {}),
    }
    : undefined;
  return {
    version: 1,
    maxParallel,
    defaults,
    items,
    ...(paused && (paused.global || paused.projects?.length) ? { paused } : {}),
  };
}

// ---------------------------------------------------------------------------
// 13-state pure projection (GAP-01)

function isReviewEnabledFor(
  item: Pick<TodoItem, 'reviewConfig'>,
  queue?: Pick<TodoQueue, 'defaults'>,
): boolean {
  const shared = queue?.defaults?.review ?? {};
  const own = item.reviewConfig ?? {};
  if (shared.enabled === false) return false;
  return own.enabled ?? shared.enabled ?? false;
}

export function projectPreviewState(
  item: TodoItemWithPreview,
  queue?: Pick<TodoQueue, 'defaults'>,
): PreviewState {
  const preview = item.preview;
  const phase = preview?.phase;

  switch (item.state) {
    case 'cancelled':
      return 'cancelled';
    case 'blocked':
    case 'failed':
      return 'blocked';
    case 'approved':
      return 'merged';
    case 'ready':
    case 'verify-queued':
      return 'queued';
    case 'dispatching':
    case 'running':
      return phase === 'fixing' ? 'fixing' : 'running';
    case 'work-done': {
      if (!preview) return 'testing';
      if (phase === 'queued') return 'queued';
      if (phase === 'linting') return 'linting';
      if (phase === 'fixing') return 'fixing';
      if (phase === 'starting') return 'starting';
      if (phase === 'testing') return 'testing';
      if (phase === 'building') return 'building';
      return 'building';
    }
    case 'done': {
      if (item.review?.state === 'blocked') return 'blocked';
      if (phase === 'merged') return 'merged';
      if (phase === 'pr_open') return 'pr_open';
      if (phase === 'ready') return 'ready';
      if (phase === 'reviewing') return 'reviewing';
      if (preview && isReviewEnabledFor(item, queue) && item.review?.state !== 'agreed') {
        return 'reviewing';
      }
      return 'ready';
    }
    default:
      // Unknown state in tolerant reads projects conservatively without crashing.
      return 'queued';
  }
}

// ---------------------------------------------------------------------------
// State transition table & counter reset rules (GAP-10)

const VALID_TRANSITIONS: Record<PreviewState, readonly PreviewState[]> = {
  queued: ['running', 'blocked', 'cancelled'],
  running: ['linting', 'fixing', 'blocked', 'cancelled'],
  linting: ['fixing', 'building', 'blocked', 'cancelled'],
  fixing: ['linting', 'building', 'blocked', 'cancelled'],
  building: ['starting', 'blocked', 'cancelled'],
  starting: ['testing', 'fixing', 'blocked', 'cancelled'],
  testing: ['fixing', 'reviewing', 'blocked', 'cancelled'],
  reviewing: ['fixing', 'pr_open', 'blocked', 'cancelled'],
  pr_open: ['fixing', 'ready', 'blocked', 'cancelled'],
  ready: ['merged', 'blocked', 'cancelled'],
  blocked: ['queued', 'cancelled'],
  merged: [],
  cancelled: [],
};

export function canTransition(from: PreviewState, to: PreviewState): boolean {
  return VALID_TRANSITIONS[from]?.includes(to) ?? false;
}

export function resetCountersOnTransition(
  counters: PreviewCounters,
  from: PreviewState,
  to: PreviewState,
  opts: { manualRetry?: boolean; reviewAgreed?: boolean } = {},
): PreviewCounters {
  if (opts.manualRetry || (from === 'blocked' && to === 'queued')) {
    return defaultPreviewCounters();
  }
  const next = { ...counters };
  if (from === 'linting' && to === 'building') {
    next.lint = 0;
  }
  if ((from === 'reviewing' && to === 'pr_open') || opts.reviewAgreed) {
    next.review = 0;
  }
  if (from === 'pr_open' && to === 'ready') {
    next.ci = 0;
  }
  return next;
}

const PHASE_TIMING_KEY: Partial<Record<PreviewState, string>> = {
  queued: 'queue',
  linting: 'lint',
  building: 'build',
  starting: 'start',
  testing: 'test',
  fixing: 'fix',
  reviewing: 'review',
  pr_open: 'ci',
};

export function recordPhaseTransitionTiming(
  phases: Record<string, PreviewPhaseTiming> | undefined,
  from: PreviewState,
  to: PreviewState,
  nowIso: string,
): Record<string, PreviewPhaseTiming> {
  const out: Record<string, PreviewPhaseTiming> = { ...(phases ?? {}) };
  const fromKey = PHASE_TIMING_KEY[from];
  if (fromKey && out[fromKey] && !out[fromKey].endedAt) {
    out[fromKey] = { ...out[fromKey], endedAt: nowIso };
  }
  const toKey = PHASE_TIMING_KEY[to];
  if (toKey) {
    out[toKey] = { startedAt: nowIso };
  }
  return out;
}

export interface TransitionOptions {
  home: string;
  item: TodoItemWithPreview;
  from?: PreviewState;
  to: PreviewState;
  actor: PreviewActor;
  reason?: string;
  blockedReason?: BlockedReason;
  blockedMessage?: string;
  now?: number;
  manualRetry?: boolean;
  reviewAgreed?: boolean;
}

export function transitionPreviewState(opts: TransitionOptions): {
  from: PreviewState;
  to: PreviewState;
  journalWritten: boolean;
} {
  const from = opts.from ?? projectPreviewState(opts.item);
  const to = opts.to;
  const round = opts.item.preview?.round ?? 0;

  // Idempotent repeat when current state already matches `to` and last journal matches key
  if (from !== to && !canTransition(from, to)) {
    throw new PreviewTransitionError(from, to);
  }
  if (from === to) {
    const deduped = appendJournalEntry(
      opts.home,
      {
        todo: opts.item.id,
        from,
        to,
        actor: opts.actor,
        reason: opts.reason ?? to,
        round,
      },
      { now: opts.now },
    );
    return { from, to, journalWritten: deduped.appended };
  }

  const nowMs = opts.now ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const preview = opts.item.preview ?? blankPreviewData();
  const nextCounters = resetCountersOnTransition(preview.counters, from, to, {
    manualRetry: opts.manualRetry,
    reviewAgreed: opts.reviewAgreed,
  });
  const nextPhases = recordPhaseTransitionTiming(preview.phases, from, to, nowIso);

  preview.counters = nextCounters;
  preview.phases = nextPhases;

  if (to === 'blocked') {
    preview.blockedReason = opts.blockedReason ?? preview.blockedReason ?? 'infrastructure';
    if (opts.blockedMessage) preview.blockedMessage = opts.blockedMessage;
    opts.item.state = 'blocked';
  } else if (to === 'cancelled') {
    opts.item.state = 'cancelled';
  } else if (to === 'merged') {
    preview.phase = 'merged';
    opts.item.state = 'done';
  } else if (to === 'ready') {
    preview.phase = 'ready';
    opts.item.state = 'done';
  } else if (to === 'pr_open') {
    preview.phase = 'pr_open';
    opts.item.state = 'done';
  } else if (to === 'reviewing') {
    preview.phase = 'reviewing';
    opts.item.state = 'done';
  } else if (to === 'queued') {
    preview.phase = 'queued';
    delete preview.blockedReason;
    delete preview.blockedMessage;
    opts.item.state = opts.item.worktreePath ? 'work-done' : 'ready';
  } else if (to === 'running') {
    opts.item.state = 'running';
  } else {
    preview.phase = to;
    opts.item.state = 'work-done';
  }
  opts.item.preview = preview;

  const { appended } = appendJournalEntry(
    opts.home,
    {
      todo: opts.item.id,
      from,
      to,
      actor: opts.actor,
      reason: opts.reason ?? to,
      round,
    },
    { now: nowMs },
  );
  return { from, to, journalWritten: appended };
}

// ---------------------------------------------------------------------------
// Append-only preview-journal.jsonl with dedupe & 30d / 20MB rotation

export const JOURNAL_MAX_BYTES = 20 * 1024 * 1024;
export const JOURNAL_MAX_AGE_DAYS = 30;

export interface PreviewJournalEntry {
  todo: number;
  from: PreviewState;
  to: PreviewState;
  at: string;
  actor: PreviewActor;
  reason: string;
  round: number;
}

export function previewJournalPath(home: string): string {
  return path.join(home, '.config', 'intec', 'preview-journal.jsonl');
}

function sameDedupeKey(a: PreviewJournalEntry, b: Omit<PreviewJournalEntry, 'at'>): boolean {
  return a.todo === b.todo && a.from === b.from && a.to === b.to && a.round === b.round && a.actor === b.actor;
}

export function parseJournalLines(
  text: string,
  onWarn?: (msg: string) => void,
): PreviewJournalEntry[] {
  const entries: PreviewJournalEntry[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as Partial<PreviewJournalEntry>;
      if (typeof parsed.todo !== 'number' || typeof parsed.from !== 'string' || typeof parsed.to !== 'string') {
        onWarn?.(`preview-journal: malformed entry ignored`);
        continue;
      }
      entries.push({
        todo: parsed.todo,
        from: parsed.from as PreviewState,
        to: parsed.to as PreviewState,
        at: typeof parsed.at === 'string' ? parsed.at : new Date(0).toISOString(),
        actor: (typeof parsed.actor === 'string' ? parsed.actor : 'queue') as PreviewActor,
        reason: typeof parsed.reason === 'string' ? parsed.reason : '',
        round: typeof parsed.round === 'number' ? parsed.round : 0,
      });
    } catch {
      onWarn?.(`preview-journal: corrupt JSONL line skipped`);
    }
  }
  return entries;
}

function rotateJournalIfNeeded(
  file: string,
  nowMs: number,
  maxBytes: number,
  maxAgeDays: number,
): boolean {
  if (!fs.existsSync(file)) return false;
  const stat = fs.statSync(file);
  const cutoff = nowMs - maxAgeDays * 24 * 3600 * 1000;
  let needsRotate = stat.size > maxBytes;
  if (!needsRotate && stat.size > 0) {
    const entries = parseJournalLines(fs.readFileSync(file, 'utf-8'));
    if (entries.length > 0) {
      const firstAt = Date.parse(entries[0].at);
      if (Number.isFinite(firstAt) && firstAt < cutoff) {
        needsRotate = true;
      }
    }
  }
  if (!needsRotate) return false;
  const rotated = `${file}.${new Date(nowMs).toISOString().replace(/[:.]/g, '-')}`;
  fs.renameSync(file, rotated);
  return true;
}

export function appendJournalEntry(
  home: string,
  input: Omit<PreviewJournalEntry, 'at'> & { at?: string },
  opts: { now?: number; maxBytes?: number; maxAgeDays?: number } = {},
): { appended: boolean; rotated: boolean; entry: PreviewJournalEntry } {
  const file = previewJournalPath(home);
  const nowMs = opts.now ?? Date.now();
  const maxBytes = opts.maxBytes ?? JOURNAL_MAX_BYTES;
  const maxAgeDays = opts.maxAgeDays ?? JOURNAL_MAX_AGE_DAYS;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });

  const existing = fs.existsSync(file) ? parseJournalLines(fs.readFileSync(file, 'utf-8')) : [];
  const last = existing[existing.length - 1];
  if (last && sameDedupeKey(last, input)) {
    return { appended: false, rotated: false, entry: last };
  }

  const rotated = rotateJournalIfNeeded(file, nowMs, maxBytes, maxAgeDays);
  const entry: PreviewJournalEntry = {
    todo: input.todo,
    from: input.from,
    to: input.to,
    at: input.at ?? new Date(nowMs).toISOString(),
    actor: input.actor,
    reason: input.reason,
    round: input.round,
  };
  const fd = fs.openSync(file, 'a', 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(entry)}\n`, 'utf-8');
  } finally {
    fs.closeSync(fd);
  }
  return { appended: true, rotated, entry };
}

export function readJournalTail(
  home: string,
  opts: { limit?: number; todoId?: number; onWarn?: (msg: string) => void } = {},
): PreviewJournalEntry[] {
  const file = previewJournalPath(home);
  if (!fs.existsSync(file)) return [];
  const entries = parseJournalLines(fs.readFileSync(file, 'utf-8'), opts.onWarn);
  const filtered = opts.todoId !== undefined ? entries.filter((e) => e.todo === opts.todoId) : entries;
  const limit = opts.limit ?? 50;
  return limit > 0 ? filtered.slice(-limit) : filtered;
}
