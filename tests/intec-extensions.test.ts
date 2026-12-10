import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import intecStatus from '../extensions/intec-status/index.js';
import intecGuard, { MAX_REMINDERS, loadRunForCwd } from '../extensions/intec-guard/index.js';
import { loadTodos, saveTodos, type TodoQueue, type TodoItem } from '../src/todos.js';
import { readRun, runPath as runFile, reviewRunPath, writeReviewerRun } from '../src/dashboard/runs.js';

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

  it('recovers via turn_start and tool_call when the runs file appears after before_agent_start', async () => {
    const switched: unknown[] = [];
    let activeModel = { provider: 'qwen', id: 'drifted-model' };
    const guard = fakePi({
      setModel: async (model) => {
        switched.push(model);
        activeModel = model as { provider: string; id: string };
        return true;
      },
    });
    intecGuard(guard.pi);

    const liveCtx = {
      ...ctx(),
      get model() {
        return activeModel;
      },
      modelRegistry: {
        getAvailable: () => [{ provider: 'litellm', id: 'wanted-model' }],
      },
    };

    // At session_start and before_agent_start the runs file does not exist yet.
    await guard.emit('session_start', { reason: 'startup' }, liveCtx);
    await guard.emit('before_agent_start', {}, liveCtx);
    expect(switched).toEqual([]);

    // intec-status creates the runs file afterwards.
    seedTodo({ model: 'litellm/wanted-model', effort: 'high' });
    const status = fakePi();
    intecStatus(status.pi);
    await status.emit('before_agent_start', {}, liveCtx);

    // turn_start catches the new record and switches back before the turn runs.
    await guard.emit('turn_start', {}, liveCtx);
    expect(switched).toEqual([{ provider: 'litellm', id: 'wanted-model' }]);
    expect(activeModel).toEqual({ provider: 'litellm', id: 'wanted-model' });

    // Even if another extension drifts the model again before tool_call, tool_call restores it once.
    activeModel = { provider: 'qwen', id: 'drifted-again' };
    const allowed = await guard.emit('tool_call', {
      toolName: 'write',
      input: { path: path.join(worktree, 'src', 'ok.ts'), content: 'x' },
    }, liveCtx);
    expect(allowed).toBeUndefined();
    expect(switched).toHaveLength(2);
    expect(activeModel).toEqual({ provider: 'litellm', id: 'wanted-model' });
  });

  it('restores configuredModel on model_select drift and keeps new guard violations across status flushes', async () => {
    seedTodo({ model: 'litellm/wanted-model', effort: 'high' });
    let activeModel = { provider: 'litellm', id: 'wanted-model' };
    const liveCtx = {
      ...ctx(),
      get model() {
        return activeModel;
      },
      modelRegistry: {
        getAvailable: () => [{ provider: 'litellm', id: 'wanted-model' }],
      },
    };

    const status = fakePi();
    intecStatus(status.pi);
    await status.emit('session_start', { reason: 'startup' }, liveCtx);

    const switched: unknown[] = [];
    const guard = fakePi({
      setModel: async (model) => {
        switched.push(model);
        activeModel = model as { provider: string; id: string };
        // Re-emitting model_select during setModel must not recurse.
        await guard.emit('model_select', { model }, liveCtx);
        return true;
      },
    });
    intecGuard(guard.pi);

    activeModel = { provider: 'qwen', id: 'hijacked' };
    await guard.emit('model_select', { model: activeModel }, liveCtx);
    expect(switched).toEqual([{ provider: 'litellm', id: 'wanted-model' }]);
    expect(activeModel).toEqual({ provider: 'litellm', id: 'wanted-model' });

    // Violation 1 -> status flush -> Violation 2 -> status flush must keep both violations.
    await guard.emit('tool_call', { toolName: 'write', input: { path: path.join(outside, 'a.txt') } }, liveCtx);
    await status.emit('agent_end', {}, liveCtx);
    await guard.emit('tool_call', { toolName: 'write', input: { path: path.join(outside, 'b.txt') } }, liveCtx);
    await status.emit('agent_end', {}, liveCtx);
    expect(readRun(home, 4)?.violations).toHaveLength(2);
  });
});
describe('worker and reviewer roles', () => {
  const reviewerCtx = (overrides: Record<string, unknown> = {}) => ({
    ...ctx(),
    model: { provider: 'litellm', id: 'reviewer-b' },
    thinkingLevel: 'high',
    sessionManager: {
      getSessionId: () => 'pi-rev-1',
      getBranch: () => [{ role: 'user', content: '[intec role=reviewer todo=4 attempt=2]' }],
    },
    ...overrides,
  });

  function claimReviewer(model = 'litellm/reviewer-b'): void {
    writeReviewerRun(home, {
      todoId: 4,
      attempt: 2,
      configuredModel: model,
      configuredEffort: 'low',
      worktreePath: worktree,
      worktrees: [],
      nonce: 'deadbeefdeadbeef',
    });
  }

  /** Writes the worker record the way intec-status does at session start. */
  async function workerRecord(model = 'litellm/worker-a'): Promise<void> {
    seedTodo({ model, effort: 'high' });
    const status = fakePi();
    intecStatus(status.pi);
    await status.emit('session_start', { reason: 'startup' }, ctx());
  }

  /** A review starts only after the worker ends, so the queue must say `done` by then. */
  function finishWorker(): void {
    const queue = loadTodos(home);
    queue.items[0].state = 'done';
    saveTodos(home, queue);
  }

  it('keeps the reviewer on its own model and blocks its writes in its own file', async () => {
    await workerRecord();
    claimReviewer();
    const switched: unknown[] = [];
    const guard = fakePi({ setModel: async (model) => { switched.push(model); return true; } });
    intecGuard(guard.pi);

    expect(await guard.emit('before_agent_start', {}, reviewerCtx())).toBeUndefined();
    // Already on model B, so no switch and never a switch back to the worker's model A.
    expect(switched).toEqual([]);

    const blocked = (await guard.emit('tool_call', {
      toolName: 'write',
      input: { path: path.join(worktree, 'src', 'ok.ts'), content: 'x' },
    }, reviewerCtx())) as { block?: boolean; reason?: string };
    expect(blocked.block).toBe(true);
    expect(blocked.reason).toMatch(/read-only/);

    const reviewerFile = reviewRunPath(home, 4, 2);
    const reviewerRun = JSON.parse(fs.readFileSync(reviewerFile, 'utf-8')) as {
      role: string; attempt: number; sessionId: string; violations: unknown[];
    };
    expect(reviewerRun.role).toBe('reviewer');
    expect(reviewerRun.attempt).toBe(2);
    expect(reviewerRun.sessionId).toBe('pi-rev-1');
    expect(reviewerRun.violations).toHaveLength(1);
    // The worker's record is untouched: same phase, same model, no violation.
    const worker = readRun(home, 4);
    expect(worker?.phase).not.toBe('failed');
    expect(worker?.violations).toEqual([]);
  });

  it('switches a drifted reviewer to B, never to the worker model A', async () => {
    await workerRecord();
    claimReviewer();
    const switched: unknown[] = [];
    const guard = fakePi({ setModel: async (model) => { switched.push(model); return true; } });
    intecGuard(guard.pi);
    const drifted = reviewerCtx({
      model: { provider: 'litellm', id: 'pi-default' },
      modelRegistry: { getAvailable: () => [{ provider: 'litellm', id: 'reviewer-b' }] },
    });
    await guard.emit('before_agent_start', {}, drifted);
    expect(switched).toEqual([{ provider: 'litellm', id: 'reviewer-b' }]);
    const worker = readRun(home, 4);
    expect(worker?.phase).not.toBe('failed');
  });

  it('allows read-only bash and refuses every mutating command', async () => {
    await workerRecord({ model: 'litellm/reviewer-b' });
    claimReviewer();
    const guard = fakePi();
    intecGuard(guard.pi);
    await guard.emit('before_agent_start', {}, reviewerCtx());

    const allowed = await guard.emit('tool_call', { toolName: 'bash', input: { command: 'git diff origin/dev...HEAD' } }, reviewerCtx());
    expect(allowed).toBeUndefined();
    const test = await guard.emit('tool_call', { toolName: 'bash', input: { command: 'npm test' } }, reviewerCtx());
    expect(test).toBeUndefined();

    for (const command of ['git commit -am "x"', 'git push', `echo leak > ${path.join(worktree, 'f')}`, 'rm -rf src', 'npm install left-pad']) {
      const blocked = (await guard.emit('tool_call', { toolName: 'bash', input: { command } }, reviewerCtx())) as { block?: boolean; reason?: string };
      expect(blocked?.block, command).toBe(true);
    }
  });

  it('never demands intec_report from a reviewer', async () => {
    await workerRecord();
    claimReviewer();
    const guard = fakePi();
    intecGuard(guard.pi);
    expect(await guard.emit('agent_before_settle', { entries: [] }, reviewerCtx())).toBeUndefined();
    const reviewerFile = JSON.parse(fs.readFileSync(reviewRunPath(home, 4, 2), 'utf-8')) as { reportMissing: boolean };
    expect(reviewerFile.reportMissing).toBe(false);
  });

  it('resolves two records in one workspace by session, not by readdir order', async () => {
    await workerRecord();
    finishWorker();
    claimReviewer();
    // Bind the reviewer record to its own session, as its status extension does.
    const status = fakePi();
    intecStatus(status.pi);
    await status.emit('session_start', { reason: 'startup' }, reviewerCtx());

    const byWorker = loadRunForCwd(home, worktree, { sessionId: 'pi-session-1', role: null, todoId: null, attempt: null });
    expect(byWorker?.run.role).toBe('worker');
    const byReviewer = loadRunForCwd(home, worktree, { sessionId: 'pi-rev-1', role: null, todoId: null, attempt: null });
    expect(byReviewer?.run.role).toBe('reviewer');
    expect(byReviewer?.run.attempt).toBe(2);
    // Without a session id the marker decides; without either, only the single worker is used.
    expect(loadRunForCwd(home, worktree, { role: 'reviewer', todoId: 4, attempt: 2 })?.run.role).toBe('reviewer');
    expect(loadRunForCwd(home, worktree)?.run.role).toBe('worker');
  });

  it('guards a record that appears after session_start instead of trusting the negative cache', async () => {
    const guard = fakePi();
    intecGuard(guard.pi);
    // No runs file yet: the session sees nothing and caches the miss.
    expect(await guard.emit('session_start', { reason: 'startup' }, ctx())).toBeUndefined();
    await workerRecord({ model: 'litellm/real-model' });
    // The record appeared immediately; the next tool call must still be guarded.
    const blocked = (await guard.emit('tool_call', {
      toolName: 'write',
      input: { path: path.join(outside, 'leak.txt'), content: 'x' },
    }, ctx())) as { block?: boolean };
    expect(blocked?.block).toBe(true);
  });

  it('never reads another INTEC_HOME state directory', async () => {
    const otherHome = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-other-'));
    const otherWorktree = path.join(otherHome, 'wt', 'job');
    fs.mkdirSync(otherWorktree, { recursive: true });
    try {
      await workerRecord();
      const guard = fakePi();
      intecGuard(guard.pi);
      process.env.INTEC_HOME = otherHome;
      // Nothing is published for the other home, so the guard is a no-op there.
      expect(await guard.emit('tool_call', {
        toolName: 'write',
        input: { path: path.join(otherWorktree, 'src', 'x.ts'), content: 'x' },
      }, { ...ctx(), cwd: path.join(otherWorktree, 'src') })).toBeUndefined();

      fs.mkdirSync(path.dirname(runFile(otherHome, 9)), { recursive: true });
      fs.writeFileSync(runFile(otherHome, 9), JSON.stringify({
        version: 1, runner: 'pi', todoId: 9, role: 'worker', attempt: null, phase: 'working',
        model: 'litellm/o', effort: null, configuredModel: 'litellm/o', configuredEffort: null,
        sessionId: 'pi-other', workspace: { worktreePath: otherWorktree, worktrees: [] },
        startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        lastActivity: null, tokens: null, checklist: [], report: null, reportMissing: false, violations: [],
      }));
      const blocked = (await guard.emit('tool_call', {
        toolName: 'write',
        input: { path: path.join(otherWorktree, 'src', 'x.ts'), content: 'x' },
      }, {
        ...ctx(),
        cwd: path.join(otherWorktree, 'src'),
        sessionManager: { getSessionId: () => 'pi-other' },
      })) as { block?: boolean };
      // The reviewer claim of the other home is guarded as a reviewer: writes are refused.
      expect(blocked?.block).toBe(true);
      // The home it started in is untouched by this session.
      expect(readRun(home, 4)?.violations).toEqual([]);
    } finally {
      fs.rmSync(otherHome, { recursive: true, force: true });
    }
  });

  it('takes the reviewer role when its marker arrives after session_start', async () => {
    await workerRecord();
    finishWorker();
    claimReviewer();
    const switched: unknown[] = [];
    const guard = fakePi({ setModel: async (model) => { switched.push(model); return true; } });
    intecGuard(guard.pi);

    // At session_start the branch has no marker yet; the guard must not fall back to the worker.
    const beforeMarker = {
      ...reviewerCtx(),
      sessionManager: { getSessionId: () => 'pi-rev-1', getBranch: () => [] },
    };
    expect(await guard.emit('session_start', {}, beforeMarker)).toBeUndefined();
    expect(switched).toEqual([]);

    // The prompt (and its marker) is in the branch from the first turn on.
    expect(await guard.emit('before_agent_start', {}, reviewerCtx())).toBeUndefined();
    expect(switched).toEqual([]);
    const blocked = (await guard.emit('tool_call', {
      toolName: 'edit',
      input: { path: path.join(worktree, 'src', 'ok.ts'), oldText: 'a', newText: 'b' },
    }, reviewerCtx())) as { block?: boolean; reason?: string };
    expect(blocked?.block).toBe(true);
    expect(blocked?.reason).toMatch(/read-only/);
    // The reviewer record is now bound to its own session, and the worker record is untouched.
    const reviewer = JSON.parse(fs.readFileSync(reviewRunPath(home, 4, 2), 'utf-8')) as { sessionId: string };
    expect(reviewer.sessionId).toBe('pi-rev-1');
    expect(readRun(home, 4)?.sessionId).toBe('pi-session-1');
  });

  it('stays inert for a session it cannot match, even beside a reviewer claim', async () => {
    await workerRecord();
    finishWorker();
    claimReviewer();
    const switched: unknown[] = [];
    const guard = fakePi({ setModel: async (model) => { switched.push(model); return true; } });
    intecGuard(guard.pi);
    const stranger = {
      ...ctx(),
      model: { provider: 'litellm', id: 'unknown-model' },
      modelRegistry: { getAvailable: () => [{ provider: 'litellm', id: 'worker-a' }] },
      sessionManager: { getSessionId: () => 'pi-stranger', getBranch: () => [] },
    };
    // Unknown role: no model switch (neither to the worker's A nor the reviewer's B).
    await guard.emit('before_agent_start', {}, stranger);
    expect(switched).toEqual([]);
    expect(await guard.emit('tool_call', {
      toolName: 'write',
      input: { path: path.join(outside, 'leak.txt'), content: 'x' },
    }, stranger)).toBeUndefined();
    // And no end-of-run report is demanded from a session the guard does not own.
    expect(await guard.emit('agent_before_settle', { entries: [] }, stranger)).toBeUndefined();
    expect(loadRunForCwd(home, worktree, { sessionId: 'pi-stranger', role: null, todoId: null, attempt: null })).toBeNull();
  });

  it('publishes a reviewer session into the reviewer file, never the worker file', async () => {
    await workerRecord();
    finishWorker();
    const before = fs.readFileSync(runFile(home, 4), 'utf-8');
    claimReviewer();
    const status = fakePi();
    intecStatus(status.pi);
    await status.emit('session_start', { reason: 'startup' }, reviewerCtx());
    await status.emit('tool_execution_start', { toolName: 'read' }, reviewerCtx());

    const reviewer = JSON.parse(fs.readFileSync(reviewRunPath(home, 4, 2), 'utf-8')) as {
      role: string; attempt: number; configuredModel: string; workspace: { worktreePath: string };
    };
    expect(reviewer.role).toBe('reviewer');
    expect(reviewer.attempt).toBe(2);
    expect(reviewer.configuredModel).toBe('litellm/reviewer-b');
    expect(reviewer.workspace.worktreePath).toBe(worktree);
    // The worker record was not rewritten by the reviewer's ticks.
    expect(fs.readFileSync(runFile(home, 4), 'utf-8')).toBe(before);
  });
});
