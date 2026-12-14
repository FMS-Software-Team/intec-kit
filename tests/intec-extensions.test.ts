import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import intecStatus from '../extensions/intec-status/index.js';
import { loadTodos, saveTodos, type TodoQueue, type TodoItem } from '../src/todos.js';
import { listRuns, readRun, runPath as runFile } from '../src/dashboard/runs.js';

/**
 * Drives the status extension through a fake pi host: the same events pi emits, the same
 * tool interface, but no agent. This is the regression net for the status file the dashboard reads.
 */

type Handler = (event: unknown, ctx: unknown) => unknown;

interface FakePi {
  pi: {
    on: (event: string, handler: Handler) => void;
    registerTool: (definition: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) => void;
    setModel?: (model: unknown) => Promise<boolean>;
    setThinkingLevel?: (level: string) => void;
  };
  emit: (event: string, payload?: unknown, ctx?: unknown) => Promise<unknown>;
  call: (name: string, params: unknown, ctx?: unknown) => Promise<unknown>;
  readonly tools: string[];
}

function fakePi(extra: {
  setModel?: (model: unknown) => Promise<boolean>;
  setThinkingLevel?: (level: string) => void;
} = {}): FakePi {
  const handlers = new Map<string, Handler>();
  const tools = new Map<string, { name: string; execute: (...args: unknown[]) => Promise<unknown> }>();
  return {
    pi: {
      on: (event, handler) => {
        handlers.set(event, handler);
      },
      registerTool: (definition) => {
        tools.set(definition.name, definition);
      },
      ...(extra.setModel ? { setModel: extra.setModel } : {}),
      ...(extra.setThinkingLevel ? { setThinkingLevel: extra.setThinkingLevel } : {}),
    },
    emit: async (event, payload = {}, ctx = {}) => await handlers.get(event)?.(payload, ctx),
    call: (name, params, ctx = {}) => {
      const tool = tools.get(name);
      if (!tool) throw new Error(`tool ${name} is not registered`);
      return tool.execute('call-1', params, null, null, ctx);
    },
    get tools() {
      return [...tools.keys()];
    },
  };
}

let home: string;
let worktree: string;
let outside: string;
let previousHome: string | undefined;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-ext-'));
  worktree = path.join(home, 'wt', 'job');
  outside = path.join(home, 'outside');
  fs.mkdirSync(path.join(worktree, 'src'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  previousHome = process.env.INTEC_HOME;
  process.env.INTEC_HOME = home;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.INTEC_HOME;
  else process.env.INTEC_HOME = previousHome;
  fs.rmSync(home, { recursive: true, force: true });
});

function seedTodo(overrides: Partial<TodoItem> = {}): TodoItem {
  const item: TodoItem = {
    id: 4,
    projects: ['fe'],
    agent: 'pi',
    model: 'litellm/m',
    effort: 'high',
    name: 'job',
    brief: 'Objective: chạy eval',
    after: [],
    state: 'running',
    createdAt: '2026-11-30T00:00:00.000Z',
    worktreePath: worktree,
    worktrees: [path.join(home, 'wt', 'extra')],
    orcaSessionId: 'session-4',
    operationId: null,
    branch: 'feat/x',
    error: null,
    ...overrides,
  };
  const queue: TodoQueue = { version: 1, maxParallel: 2, items: [item] };
  saveTodos(home, queue);
  fs.mkdirSync(path.join(home, '.config', 'intec'), { recursive: true });
  return item;
}

const ctx = () => ({
  cwd: path.join(worktree, 'src'),
  model: { provider: 'litellm', id: 'real-model' },
  thinkingLevel: 'high',
  getContextUsage: () => ({ tokens: 1234, contextWindow: 200000 }),
  sessionManager: {
    getSessionId: () => 'pi-session-1',
    getBranch: () => [{
      customType: 'pi-todo-state',
      data: { schemaVersion: 2, tasks: [{ key: 'a', subject: 'Viết code', status: 'completed' }] },
    }],
  },
});

describe('intec-status', () => {
  it('publishes a runs file for the todo that owns the cwd', async () => {
    seedTodo();
    const host = fakePi();
    intecStatus(host.pi);
    await host.emit('session_start', { reason: 'startup' }, ctx());
    await host.emit('tool_execution_start', { toolName: 'write' }, ctx());
    await host.emit('agent_end', {}, ctx());

    const run = readRun(home, 4);
    expect(run).not.toBeNull();
    expect(run?.runner).toBe('pi');
    expect(run?.phase).toBe('working');
    expect(run?.configuredModel).toBe('litellm/m');
    expect(run?.model).toBe('litellm/real-model');
    expect(run?.tokens).toEqual({ used: 1234, contextWindow: 200000 });
    expect(run?.checklist).toEqual([{ key: 'a', subject: 'Viết code', status: 'completed' }]);
    expect(run?.workspace.worktreePath).toBe(worktree);
    expect(run?.workspace.worktrees).toEqual([path.join(home, 'wt', 'extra')]);
  });

  it('does nothing outside a running todo worktree', async () => {
    seedTodo();
    const host = fakePi();
    intecStatus(host.pi);
    await host.emit('session_start', { reason: 'startup' }, { ...ctx(), cwd: outside });
    await host.emit('agent_end', {}, { ...ctx(), cwd: outside });
    expect(readRun(home, 4)).toBeNull();
    expect(fs.existsSync(path.join(home, '.local', 'state', 'intec', 'runs'))).toBe(false);
  });

  it('ignores a todo that is not running yet', async () => {
    seedTodo({ state: 'ready' });
    const host = fakePi();
    intecStatus(host.pi);
    await host.emit('session_start', { reason: 'startup' }, ctx());
    expect(readRun(home, 4)).toBeNull();
  });

  it('flips to waiting when the agent settles', async () => {
    seedTodo();
    const status = fakePi();
    intecStatus(status.pi);
    await status.emit('session_start', { reason: 'startup' }, ctx());
    await status.emit('agent_settled', {}, ctx());
    expect(readRun(home, 4)?.phase).toBe('waiting');
  });
});

describe('worker runs only', () => {
  const oldReviewerCtx = () => ({
    ...ctx(),
    model: { provider: 'litellm', id: 'reviewer-b' },
    sessionManager: {
      getSessionId: () => 'pi-rev-1',
      getBranch: () => [{ role: 'user', content: '[intec role=reviewer todo=4 attempt=2]' }],
    },
  });

  it('publishes the worker session into runs/<id>.json as the worker', async () => {
    seedTodo({ model: 'litellm/worker-a', effort: 'high' });
    const status = fakePi();
    intecStatus(status.pi);
    await status.emit('session_start', { reason: 'startup' }, ctx());
    await status.emit('tool_execution_start', { toolName: 'read' }, ctx());

    const record = JSON.parse(fs.readFileSync(runFile(home, 4), 'utf-8')) as { role: string; todoId: number };
    expect(record.role).toBe('worker');
    expect(record.todoId).toBe(4);
    expect(fs.readdirSync(path.dirname(runFile(home, 4))).filter((name) => name.endsWith('.json'))).toEqual(['4.json']);
  });

  it('writes nothing for a session that carries the old reviewer marker once the worker is done', async () => {
    seedTodo({ model: 'litellm/worker-a', effort: 'high' });
    const worker = fakePi();
    intecStatus(worker.pi);
    await worker.emit('session_start', { reason: 'startup' }, ctx());
    const queue = loadTodos(home);
    queue.items[0].state = 'done';
    saveTodos(home, queue);
    const before = fs.readFileSync(runFile(home, 4), 'utf-8');
    // A claim an older intec wrote before launching its reviewer; nothing reads it any more.
    const oldClaim = path.join(path.dirname(runFile(home, 4)), '4.review-2.json');
    fs.writeFileSync(oldClaim, JSON.stringify({ role: 'reviewer', todoId: 4, attempt: 2, workspace: { worktreePath: worktree } }));
    const claimBefore = fs.readFileSync(oldClaim, 'utf-8');

    const reviewer = fakePi();
    intecStatus(reviewer.pi);
    await reviewer.emit('session_start', { reason: 'startup' }, oldReviewerCtx());
    await reviewer.emit('tool_execution_start', { toolName: 'read' }, oldReviewerCtx());
    await reviewer.emit('agent_end', {}, oldReviewerCtx());

    expect(fs.readFileSync(runFile(home, 4), 'utf-8')).toBe(before);
    expect(fs.readFileSync(oldClaim, 'utf-8')).toBe(claimBefore);
    // The dashboard lists the worker and neither breaks on nor shows the old reviewer record.
    const listed = listRuns(home);
    expect(listed.broken).toEqual([]);
    expect(listed.runs.map((run) => run.todoId)).toEqual([4]);
  });
});
