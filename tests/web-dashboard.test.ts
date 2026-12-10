import { describe, expect, it } from 'vitest';
import {
  attentionReason, bucketOf, countTodos, emptyAlias, jiraKey, reviewLabelOf, runDuration, shortModel, sortTodos,
  type TodoBucket,
} from '../web/src/lib/dashboard.ts';
import { buildUrlSearch, readUrlState } from '../web/src/lib/url-state.ts';
import type { RunState, TodoView } from '../web/src/lib/types.ts';

const STARTED = '2026-12-03T10:00:00.000Z';

function run(overrides: Partial<RunState> = {}): RunState {
  return {
    version: 1,
    runner: 'pi',
    todoId: 1,
    role: 'worker',
    attempt: null,
    phase: 'working',
    model: 'litellm/m',
    effort: null,
    sessionId: 's-1',
    workspace: { worktreePath: '/tmp/wt', worktrees: [] },
    startedAt: STARTED,
    updatedAt: '2026-12-03T10:12:00.000Z',
    lastActivity: { type: 'tool', label: 'edit', at: '2026-12-03T10:12:00.000Z' },
    tokens: null,
    checklist: [],
    report: null,
    reportMissing: false,
    violations: [],
    ...overrides,
  };
}

function todo(overrides: Partial<TodoView> & { id: number }): TodoView {
  return {
    projects: ['alpha'],
    agent: 'pi',
    model: null,
    effort: null,
    name: `job-${overrides.id}`,
    brief: 'Objective: x',
    after: [],
    state: 'ready',
    createdAt: '2026-12-01T00:00:00.000Z',
    worktreePath: null,
    worktrees: [],
    orcaSessionId: null,
    branch: null,
    error: null,
    run: null,
    reviewRun: null,
    runner: { agent: 'pi', model: null, effort: null },
    reviewer: { agent: 'pi', model: null, effort: null },
    stale: false,
    staleMinutes: null,
    agentState: null,
    ...overrides,
  };
}

describe('dashboard counts', () => {
  const todos: TodoView[] = [
    todo({ id: 1, state: 'ready' }),
    todo({ id: 2, state: 'dispatching' }),
    todo({ id: 3, state: 'running', run: run({ todoId: 3 }) }),
    todo({ id: 4, state: 'done' }),
    todo({ id: 5, state: 'approved' }),
    todo({ id: 6, state: 'cancelled' }),
    todo({ id: 7, state: 'failed', error: 'boom' }),
    todo({ id: 8, state: 'blocked' }),
    todo({ id: 9, state: 'done', run: run({ todoId: 9, report: { status: 'failed', summary: 'x', doneMeans: [], reportedAt: STARTED } }) }),
    todo({ id: 10, state: 'running', run: run({ todoId: 10, reportMissing: true }) }),
    todo({ id: 11, state: 'done', run: run({ todoId: 11, phase: 'unreported' }) }),
    todo({ id: 12, state: 'running', run: run({ todoId: 12, phase: 'waiting' }) }),
  ];

  it('puts every todo in exactly one of the four buckets and the counts are disjoint', () => {
    const counts = countTodos(todos);
    const bucketSum = counts.approve + counts.problem + counts.running + counts.closed;
    expect(counts.total).toBe(todos.length);
    expect(bucketSum).toBe(todos.length);
    for (const item of todos) {
      const matching: TodoBucket[] = (['approve', 'problem', 'running', 'closed'] as TodoBucket[])
        .filter((bucket) => bucket === bucketOf(item));
      expect(matching).toHaveLength(1);
    }
    expect(counts.running).toBe(todos.filter((t) => bucketOf(t) === 'running').length);
    expect(counts.approve).toBe(todos.filter((t) => bucketOf(t) === 'approve').length);
    expect(counts.problem).toBe(todos.filter((t) => bucketOf(t) === 'problem').length);
    expect(counts.closed).toBe(todos.filter((t) => bucketOf(t) === 'closed').length);
  });

  it('classifies the tricky rows the way the chips label them', () => {
    expect(bucketOf(todos[3])).toBe('approve'); // done → chờ duyệt
    expect(bucketOf(todos[8])).toBe('problem'); // done with a failed report → lỗi
    expect(bucketOf(todos[9])).toBe('problem'); // running with a missing report → lỗi
    expect(bucketOf(todos[10])).toBe('approve'); // done wins over a stale report flag: it can be approved
    expect(bucketOf(todos[4])).toBe('closed'); // approved
    expect(bucketOf(todos[5])).toBe('closed'); // cancelled
  });

  it('counts needs-you rows and live slots from the same signal', () => {
    const counts = countTodos(todos);
    expect(counts.needsYou).toBe(todos.filter((t) => attentionReason(t) !== null).length);
    expect(counts.active).toBe(4); // dispatching + 3 running
    expect(counts.needsInput).toBe(todos.filter((t) => t.id === 12).length);
    expect(attentionReason(todos[11])).toBe('waiting');
    expect(attentionReason(todos[0])).toBeNull();
  });
});

describe('empty state alias', () => {
  it('prefers the project picked in the URL, then the first registered project, then intec-kit', () => {
    expect(emptyAlias('beta', [{ name: 'alpha' }])).toBe('beta');
    expect(emptyAlias('', [{ name: 'alpha' }])).toBe('alpha');
    expect(emptyAlias('  ', [{ name: 'alpha' }])).toBe('alpha');
    expect(emptyAlias('', [])).toBe('intec-kit');
  });
});

describe('sort', () => {
  const rows = [
    todo({ id: 2, state: 'done', run: run({ todoId: 2, lastActivity: { type: 'tool', label: 'x', at: '2026-12-03T09:00:00.000Z' } }) }),
    todo({ id: 3, state: 'failed' }),
    todo({ id: 1, state: 'running', run: run({ todoId: 1, lastActivity: { type: 'tool', label: 'x', at: '2026-12-03T11:00:00.000Z' } }) }),
  ];

  it('sorts by id in both directions', () => {
    expect(sortTodos(rows, 'id', 'asc').map((t) => t.id)).toEqual([1, 2, 3]);
    expect(sortTodos(rows, 'id', 'desc').map((t) => t.id)).toEqual([3, 2, 1]);
  });

  it('sorts by last update, using the id as the tie-breaker', () => {
    expect(sortTodos(rows, 'updated', 'desc').map((t) => t.id)).toEqual([1, 2, 3]);
    expect(sortTodos(rows, 'updated', 'asc').map((t) => t.id)).toEqual([3, 2, 1]);
  });

  it('sorts by urgency: problem, approve, running, closed', () => {
    expect(sortTodos(rows, 'status', 'asc').map((t) => t.id)).toEqual([3, 2, 1]);
    expect(sortTodos(rows, 'status', 'desc').map((t) => t.id)).toEqual([1, 2, 3]);
  });
});

describe('url state', () => {
  it('reads sort and direction and falls back on unknown values', () => {
    const state = readUrlState('?view=todos&filter=problem&sort=status&dir=asc&project=be&q=x&todo=7');
    expect(state).toEqual({
      view: 'todos', mode: 'table', todo: 7, filter: 'problem', project: 'be', q: 'x', sort: 'status', dir: 'asc',
    });
    expect(readUrlState('?sort=wut&dir=sideways')).toMatchObject({ sort: 'id', dir: 'desc' });
  });

  it('round-trips every field through buildUrlSearch and keeps defaults out of the URL', () => {
    const start = readUrlState('?view=todos&filter=approve&project=be&q=web%20ux&sort=updated&dir=asc');
    const search = buildUrlSearch(start, { filter: 'all', q: '', todo: 3 });
    expect(search).toBe('?view=todos&todo=3&project=be&sort=updated&dir=asc');
    const next = readUrlState(search);
    expect(next).toEqual({ view: 'todos', mode: 'table', todo: 3, filter: 'all', project: 'be', q: '', sort: 'updated', dir: 'asc' });
    expect(buildUrlSearch(readUrlState(''))).toBe('');
  });
});

describe('small table helpers', () => {
  it('drops the provider prefix but keeps the model', () => {
    expect(shortModel('litellm/deepseek-v4')).toBe('deepseek-v4');
    expect(shortModel('9router/ol/flash')).toBe('flash');
    expect(shortModel('gpt-5')).toBe('gpt-5');
    expect(shortModel(null)).toBe('');
  });

  it('measures a run from startedAt to lastActivity and shows nothing before activity', () => {
    expect(runDuration(run())).toBe('12 phút');
    expect(runDuration(run({ lastActivity: null }))).toBeNull();
    expect(runDuration(null)).toBeNull();
  });

  it('finds a Jira key in the name or branch and labels the review verdict', () => {
    expect(jiraKey({ name: 'sửa UX dashboard IK-3', branch: null })).toBe('IK-3');
    expect(jiraKey({ name: 'x', branch: 'feat/FMS-189' })).toBe('FMS-189');
    expect(jiraKey({ name: 'x', branch: null })).toBeNull();
    expect(reviewLabelOf(todo({ id: 1 }))).toBeNull();
    expect(reviewLabelOf(todo({ id: 1, review: { state: 'blocked', round: 4, attempt: 1, messages: [], error: 'stuck' } })))
      .toMatchObject({ label: 'Chặn', tone: 'danger', title: 'stuck' });
    expect(reviewLabelOf(todo({ id: 1, review: { state: 'queued', round: 0, attempt: 2, messages: [] } })))
      .toMatchObject({ label: 'Chờ review', tone: 'progress', title: 'Đã xếp review attempt 2' });
    expect(reviewLabelOf(todo({ id: 1, review: { state: 'agreed', round: 2, attempt: 1, messages: [] } })))
      .toMatchObject({ label: 'Đã chốt', tone: 'accent' });
  });
});
