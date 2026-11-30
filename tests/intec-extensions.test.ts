import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import intecStatus from '../extensions/intec-status/index.js';
import intecGuard, { MAX_REMINDERS } from '../extensions/intec-guard/index.js';
import { saveTodos, type TodoQueue, type TodoItem } from '../src/todos.js';
import { readRun } from '../src/dashboard/runs.js';

/**
 * Drives both extensions through a fake pi host: the same events pi emits, the same
 * tool interface, but no agent. This is the regression net for the guard's block
 * decision and for the status file the dashboard reads.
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

  it('flips to waiting when the agent settles and keeps the guard report', async () => {
    seedTodo();
    const status = fakePi();
    intecStatus(status.pi);
    await status.emit('session_start', { reason: 'startup' }, ctx());

    const guard = fakePi();
    intecGuard(guard.pi);
    await guard.call('intec_report', {
      status: 'done',
      summary: 'đã xong',
      doneMeans: [{ item: 'viết code', ok: true }],
    }, ctx());

    await status.emit('agent_settled', {}, ctx());
    const run = readRun(home, 4);
    expect(run?.phase).toBe('done');
    expect(run?.report).toMatchObject({ status: 'done', summary: 'đã xong' });
  });
});

describe('intec-guard', () => {
  it('registers intec_report and blocks a write outside the worktree', async () => {
    seedTodo({ model: 'litellm/real-model' });
    const status = fakePi();
    intecStatus(status.pi);
    await status.emit('session_start', { reason: 'startup' }, ctx());

    const guard = fakePi();
    intecGuard(guard.pi);
    expect(guard.tools).toContain('intec_report');

    const blocked = (await guard.emit('tool_call', {
      toolName: 'write',
      input: { path: path.join(outside, 'leak.txt'), content: 'x' },
    }, ctx())) as { block?: boolean; reason?: string };
    expect(blocked.block).toBe(true);
    expect(blocked.reason).toMatch(/intec-guard/);

    const allowed = await guard.emit('tool_call', {
      toolName: 'write',
      input: { path: path.join(worktree, 'src', 'ok.ts'), content: 'x' },
    }, ctx());
    expect(allowed).toBeUndefined();

    const run = readRun(home, 4);
    expect(run?.violations).toHaveLength(1);
    expect(run?.violations[0]).toMatchObject({ tool: 'write' });
  });

  it('blocks a bash redirect to an absolute path outside the worktree', async () => {
    seedTodo({ model: 'litellm/real-model' });
    const status = fakePi();
    intecStatus(status.pi);
    await status.emit('session_start', { reason: 'startup' }, ctx());

    const guard = fakePi();
    intecGuard(guard.pi);
    const blocked = (await guard.emit('tool_call', {
      toolName: 'bash',
      input: { command: `echo leak > ${path.join(outside, 'leak.txt')}` },
    }, ctx())) as { block?: boolean };
    expect(blocked.block).toBe(true);

    const fine = await guard.emit('tool_call', { toolName: 'bash', input: { command: 'pnpm test' } }, ctx());
    expect(fine).toBeUndefined();
  });

  it('stays inert when no runs file matches the cwd', async () => {
    seedTodo();
    const guard = fakePi();
    intecGuard(guard.pi);
    const verdict = await guard.emit('tool_call', {
      toolName: 'write',
      input: { path: '/etc/passwd', content: 'x' },
    }, { ...ctx(), cwd: outside });
    expect(verdict).toBeUndefined();
  });

  it('reminds twice at settle, then records a missing report', async () => {
    seedTodo({ model: 'litellm/real-model' });
    const status = fakePi();
    intecStatus(status.pi);
    await status.emit('session_start', { reason: 'startup' }, ctx());
    await status.emit('agent_settled', {}, ctx());

    const guard = fakePi();
    intecGuard(guard.pi);
    for (let attempt = 1; attempt <= MAX_REMINDERS; attempt++) {
      const reminder = (await guard.emit('agent_before_settle', { entries: [] }, ctx())) as {
        entries?: unknown[];
        continue?: boolean;
      };
      expect(reminder?.continue).toBe(true);
      expect(reminder?.entries).toHaveLength(1);
    }
    expect(await guard.emit('agent_before_settle', { entries: [] }, ctx())).toBeUndefined();
    expect(readRun(home, 4)?.reportMissing).toBe(true);
  });

  it('stops reminding once the report exists', async () => {
    seedTodo({ model: 'litellm/real-model' });
    const status = fakePi();
    intecStatus(status.pi);
    await status.emit('session_start', { reason: 'startup' }, ctx());

    const guard = fakePi();
    intecGuard(guard.pi);
    await guard.call('intec_report', { status: 'done', summary: 'ok', doneMeans: [] }, ctx());
    expect(await guard.emit('agent_before_settle', { entries: [] }, ctx())).toBeUndefined();
    expect(readRun(home, 4)?.reportMissing).toBe(false);
  });

  it('reports that nothing was published outside a todo', async () => {
    seedTodo();
    const guard = fakePi();
    intecGuard(guard.pi);
    const result = await guard.call('intec_report', { status: 'done', summary: 'x', doneMeans: [] }, { ...ctx(), cwd: outside }) as {
      content: { text: string }[];
    };
    expect(result.content[0].text).toMatch(/not published/);
  });

  it('switches pi to configuredModel via setModel when active model drifted', async () => {
    seedTodo({ model: 'litellm/wanted-model', effort: 'high' });
    const status = fakePi();
    intecStatus(status.pi);
    await status.emit('session_start', { reason: 'startup' }, ctx());

    const switched: unknown[] = [];
    const levels: string[] = [];
    const guard = fakePi({
      setModel: async (model) => {
        switched.push(model);
        return true;
      },
      setThinkingLevel: (level) => levels.push(level),
    });
    intecGuard(guard.pi);

    const driftedCtx = {
      ...ctx(),
      model: { provider: 'litellm', id: 'wrong-default' },
      modelRegistry: {
        getAvailable: () => [{ provider: 'litellm', id: 'wanted-model' }],
      },
    };
    await guard.emit('before_agent_start', {}, driftedCtx);
    expect(switched).toEqual([{ provider: 'litellm', id: 'wanted-model' }]);
    expect(levels).toEqual(['high']);

    const alignedCtx = { ...driftedCtx, model: { provider: 'litellm', id: 'wanted-model' } };
    const allowed = await guard.emit('tool_call', {
      toolName: 'write',
      input: { path: path.join(worktree, 'src', 'ok.ts'), content: 'x' },
    }, alignedCtx);
    expect(allowed).toBeUndefined();
  });

  it('blocks tool calls when configured model is missing or mismatched', async () => {
    seedTodo({ model: null });
    const status = fakePi();
    intecStatus(status.pi);
    await status.emit('session_start', { reason: 'startup' }, ctx());

    const guard = fakePi();
    intecGuard(guard.pi);
    await guard.emit('before_agent_start', {}, ctx());

    const blocked = (await guard.emit('tool_call', {
      toolName: 'write',
      input: { path: path.join(worktree, 'src', 'ok.ts'), content: 'x' },
    }, ctx())) as { block?: boolean; reason?: string };
    expect(blocked.block).toBe(true);
    expect(blocked.reason).toMatch(/model-guard/);
    expect(readRun(home, 4)?.phase).toBe('failed');
  });
});