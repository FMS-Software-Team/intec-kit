import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { registryPath, type OrcaRun } from '../src/projects.js';
import { piSessionDirName, piSessionFirstUserText, piSessionHasText } from '../src/pi-session.js';
import { acquireFileLock } from '../src/flock.js';
import {
  buildStartPrompt, loadTodos, replyTodo, saveTodos, sessionMarkerOf, sendTodo, todoLockPath, runQueue,
  type AgentRow, type TodoDefaults, type TodoItem, type TodoQueue,
} from '../src/todos.js';
import type { ProcDeps } from '../src/proc-tree.js';

/**
 * The lifecycle half of the queue: record which session a worker runs in, stop it once the work
 * and the review are over, and bring that same session back when more work arrives.
 */

let home: string;
let repoDir: string;
let worktree: string;
let logs: string[];

const WT = (): string => worktree;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-lifecycle-'));
  repoDir = path.join(home, 'work', 'be');
  worktree = path.join(home, 'wt', 'job-1');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  fs.mkdirSync(path.dirname(registryPath(home)), { recursive: true });
  logs = [];
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

function registry(options: {
  stopAfterDone?: boolean;
  idleGraceSec?: number;
  reviewEnabled?: boolean;
  memoryBudgetGb?: number;
  reviewAgent?: string;
} = {}): void {
  const runner: Record<string, unknown> = { agent: 'pi', model: 'litellm/default', effort: 'high' };
  if (options.stopAfterDone !== undefined) runner.stopAfterDone = options.stopAfterDone;
  if (options.idleGraceSec !== undefined) runner.idleGraceSec = options.idleGraceSec;
  const capacity = options.memoryBudgetGb === undefined ? {} : { capacity: { agent_memory_budget_gb: options.memoryBudgetGb } };
  const review = options.reviewEnabled ? { review: { agent: 'pi', model: 'litellm/review', effort: 'medium' } } : {};
  fs.writeFileSync(registryPath(home), YAML.stringify({
    version: 1,
    ...capacity,
    sessions: [{ name: 'be', cwd: repoDir, role: 'dev', runner, ...review }],
  }));
}

function item(id: number, overrides: Partial<TodoItem> = {}): TodoItem {
  return {
    id,
    projects: ['be'],
    agent: 'pi',
    model: null,
    effort: null,
    name: `job-${id}`,
    brief: `Objective: job ${id}`,
    after: [],
    state: 'done',
    createdAt: '2026-11-30T00:00:00.000Z',
    worktreePath: WT(),
    orcaSessionId: 's-1',
    operationId: 'op-1',
    branch: 'feat/job-1',
    error: null,
    ...overrides,
  };
}

function seed(items: TodoItem[], defaults: TodoDefaults = { agent: 'pi', model: 'litellm/default', effort: 'high' }, maxParallel = 2): void {
  const queue: TodoQueue = { version: 1, maxParallel, defaults, items };
  saveTodos(home, queue);
}

/** Writes one pi session file whose first user entry carries `first`; newest mtime last. */
function sessionFile(name: string, first: string, mtimeOffset = 0): string {
  const dir = path.join(home, '.pi', 'agent', 'sessions', piSessionDirName(WT()));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  const lines = [
    JSON.stringify({ type: 'session', id: name }),
    JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: first }] } }),
    JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }),
  ];
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  const at = new Date(Date.parse('2026-12-01T00:00:00.000Z') + mtimeOffset);
  fs.utimesSync(file, at, at);
  return file;
}

interface FakeProcState {
  handlePids: Map<string, number[]>;
  pids: Set<number>;
  rssPages: Map<number, number>;
  kills: { pid: number; signal: string }[];
  dieOnTerm: boolean;
}

function fakeProc(): { state: FakeProcState; deps: ProcDeps } {
  const state: FakeProcState = {
    handlePids: new Map(),
    pids: new Set(),
    rssPages: new Map(),
    kills: [],
    dieOnTerm: true,
  };
  const deps: ProcDeps = {
    listPids: () => [...state.pids].sort((a, b) => a - b),
    readFile: (file) => {
      const match = /^\/proc\/(\d+)\/environ$/.exec(file);
      if (!match) throw new Error('ENOENT');
      const pid = Number(match[1]);
      if (!state.pids.has(pid)) throw new Error('ENOENT');
      const entry = [...state.handlePids.entries()].find(([, pids]) => pids.includes(pid));
      if (!entry) throw new Error('ENOENT');
      return ['HOME=/home/u', `ORCA_TERMINAL_HANDLE=${entry[0]}`, ''].join('\0');
    },
    kill: (pid, signal) => {
      state.kills.push({ pid, signal });
      if (signal === 'SIGKILL' || (signal === 'SIGTERM' && state.dieOnTerm)) state.pids.delete(pid);
    },
    rssPages: (pid) => (state.pids.has(pid) ? (state.rssPages.get(pid) ?? 1024) : null),
  };
  return { state, deps };
}

interface TerminalRow {
  handle: string;
  agentIdentity: string | null;
  connected?: boolean;
  writable?: boolean;
}

interface OrcaState {
  agents: AgentRow[];
  terminals: TerminalRow[];
  creates: string[][];
  worktreeCreates: string[][];
  closes: string[][];
  sends: string[][];
  launches: string[][];
  nextHandle: string;
  /** False keeps the agent's children alive after the close, the case the stop must escalate. */
  dieOnClose?: boolean;
  onClose?: (handle: string) => void;
  onCreate?: (args: string[]) => void;
}

function fakeOrca(proc: { state: FakeProcState }, overrides: Partial<OrcaState> = {}): { state: OrcaState; run: OrcaRun } {
  const state: OrcaState = {
    agents: [],
    terminals: [],
    creates: [],
    worktreeCreates: [],
    closes: [],
    sends: [],
    launches: [],
    nextHandle: 'term_new',
    ...overrides,
  };
  const run: OrcaRun = (_cmd, args) => {
    if (args[0] === 'repo' && args[1] === 'list') {
      return JSON.stringify({ ok: true, result: { repos: [{ id: 'repo-be', path: repoDir }] } });
    }
    if (args[0] === 'agent' && args[1] === 'list') {
      return JSON.stringify({ ok: true, result: { agents: state.agents } });
    }
    if (args[0] === 'terminal' && args[1] === 'list') {
      return JSON.stringify({ ok: true, result: { terminals: state.terminals } });
    }
    if (args[0] === 'terminal' && args[1] === 'close') {
      state.closes.push(args);
      const handle = args[args.indexOf('--terminal') + 1];
      state.terminals = state.terminals.filter((row) => row.handle !== handle);
      const pids = proc.state.handlePids.get(handle) ?? [];
      // A real close kills the agent; with dieOnClose false one child outlives it.
      const doomed = state.dieOnClose === false ? pids.slice(0, 1) : pids;
      for (const pid of doomed) proc.state.pids.delete(pid);
      if (state.dieOnClose === false) proc.state.handlePids.set(handle, pids.slice(1));
      else proc.state.handlePids.delete(handle);
      state.onClose?.(handle);
      return JSON.stringify({ ok: true, result: {} });
    }
    if (args[0] === 'terminal' && args[1] === 'create') {
      state.creates.push(args);
      state.onCreate?.(args);
      const handle = state.nextHandle;
      if (!state.terminals.some((row) => row.handle === handle)) {
        state.terminals.push({ handle, agentIdentity: null });
      }
      return JSON.stringify({ ok: true, result: { terminal: { handle } } });
    }
    if (args[0] === 'terminal' && args[1] === 'send') {
      state.sends.push(args);
      return JSON.stringify({ ok: true, result: {} });
    }
    if (args[0] === 'agent' && args[1] === 'launch') {
      state.launches.push(args);
      return JSON.stringify({
        ok: true,
        result: {
          launch: {
            outcome: { kind: 'terminal', handle: 'term-launched', sessionId: 's-9' },
            prompt: { outcome: 'handed-to-terminal' },
            operationId: 'op-9',
          },
        },
      });
    }
    if (args[0] === 'worktree' && args[1] === 'create') {
      state.worktreeCreates.push(args);
      const name = args[args.indexOf('--name') + 1];
      const created = path.join(home, 'wt', name);
      fs.mkdirSync(created, { recursive: true });
      return JSON.stringify({
        ok: true,
        result: {
          worktree: { id: `repo-be::${created}`, path: created, branch: `refs/heads/${name}` },
          launch: {
            outcome: { kind: 'terminal', handle: `term-${name}`, sessionId: 's-new' },
            prompt: { delivery: 'submit', outcome: 'handed-to-terminal' },
            operationId: `op-${name}`,
          },
        },
      });
    }
    throw new Error(`unexpected Orca call: ${args.join(' ')}`);
  };
  return { state, run };
}

function pass(orca: { run: OrcaRun }, proc: { state: FakeProcState }, options: {
  now?: () => number;
  gitStatus?: () => string;
  sleep?: (ms: number) => void;
  agents?: AgentRow[];
} = {}) {
  return runQueue(home, {
    cmd: 'orca-ide',
    run: (cmd, args) => {
      if (args[0] === 'agent' && args[1] === 'list' && options.agents) {
        return JSON.stringify({ ok: true, result: { agents: options.agents } });
      }
      return orca.run(cmd, args);
    },
    log: (line) => logs.push(line),
    gitStatus: options.gitStatus ?? (() => ''),
    proc: (proc as unknown as { deps: ProcDeps }).deps,
    now: options.now ?? (() => Date.parse('2026-12-02T00:00:00.000Z')),
    resumeSleep: options.sleep ?? (() => {}),
  });
}

const journal = (): string => logs.join('\n');

describe('worker session recording', () => {
  it('records the session whose first prompt carries the todo nonce, never the newest file', () => {
    registry({ stopAfterDone: true });
    const worker = sessionFile('worker.jsonl', `${sessionMarkerOf(item(1))}\n\nBrief`, 1_000);
    sessionFile('reviewer.jsonl', '[intec role=reviewer todo=1 attempt=1]\n\nReview', 3_000);
    sessionFile('fixer.jsonl', 'fix the tests', 5_000);
    seed([item(1, { state: 'running', orcaSessionId: 's-1' })]);
    const proc = fakeProc();
    const orca = fakeOrca(proc, { agents: [{ worktreeId: `repo-be::${WT()}`, state: 'working' }] });

    pass(orca, proc);

    const stored = loadTodos(home).items[0];
    expect(stored.session?.sessionFile).toBe(worker);
    expect(stored.session?.agent).toBe('pi');
    expect(stored.session?.worktree).toBe(WT());
    expect(fs.readFileSync(path.join(home, '.config', 'intec', 'todos.yaml'), 'utf-8')).toContain('sessionFile');
    // A reviewer session is the newest file, so recording it would have been the easy mistake.
    expect(piSessionHasText(worker, sessionMarkerOf(item(1)))).toBe(true);
    expect(piSessionFirstUserText(worker)).toContain(sessionMarkerOf(item(1)));
  });

  it('leaves the session unset and records nothing when the feature is off', () => {
    registry({});
    sessionFile('worker.jsonl', `${sessionMarkerOf(item(1))}\n\nBrief`);
    seed([item(1, { state: 'running' })]);
    const proc = fakeProc();
    pass(fakeOrca(proc, { agents: [{ worktreeId: `repo-be::${WT()}`, state: 'working' }] }), proc);
    const stored = loadTodos(home).items[0];
    expect(stored.session).toBeUndefined();
    expect(fs.readFileSync(path.join(home, '.config', 'intec', 'todos.yaml'), 'utf-8')).not.toContain('session');
  });

  it('adds the marker to the launch prompt only when the project stops finished workers', () => {
    const plain = buildStartPrompt('Brief', []);
    expect(plain).not.toContain('[intec todo');

    registry({});
    seed([item(1, { state: 'ready', worktreePath: null })]);
    const off = fakeOrca(fakeProc());
    pass(off, fakeProc());
    const offArgs = off.state.worktreeCreates[0];
    const offPrompt = offArgs[offArgs.indexOf('--prompt') + 1];
    expect(offPrompt).toBe(buildStartPrompt('Objective: job 1', []));

    registry({ stopAfterDone: true });
    seed([item(1, { state: 'ready', worktreePath: null })]);
    const on = fakeOrca(fakeProc());
    pass(on, fakeProc());
    const onArgs = on.state.worktreeCreates[0];
    const onPrompt = onArgs[onArgs.indexOf('--prompt') + 1];
    expect(onPrompt).toContain('[intec todo 1 nonce');
  });
});

describe('stopping a finished worker', () => {
  function setupWorker(proc: { state: FakeProcState }, options: { state?: string; pids?: number[] } = {}) {
    const handle = 'term_pi';
    proc.state.handlePids.set(handle, options.pids ?? [101]);
    for (const pid of options.pids ?? [101]) {
      proc.state.pids.add(pid);
      proc.state.rssPages.set(pid, 1024);
    }
    const orca = fakeOrca(proc, {
      terminals: [{ handle, agentIdentity: 'pi', connected: true, writable: true }],
      agents: [{ worktreeId: `repo-be::${WT()}`, state: options.state ?? 'done' }],
    });
    return { handle, orca };
  }

  it('closes the worker terminal after the grace and reports the freed tree', () => {
    registry({ stopAfterDone: true, idleGraceSec: 0 });
    seed([item(1)]);
    const proc = fakeProc();
    const { handle, orca } = setupWorker(proc);

    pass(orca, proc);

    expect(orca.state.closes).toHaveLength(1);
    expect(orca.state.closes[0]).toContain(handle);
    const stored = loadTodos(home).items[0];
    expect(stored.stoppedAt).toBeTruthy();
    expect(stored.stopEligibleAt).toBeUndefined();
    expect(journal()).toContain('dừng agent');
    expect(proc.state.kills).toEqual([]);
  });

  it('keeps the agent inside the idle grace and stops it once the grace passed', () => {
    registry({ stopAfterDone: true, idleGraceSec: 120 });
    seed([item(1)]);
    const proc = fakeProc();
    const { orca } = setupWorker(proc);
    const t0 = Date.parse('2026-12-02T00:00:00.000Z');

    pass(orca, proc, { now: () => t0 });
    expect(orca.state.closes).toEqual([]);
    expect(loadTodos(home).items[0].stopEligibleAt).toBe(new Date(t0).toISOString());
    expect(journal()).toContain('còn grace 0s/120s');

    pass(orca, proc, { now: () => t0 + 60_000 });
    expect(orca.state.closes).toEqual([]);

    pass(orca, proc, { now: () => t0 + 121_000 });
    expect(orca.state.closes).toHaveLength(1);
    expect(loadTodos(home).items[0].stoppedAt).toBeTruthy();
  });

  it('signals a child that outlives the close, first SIGTERM then SIGKILL', () => {
    registry({ stopAfterDone: true, idleGraceSec: 0 });
    seed([item(1)]);
    const proc = fakeProc();
    proc.state.dieOnTerm = false;
    const { orca } = setupWorker(proc, { pids: [201, 202] });
    orca.state.dieOnClose = false;

    pass(orca, proc);

    const signals = proc.state.kills.map((kill) => kill.signal);
    expect(signals).toContain('SIGTERM');
    expect(signals).toContain('SIGKILL');
    expect(journal()).toContain('cây tiến trình còn sống sau khi đóng');
  });

  it('keeps the agent while the agent is still working, and says why', () => {
    registry({ stopAfterDone: true, idleGraceSec: 0 });
    seed([item(1)]);
    const proc = fakeProc();
    const { orca } = setupWorker(proc, { state: 'working' });
    pass(orca, proc);
    expect(orca.state.closes).toEqual([]);
    expect(journal()).toContain('agent vẫn đang làm việc');
  });

  it('keeps the agent while the review is queued or running, and says why', () => {
    registry({ stopAfterDone: true, idleGraceSec: 0, reviewEnabled: true });
    const startedAt = '2026-12-02T00:00:00.000Z';
    for (const state of ['queued', 'running'] as const) {
      logs = [];
      seed(
        [item(1, {
          review: {
            state,
            round: 1,
            attempt: 1,
            messages: [],
            reviewerTerminals: ['term_review'],
            startedAt,
            lastSeenAt: startedAt,
          },
        })],
        { agent: 'pi', model: 'litellm/default', effort: 'high', review: { enabled: true } },
      );
      const proc = fakeProc();
      const { orca } = setupWorker(proc);
      // The reviewer is alive in the same worktree, which is what keeps a claim un-concluded.
      orca.state.terminals.push({ handle: 'term_review', agentIdentity: 'pi', connected: true, writable: true });
      pass(orca, proc);
      expect(orca.state.closes).toEqual([]);
      expect(journal()).toContain(`review đang ${state}`);
    }
  });

  it('keeps the agent while the agent waits for a person', () => {
    registry({ stopAfterDone: true, idleGraceSec: 0 });
    seed([item(1, { needsInput: true, question: 'Postgres hay SQLite?' })]);
    const proc = fakeProc();
    const { orca } = setupWorker(proc);
    pass(orca, proc);
    expect(orca.state.closes).toEqual([]);
    expect(journal()).toContain('agent đang chờ người trả lời');
  });

  it('keeps the agent while the worktree has uncommitted files, then stops it on the next pass', () => {
    registry({ stopAfterDone: true, idleGraceSec: 0 });
    seed([item(1)]);
    const proc = fakeProc();
    const { orca } = setupWorker(proc);

    pass(orca, proc, { gitStatus: () => ' M src/todos.ts\n' });
    expect(orca.state.closes).toEqual([]);
    expect(journal()).toContain('worktree còn 1 file chưa commit');
    expect(loadTodos(home).items[0].stopEligibleAt).toBeUndefined();

    pass(orca, proc);
    expect(orca.state.closes).toHaveLength(1);
  });

  it('does not close an agent that is already gone, and never closes it twice', () => {
    registry({ stopAfterDone: true, idleGraceSec: 0 });
    seed([item(1)]);
    const proc = fakeProc();
    const orca = fakeOrca(proc, { terminals: [], agents: [] });

    pass(orca, proc);
    pass(orca, proc);

    expect(orca.state.closes).toEqual([]);
    expect(journal()).toContain('agent đã không còn chạy');
    const stored = loadTodos(home).items[0];
    expect(stored.stoppedAt).toBeTruthy();
  });

  it('keeps everything as before when stopAfterDone is absent (snapshot behaviour)', () => {
    registry({});
    seed([item(1, { review: { state: 'agreed', round: 1, attempt: 1, messages: [] } })]);
    const proc = fakeProc();
    const { handle, orca } = setupWorker(proc);
    void handle;
    const before = fs.readFileSync(path.join(home, '.config', 'intec', 'todos.yaml'), 'utf-8');

    pass(orca, proc);

    expect(orca.state.closes).toEqual([]);
    expect(fs.readFileSync(path.join(home, '.config', 'intec', 'todos.yaml'), 'utf-8')).toBe(before);
    expect(journal()).not.toContain('dừng agent');
  });
});

describe('resuming the recorded session on send', () => {
  function stoppedWorker(proc: { state: FakeProcState }, options: { sessionFile?: string | null } = {}) {
    const worker = options.sessionFile === undefined
      ? sessionFile('worker.jsonl', `${sessionMarkerOf(item(1))}\n\nBrief`)
      : options.sessionFile;
    const stored: Partial<TodoItem> = {
      session: {
        agent: 'pi',
        sessionFile: worker ?? undefined,
        worktree: WT(),
        recordedAt: '2026-12-01T00:00:00.000Z',
      },
      stoppedAt: '2026-12-01T01:00:00.000Z',
    };
    if (!worker) delete (stored.session as { sessionFile?: string }).sessionFile;
    seed([item(1, { ...stored })]);
    const orca = fakeOrca(proc, {
      terminals: [{ handle: 'term_shell', agentIdentity: null, connected: true, writable: true }],
      onCreate: () => {
        orca.state.terminals = [{ handle: orca.state.nextHandle, agentIdentity: 'pi', connected: true, writable: true }];
      },
    });
    return { worker, orca };
  }

  const send = (orca: { run: OrcaRun }, proc: { state: FakeProcState }, options: Record<string, unknown> = {}) =>
    sendTodo(home, 1, 'sửa validate', {
      cmd: 'orca-ide',
      run: orca.run,
      log: (line) => logs.push(line),
      now: () => Date.parse('2026-12-02T00:00:00.000Z'),
      proc: proc as unknown as ProcDeps,
      resumeSleep: () => {},
      resumePollMs: 1,
      resumeTimeoutMs: 3,
      ...options,
    });

  it('starts the recorded session in a new terminal and sends the request into it', () => {
    registry({ stopAfterDone: true });
    const proc = fakeProc();
    const { worker, orca } = stoppedWorker(proc);

    const result = send(orca, proc);

    expect(result.via).toBe('resume');
    expect(result.terminal).toBe('term_new');
    expect(orca.state.creates).toHaveLength(1);
    const args = orca.state.creates[0];
    expect(args.slice(0, 4)).toEqual(['terminal', 'create', '--worktree', `path:${WT()}`]);
    const command = args[args.indexOf('--command') + 1];
    expect(command).toContain("pi --session '");
    expect(command).toContain(worker as string);
    expect(command).toContain('--model');
    expect(command).toContain('litellm/default');
    expect(command).toContain('--thinking');
    expect(orca.state.sends).toHaveLength(1);
    const sentText = orca.state.sends[0][orca.state.sends[0].indexOf('--text') + 1];
    expect(sentText).toContain('Yêu cầu tiếp theo:');
    const stored = loadTodos(home).items[0];
    expect(stored.state).toBe('running');
    expect(stored.session?.sessionFile).toBe(worker);
    expect(stored.stoppedAt).toBeUndefined();
    expect(stored.followUps?.[0]).toMatchObject({ text: 'sửa validate', via: 'resume' });
    expect(journal()).toContain('resume phiên');
  });

  it('continues in the same session file: the recorded path is what the agent appends to', () => {
    registry({ stopAfterDone: true });
    const proc = fakeProc();
    const { worker, orca } = stoppedWorker(proc);
    send(orca, proc);
    // The resumed agent writes its next turn into the same file; nothing in intec chooses a new one.
    fs.appendFileSync(worker as string, `${JSON.stringify({
      type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'Yêu cầu tiếp theo: sửa validate' }] },
    })}\n`);
    expect(piSessionHasText(worker as string, 'sửa validate')).toBe(true);
    expect(loadTodos(home).items[0].session?.sessionFile).toBe(worker);
  });

  it('falls back to a launch when the session file is gone, and the caller sees no error', () => {
    registry({ stopAfterDone: true });
    const proc = fakeProc();
    const { worker, orca } = stoppedWorker(proc);
    fs.rmSync(worker as string);

    const result = send(orca, proc);

    expect(result.via).toBe('launch');
    expect(orca.state.launches).toHaveLength(1);
    expect(orca.state.creates).toEqual([]);
    expect(journal()).toContain('resume-fallback');
    expect(journal()).toContain('file phiên đã mất');
    expect(loadTodos(home).items[0].state).toBe('running');
  });

  it('falls back to a launch when the resumed agent never becomes ready', () => {
    registry({ stopAfterDone: true });
    const proc = fakeProc();
    const { orca } = stoppedWorker(proc);
    orca.state.onCreate = undefined;

    const result = send(orca, proc);

    expect(result.via).toBe('launch');
    expect(journal()).toContain('agent chưa sẵn sàng');
    expect(orca.state.launches).toHaveLength(1);
    expect(orca.state.closes.map((args) => args[args.indexOf('--terminal') + 1])).toContain('term_new');
  });

  it('needs exactly one resume when two sends arrive, never two agents', () => {
    registry({ stopAfterDone: true });
    const proc = fakeProc();
    const { orca } = stoppedWorker(proc);

    const first = send(orca, proc);
    // The second send is serialized behind the first one, which already moved the todo to
    // running: it is refused instead of starting a second agent.
    expect(() => send(orca, proc)).toThrow(/is running/);

    expect(first.via).toBe('resume');
    expect(orca.state.creates).toHaveLength(1);
    expect(orca.state.launches).toEqual([]);
    expect(orca.state.sends).toHaveLength(1);
    expect(loadTodos(home).items[0].state).toBe('running');
  });

  it('refuses a second send while another process holds the per-todo lock', () => {
    registry({ stopAfterDone: true });
    const proc = fakeProc();
    const { orca } = stoppedWorker(proc);
    const release = acquireFileLock(todoLockPath(home, 1), { stealIfDead: false });
    try {
      expect(() => send(orca, proc)).toThrow(/another intec todo #1 command holds/);
    } finally {
      release();
    }
    expect(orca.state.creates).toEqual([]);
  });

  it('cancels the pending grace when a send reaches the still-live terminal', () => {
    registry({ stopAfterDone: true, idleGraceSec: 600 });
    const proc = fakeProc();
    seed([item(1, { stopEligibleAt: '2026-12-02T00:00:00.000Z' })]);
    const orca = fakeOrca(proc, {
      terminals: [{ handle: 'term_pi', agentIdentity: 'pi', connected: true, writable: true }],
    });

    const result = send(orca, proc);

    expect(result.via).toBe('terminal');
    const stored = loadTodos(home).items[0];
    expect(stored.stopEligibleAt).toBeUndefined();
    expect(stored.state).toBe('running');
  });

  it('resumes after an intec restart, using only what todos.yaml and the session file hold', () => {
    registry({ stopAfterDone: true });
    const proc = fakeProc();
    const { worker, orca } = stoppedWorker(proc);
    // The restart is this: nothing from the previous process survives except the queue on disk.
    const fromDisk = loadTodos(home).items[0];
    expect(fromDisk.session?.sessionFile).toBe(worker);
    const result = send(orca, proc);
    expect(result.via).toBe('resume');
  });
});

describe('memory admission', () => {
  it('does not spawn past the agent memory budget and says why', () => {
    registry({ stopAfterDone: true, memoryBudgetGb: 1 });
    seed([
      item(1, { state: 'running', worktreePath: path.join(home, 'wt', 'run-1') }),
      item(2, { state: 'ready', worktreePath: null }),
    ], { agent: 'pi', model: 'litellm/default', effort: 'high' }, 3);
    fs.mkdirSync(path.join(home, 'wt', 'run-1'), { recursive: true });
    const proc = fakeProc();
    const orca = fakeOrca(proc, { agents: [{ worktreeId: `repo-be::${path.join(home, 'wt', 'run-1')}`, state: 'working' }] });

    pass(orca, proc);

    const stored = loadTodos(home).items.find((entry) => entry.id === 2)!;
    expect(stored.state).toBe('verify-queued');
    expect(stored.error).toContain('RAM agent');
    expect(orca.state.terminals).toEqual([]);
  });

  it('does not count a stopped agent, so the next spawn is admitted', () => {
    registry({ stopAfterDone: true, memoryBudgetGb: 1 });
    seed([
      item(1, { state: 'done', stoppedAt: '2026-12-01T00:00:00.000Z', session: {
        agent: 'pi', sessionFile: '/tmp/worker.jsonl', worktree: WT(), recordedAt: '2026-12-01T00:00:00.000Z',
      } }),
      item(2, { state: 'ready', worktreePath: null }),
    ], { agent: 'pi', model: 'litellm/default', effort: 'high' }, 3);
    const proc = fakeProc();
    const orca = fakeOrca(proc, { agents: [], terminals: [] });

    pass(orca, proc);

    const stored = loadTodos(home).items.find((entry) => entry.id === 2)!;
    expect(stored.state).toBe('running');
    expect(stored.worktreePath).toBe(path.join(home, 'wt', 'job-2'));
  });

  it('lets a resume wait for RAM and then fails with a clear error instead of queueing', () => {
    registry({ stopAfterDone: true, memoryBudgetGb: 1 });
    seed([
      item(2, { state: 'running', worktreePath: path.join(home, 'wt', 'run-2') }),
      item(1, { session: {
        agent: 'pi', sessionFile: sessionFile('worker.jsonl', `${sessionMarkerOf(item(1))}\n\nBrief`),
        worktree: WT(), recordedAt: '2026-12-01T00:00:00.000Z',
      } }),
    ], { agent: 'pi', model: 'litellm/default', effort: 'high' }, 3);
    const proc = fakeProc();
    const orca = fakeOrca(proc, {
      terminals: [{ handle: 'term_shell', agentIdentity: null, connected: true, writable: true }],
    });

    expect(() => sendTodo(home, 1, 'x', {
      cmd: 'orca-ide',
      run: orca.run,
      log: (line) => logs.push(line),
      proc: proc as unknown as ProcDeps,
      resumeSleep: () => {},
      resumePollMs: 10,
      resumeMemoryWaitMs: 30,
    })).toThrow(/ngân sách .*đã chờ/);

    expect(loadTodos(home).items.find((entry) => entry.id === 1)!.pendingSend).toBeUndefined();
    expect(journal()).toContain('chờ RAM cho lần resume');
  });

  it('does not claim a review that would push the memory budget over the ceiling', () => {
    registry({ stopAfterDone: true, memoryBudgetGb: 1, reviewEnabled: true });
    seed([
      item(2, { state: 'running', worktreePath: path.join(home, 'wt', 'run-2') }),
      item(1, { review: undefined }),
    ], {
      agent: 'pi', model: 'litellm/default', effort: 'high', review: { enabled: true },
    }, 3);
    fs.mkdirSync(path.join(home, 'wt', 'run-2'), { recursive: true });
    const proc = fakeProc();
    const orca = fakeOrca(proc, { agents: [{ worktreeId: `repo-be::${path.join(home, 'wt', 'run-2')}`, state: 'working' }] });

    pass(orca, proc);

    expect(journal()).toContain('review chờ bộ nhớ');
    expect(loadTodos(home).items.find((entry) => entry.id === 1)!.review).toBeUndefined();
  });
});

describe('output format', () => {
  /** Today's item keys: the send/reply/show/list JSON must not grow any of them. */
  const LEGACY_ITEM_KEYS = [
    'after', 'agent', 'branch', 'brief', 'createdAt', 'effort', 'error', 'id', 'model', 'name',
    'operationId', 'orcaSessionId', 'projects', 'state', 'worktreePath', 'worktrees',
  ];
  /** Present only after a send, and part of the legacy shape just the same. */
  const LEGACY_OPTIONAL_KEYS = ['followUps'];
  const LEGACY_KEYS = [...LEGACY_ITEM_KEYS, ...LEGACY_OPTIONAL_KEYS];
  const LEGACY_SEND_KEYS = ['agentHandle', 'item', 'terminal', 'via'];

  function yamlText(): string {
    return fs.readFileSync(path.join(home, '.config', 'intec', 'todos.yaml'), 'utf-8');
  }

  it('round-trips a queue written before the feature without touching a byte', () => {
    registry({});
    seed([item(1, { state: 'done' })]);
    const first = yamlText();
    saveTodos(home, loadTodos(home));
    expect(yamlText()).toBe(first);
    expect(first).not.toContain('session');
    expect(first).not.toContain('stoppedAt');
    expect(first).not.toContain('stopEligibleAt');
  });

  it('adds no key to send, reply, show or list JSON when the project has not opted in', () => {
    registry({});
    seed([item(1, { state: 'running', needsInput: true, question: 'Có chạy migration không?' })]);
    const proc = fakeProc();
    const orca = fakeOrca(proc, {
      terminals: [{ handle: 'term_pi', agentIdentity: 'pi', connected: true, writable: true }],
    });

    const replied = replyTodo(home, 1, 'Có, chạy đi', {
      cmd: 'orca-ide',
      run: orca.run,
      log: (line) => logs.push(line),
      proc: proc.deps,
    });
    expect(Object.keys(replied).sort()).toEqual(['item', 'terminal']);
    const repliedJson = JSON.parse(JSON.stringify(replied.item)) as Record<string, unknown>;
    expect(repliedJson.session).toBeUndefined();
    expect(repliedJson.stoppedAt).toBeUndefined();

    // The agent finishes the turn, then the person sends the next request.
    const finished = loadTodos(home);
    finished.items[0] = { ...finished.items[0], state: 'done' };
    saveTodos(home, finished);

    const sent = sendTodo(home, 1, 'làm tiếp', {
      cmd: 'orca-ide',
      run: orca.run,
      log: (line) => logs.push(line),
      now: () => Date.parse('2026-12-02T00:00:00.000Z'),
      proc: proc.deps,
    });
    expect(Object.keys(sent).sort()).toEqual(LEGACY_SEND_KEYS);
    // Undefined fields never reach the JSON, so only the three new fields could add a key.
    const sentJson = JSON.parse(JSON.stringify(sent.item)) as Record<string, unknown>;
    expect(sentJson.session).toBeUndefined();
    expect(sentJson.stoppedAt).toBeUndefined();
    expect(sentJson.stopEligibleAt).toBeUndefined();
    // show and list read the same queue, so the serialized item is the whole surface.
    expect(Object.keys(loadTodos(home).items[0]).sort()).toEqual(LEGACY_KEYS.slice().sort());
  });

  it('only adds keys when the project opts in', () => {
    registry({ stopAfterDone: true });
    seed([item(1, {
      branch: null,
      model: null,
      effort: null,
      stoppedAt: '2026-12-01T01:00:00.000Z',
      session: {
        agent: 'pi',
        sessionFile: '/tmp/worker.jsonl',
        worktree: WT(),
        recordedAt: '2026-12-01T00:00:00.000Z',
      },
    })]);
    const keys = Object.keys(loadTodos(home).items[0]);
    for (const legacy of LEGACY_ITEM_KEYS) expect(keys).toContain(legacy);
    expect(keys.filter((key) => !LEGACY_KEYS.includes(key)).sort()).toEqual(['session', 'stoppedAt']);
  });
});
