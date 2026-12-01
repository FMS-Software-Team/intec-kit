import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startTodoRunner, type TodoChild } from '../src/dashboard/runner.js';
import { loadTodos, saveTodos, type TodoQueue } from '../src/todos.js';
import { saveRegistry } from '../src/projects.js';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');
const built = fs.existsSync(CLI);

class FakeChild extends EventEmitter {
  stdout = null;
  stderr = null;
  kill(): boolean {
    return true;
  }
}

let home: string;
let logs: string[];

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-runner-'));
  logs = [];
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('todo runner ticks', () => {
  it('spawns `todo run` at once and never overlaps two passes', () => {
    vi.useFakeTimers();
    const children: FakeChild[] = [];
    const spawns: string[][] = [];
    const runner = startTodoRunner({
      home,
      log: (line) => logs.push(line),
      settings: {
        intervalMs: 90_000,
        spawn: (_node, args) => {
          const child = new FakeChild();
          children.push(child);
          spawns.push(args);
          return child as unknown as TodoChild;
        },
      },
    });

    expect(spawns).toHaveLength(1);
    expect(spawns[0].slice(1)).toEqual(['todo', 'run', '--home', home]);
    expect(logs.join('\n')).toContain('[todo]');

    // The previous pass is still open, so the next interval skips instead of stacking.
    vi.advanceTimersByTime(90_000);
    expect(spawns).toHaveLength(1);
    expect(logs.join('\n')).toContain('bỏ qua lượt này');

    children[0].emit('exit', 0, null);
    vi.advanceTimersByTime(90_000);
    expect(spawns).toHaveLength(2);

    runner.stop();
    vi.advanceTimersByTime(180_000);
    expect(spawns).toHaveLength(2);
  });

  it('streams child output into the web log', () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    child.stdout = new EventEmitter() as unknown as NodeJS.ReadableStream;
    startTodoRunner({
      home,
      log: (line) => logs.push(line),
      settings: { intervalMs: 90_000, spawn: () => child as unknown as TodoChild },
    });
    (child.stdout as unknown as EventEmitter).emit('data', 'dispatched #1\nsecond');
    (child.stdout as unknown as EventEmitter).emit('data', ' line\n');
    expect(logs).toContain('[todo] dispatched #1');
    expect(logs).toContain('[todo] second line');
  });
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!built)('web service dispatches from its own process', () => {
  it('takes a ready todo to running within one interval, with no other command', async () => {
    const repoDir = path.join(home, 'work', 'be');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    saveRegistry(home, { version: 1, sessions: [{ name: 'be', cwd: repoDir, role: 'dev' }] });

    const queue: TodoQueue = {
      version: 1,
      maxParallel: 2,
      defaults: { agent: 'pi', model: 'fake/one', effort: null },
      items: [{
        id: 1,
        projects: ['be'],
        agent: 'pi',
        model: null,
        effort: null,
        name: 'job-1',
        brief: 'Objective: prove the runner dispatches',
        after: [],
        state: 'ready',
        createdAt: '2026-12-01T00:00:00.000Z',
        worktreePath: null,
        worktrees: [],
        orcaSessionId: null,
        operationId: null,
        branch: null,
        error: null,
      }],
    };
    saveTodos(home, queue);

    const binDir = path.join(home, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const orca = path.join(binDir, 'orca-ide');
    const worktree = path.join(home, 'wt');
    fs.writeFileSync(orca, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'repo' && args[1] === 'list') {
  console.log(JSON.stringify({ ok: true, result: { repos: [{ id: 'repo-be', path: ${JSON.stringify(repoDir)} }] } }));
  process.exit(0);
}
if (args[0] === 'agent' && args[1] === 'list') {
  console.log(JSON.stringify({ ok: true, result: { agents: [] } }));
  process.exit(0);
}
if (args[0] === 'worktree' && args[1] === 'create') {
  const name = args[args.indexOf('--name') + 1];
  const wt = ${JSON.stringify(worktree)} + '/' + name;
  console.log(JSON.stringify({ ok: true, result: {
    worktree: { id: 'repo-be::' + wt, path: wt, branch: 'refs/heads/' + name },
    launch: {
      outcome: { kind: 'terminal', handle: 'term-' + name },
      worktreeId: 'repo-be::' + wt,
      prompt: { outcome: 'handed-to-terminal' },
      operationId: 'op-' + name,
    },
  } }));
  process.exit(0);
}
process.exit(0);
`, { mode: 0o755 });

    const previous = process.env.ORCA_CLI_COMMAND;
    process.env.ORCA_CLI_COMMAND = orca;
    const children: ChildProcess[] = [];
    const runner = startTodoRunner({
      home,
      log: (line) => logs.push(line),
      settings: {
        cli: CLI,
        intervalMs: 90_000,
        spawn: (node, args, options) => {
          const child = spawn(node, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
          children.push(child);
          return child;
        },
      },
    });
    try {
      const deadline = Date.now() + 20_000;
      let state = 'ready';
      while (Date.now() < deadline) {
        state = loadTodos(home).items[0].state;
        // `dispatching` is transient: the Orca call is still running.
        if (state === 'running' || state === 'failed' || state === 'done') break;
        await sleep(100);
      }
      expect(state).toBe('running');
      expect(logs.join('\n')).toContain('[todo]');
    } finally {
      runner.stop();
      for (const child of children) child.kill('SIGKILL');
      if (previous === undefined) delete process.env.ORCA_CLI_COMMAND;
      else process.env.ORCA_CLI_COMMAND = previous;
    }
  }, 60_000);
});
