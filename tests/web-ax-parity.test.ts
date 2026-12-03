import { describe, it, expect } from 'vitest';
import {
  agentNeedsInput, attentionReason, bucketOf, sortTodos,
} from '../src/dashboard/ax.js';
import {
  agentNeedsInput as webNeedsInput,
  attentionReason as webAttentionReason,
  bucketOf as webBucketOf,
  sortTodos as webSortTodos,
} from '../web/src/lib/dashboard.js';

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
