import { describe, it, expect } from 'vitest';
import {
  agentNeedsInput, attentionReason, bucketOf, KANBAN_COLUMNS, kanbanColumnOf, selectTodos, sortTodos,
} from '../src/dashboard/ax.js';
import {
  agentNeedsInput as webNeedsInput,
  attentionReason as webAttentionReason,
  bucketOf as webBucketOf,
  selectTodos as webSelectTodos,
  sortTodos as webSortTodos,
} from '../web/src/lib/dashboard.js';
import { BLOCKED_REASONS } from '../src/preview-lifecycle.js';
import { BLOCKED_REASON_LABELS } from '../web/src/lib/status.js';
import {
  KANBAN_COLUMNS as WEB_KANBAN_COLUMNS,
  kanbanColumnOf as webKanbanColumnOf,
} from '../web/src/lib/kanban.js';

/**
 * The dashboard rules exist twice: `web/src/lib/dashboard.ts` for the browser and
 * `src/dashboard/ax.ts` for the server. The server cannot import the Vite project, so this
 * test is what keeps `?format=md` and the chips counting the same todo the same way.
 */
function todo(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 1,
    projects: ['alpha'],
    agent: 'pi',
    model: null,
    effort: null,
    name: 'job',
    brief: 'Objective: x',
    after: [],
    state: 'done',
    createdAt: '2026-12-01T00:00:00.000Z',
    worktreePath: null,
    worktrees: [],
    orcaSessionId: null,
    branch: null,
    error: null,
    run: null,
    stale: false,
    staleMinutes: null,
    agentState: null,
    ...overrides,
  };
}

function run(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    runner: 'pi',
    todoId: 1,
    phase: 'working',
    model: 'litellm/m',
    effort: 'high',
    sessionId: 's',
    workspace: { worktreePath: null, worktrees: [] },
    startedAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T01:00:00.000Z',
    lastActivity: { type: 'tool', label: 'read', at: '2026-12-01T01:00:00.000Z' },
    tokens: null,
    checklist: [],
    report: null,
    reportMissing: false,
    violations: [],
    ...overrides,
  };
}

const fixtures: Record<string, Record<string, unknown>> = {
  failed: todo({ id: 1, state: 'failed', error: 'boom' }),
  blocked: todo({ id: 2, state: 'blocked' }),
  done: todo({ id: 3 }),
  approved: todo({ id: 4, state: 'approved' }),
  cancelled: todo({ id: 5, state: 'cancelled' }),
  ready: todo({ id: 6, state: 'ready' }),
  running: todo({ id: 7, state: 'running', run: run() }),
  stale: todo({ id: 8, state: 'running', stale: true, run: run() }),
  missingReport: todo({ id: 9, state: 'running', run: run({ reportMissing: true }) }),
  unreported: todo({ id: 10, state: 'running', run: run({ phase: 'unreported' }) }),
  waiting: todo({ id: 11, state: 'running', run: run({ phase: 'waiting' }) }),
  needsInput: todo({ id: 12, state: 'running', needsInput: true, run: run() }),
  reportFailed: todo({ id: 13, run: run({ report: { status: 'failed', summary: 'x', doneMeans: [], reportedAt: '2026-12-01T02:00:00.000Z' } }) }),
  doneNoRun: todo({ id: 14, createdAt: '2026-12-03T00:00:00.000Z' }),
};

const rows = Object.values(fixtures) as never[];

describe('dashboard rule parity between the server and the web bundle', () => {
  it.each(Object.keys(fixtures))('agrees on %s', (name) => {
    const item = fixtures[name] as never;
    expect(bucketOf(item)).toBe(webBucketOf(item));
    expect(attentionReason(item)).toBe(webAttentionReason(item));
    expect(agentNeedsInput(item)).toBe(webNeedsInput(item));
  });

  it.each(['id', 'updated', 'status'] as const)('sorts the same rows for sort=%s', (sort) => {
    for (const dir of ['asc', 'desc'] as const) {
      expect(sortTodos(rows, sort, dir).map((todo) => todo.id))
        .toEqual(webSortTodos(rows, sort, dir).map((todo) => todo.id));
    }
  });
});

/** Rows that differ by project, branch and model, so filter/project/q/sort can be compared. */
const searchRows = [
  todo({ id: 21, name: 'alpha-fix', projects: ['alpha'], branch: 'feat/a', model: 'litellm/x' }),
  todo({ id: 22, name: 'beta-job', projects: ['beta'], state: 'failed', error: 'boom' }),
  todo({ id: 23, name: 'both-repos', projects: ['alpha', 'beta'], branch: 'fix/b', state: 'running', run: run({ model: 'litellm/y' }) }),
  todo({ id: 24, name: 'closed-thing', projects: ['alpha'], state: 'approved' }),
  todo({ id: 25, name: 'waiting-job', projects: ['beta'], state: 'running', needsInput: true, run: run() }),
] as never[];

const selectQueries: { name: string; query: Record<string, string> }[] = [
  { name: 'no query', query: {} },
  { name: 'filter=all', query: { filter: 'all' } },
  { name: 'filter=problem', query: { filter: 'problem' } },
  { name: 'filter=approve', query: { filter: 'approve' } },
  { name: 'filter=running', query: { filter: 'running' } },
  { name: 'filter=closed', query: { filter: 'closed' } },
  { name: 'project=alpha', query: { project: 'alpha' } },
  { name: 'project=beta', query: { project: 'beta' } },
  { name: 'project trimmed', query: { project: ' beta ' } },
  { name: 'project unknown', query: { project: 'gamma' } },
  { name: 'q matches id', query: { q: '#23' } },
  { name: 'q matches name', query: { q: 'JOB' } },
  { name: 'q matches branch', query: { q: 'feat/' } },
  { name: 'q matches run model', query: { q: 'litellm/y' } },
  { name: 'q matches nothing', query: { q: 'không-có-gì' } },
  { name: 'sort=updated asc', query: { sort: 'updated', dir: 'asc' } },
  { name: 'sort=status asc', query: { sort: 'status', dir: 'asc' } },
  { name: 'sort=id asc', query: { sort: 'id', dir: 'asc' } },
  { name: 'sort=updated desc', query: { sort: 'updated', dir: 'desc' } },
  { name: 'sort=status desc', query: { sort: 'status', dir: 'desc' } },
  { name: 'filter+project+q+sort', query: { filter: 'problem', project: 'alpha', q: 'job', sort: 'updated', dir: 'asc' } },
  { name: 'filter=closed+sort=status', query: { filter: 'closed', sort: 'status', dir: 'desc' } },
  { name: 'filter=running+project+q', query: { filter: 'running', project: 'beta', q: 'job' } },
];

describe('row selection parity between the server and the web bundle', () => {
  it.each(selectQueries)('selects the same ordered ids for $name', ({ query }) => {
    const serverIds = selectTodos(searchRows, query as never).map((todo) => todo.id);
    const webIds = webSelectTodos(searchRows, query as never).map((todo) => todo.id);
    expect(serverIds).toEqual(webIds);
  });
});

/**
 * v0.10.0 stopped snapshotting model/effort into the queue item: a fresh todo keeps
 * `model: null` and the model is resolved at run time. Search must see that resolved value,
 * otherwise the todo is invisible to a query by the model that will actually run it.
 */
describe('resolved runner model in search', () => {
  const rows = [
    todo({
      id: 31,
      name: 'fresh-job',
      state: 'ready',
      model: null,
      runner: { agent: 'pi', model: 'litellm/fresh', effort: 'high' },
    }),
    todo({
      id: 32,
      name: 'bare-job',
      state: 'ready',
      model: null,
      runner: { agent: 'pi', model: null, effort: null },
    }),
  ] as never[];

  it('finds the todo by the model the dispatcher would resolve', () => {
    expect(selectTodos(rows, { q: 'litellm/fresh' } as never).map((item) => item.id)).toEqual([31]);
    expect(webSelectTodos(rows, { q: 'litellm/fresh' } as never).map((item) => item.id)).toEqual([31]);
  });

  it('never matches a todo whose queue and project name no model', () => {
    expect(selectTodos(rows, { q: 'litellm/fresh' } as never).map((item) => item.id)).not.toContain(32);
    expect(webSelectTodos(rows, { q: 'litellm/fresh' } as never).map((item) => item.id)).not.toContain(32);
  });

  it('still matches the snapshot when the runner is absent', () => {
    const legacy = [todo({ id: 33, name: 'legacy', model: 'litellm/old' })] as never[];
    expect(webSelectTodos(legacy, { q: 'litellm/old' } as never).map((item) => item.id)).toEqual([33]);
  });
});

describe('kanban 13-state to 7-column parity', () => {
  it('matches active columns and all 13 PreviewState mappings between server and web', () => {
    expect([...WEB_KANBAN_COLUMNS]).toEqual([...KANBAN_COLUMNS]);
    const states = [
      'queued',
      'running',
      'linting',
      'building',
      'starting',
      'testing',
      'fixing',
      'reviewing',
      'pr_open',
      'ready',
      'blocked',
      'merged',
      'cancelled',
    ] as const;
    for (const s of states) {
      expect(webKanbanColumnOf(s)).toBe(kanbanColumnOf(s));
    }
  });
});

describe('blocked reason parity', () => {
  it('labels every reason the server can store, and nothing else', () => {
    expect(Object.keys(BLOCKED_REASON_LABELS).sort()).toEqual([...BLOCKED_REASONS].sort());
    expect(BLOCKED_REASON_LABELS['pr-foreign']).toBeTruthy();
    expect(BLOCKED_REASON_LABELS['pr-base-mismatch']).toBeTruthy();
  });
});
