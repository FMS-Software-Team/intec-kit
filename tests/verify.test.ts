import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registryPath, type OrcaRun } from '../src/projects.js';
import {
  canDispatch, dispatchNow, loadTodos, reviewTodo, runQueue, saveTodos, sendTodo, verifyTodo,
  SEND_GRACE_MS,
  type Admission, type RunOptions, type TodoItem, type TodoQueue, type TodoVerifyResult,
} from '../src/todos.js';
import {
  DEFAULT_CAPACITY, applyReap, capacityOf, diskGate, parseCapacity, parseVerifyConfig, pickVerifySlot,
  planReap, qaContainers, runVerifyPlan, suspectedOrphanStacks, verifyEnv, isQaContainer,
  type CommandRunner, type DockerRun, type StackContainer,
} from '../src/verify.js';

let home: string;
let repoDir: string;
let logs: string[];

const GIB = 1024 ** 3;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-verify-'));
  repoDir = path.join(home, 'work', 'be');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(path.dirname(registryPath(home)), { recursive: true });
  logs = [];
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// fixtures

const COMPOSE_VERIFY = `    verify:
      kind: compose
      namespace: be
      ports: { web: 3000, api: 3100 }
      up: up-cmd
      health: health-cmd
      seed: seed-cmd
      test: test-cmd
      down: down-cmd
      cost: { cpu: 1, ram_mb: 512, disk_mb: 2048 }
      timeout: { up: 30s, seed: 30s, test: 1m }
`;

function writeRegistry(opts: { verify?: string; capacity?: string } = {}): void {
  const capacity = opts.capacity ?? 'capacity:\n  cpu_budget: 3\n  disk_floor_gb: 25\n';
  const verify = opts.verify ?? '';
  fs.writeFileSync(registryPath(home), `version: 1\n${capacity}sessions:\n  - name: be\n    cwd: ${JSON.stringify(repoDir)}\n    role: dev\n${verify}`);
}

function item(id: number, overrides: Partial<TodoItem> = {}): TodoItem {
  return {
    id,
    projects: ['be'],
    agent: 'pi',
    model: 'litellm/default',
    effort: null,
    name: `job-${id}`,
    brief: `Objective: job ${id}`,
    after: [],
    state: 'ready',
    createdAt: '2026-12-04T00:00:00.000Z',
    worktreePath: null,
    orcaSessionId: null,
    operationId: null,
    branch: null,
    error: null,
    ...overrides,
  };
}

function seed(items: TodoItem[], maxParallel = 2): void {
  saveTodos(home, { version: 1, maxParallel, defaults: { agent: 'pi', model: 'litellm/default', effort: null }, items });
}

const stateOf = (id: number): string => loadTodos(home).items.find((i) => i.id === id)!.state;
const itemOf = (id: number): TodoItem => loadTodos(home).items.find((i) => i.id === id)!;
const worktreeFor = (name: string): string => path.join(home, 'wt', name);

function makeWorktree(name: string): string {
  const dir = worktreeFor(name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function fakeOrca(agents: { worktreeId: string; state: string }[] = [], terminals: unknown[] = []): OrcaRun {
  return (_cmd, args) => {
    if (args[0] === 'repo' && args[1] === 'list') {
      return JSON.stringify({ ok: true, result: { repos: [{ id: 'repo-be', path: repoDir }] } });
    }
    if (args[0] === 'agent' && args[1] === 'list') {
      return JSON.stringify({ ok: true, result: { agents } });
    }
    if (args[0] === 'terminal' && args[1] === 'list') {
      return JSON.stringify({ ok: true, result: { terminals } });
    }
    if (args[0] === 'terminal' && args[1] === 'send') {
      return JSON.stringify({ ok: true, result: {} });
    }
    if (args[0] === 'worktree' && args[1] === 'create') {
      const name = args[args.indexOf('--name') + 1];
      const worktreePath = worktreeFor(name);
      fs.mkdirSync(worktreePath, { recursive: true });
      return JSON.stringify({
        ok: true,
        result: {
          worktree: { id: `repo-be::${worktreePath}`, path: worktreePath, branch: `refs/heads/${name}` },
          launch: {
            outcome: { kind: 'terminal', handle: `term-${name}` },
            worktreeId: `repo-be::${worktreePath}`,
            prompt: { delivery: 'submit', outcome: 'handed-to-terminal' },
            receipt: { mode: 'terminal', preferred: 'terminal', reason: 'user-setting', detail: 'started' },
            operationId: `op-${name}`,
          },
        },
      });
    }
    throw new Error(`unexpected Orca call: ${args.join(' ')}`);
  };
}

/** Stubs the docker CLI: one root dir answer, and one row set for `ps`. */
function fakeDocker(opts: { rootDir?: string | null; containers?: StackContainer[]; lines?: string[] } = {}): {
  run: DockerRun; calls: string[][];
} {
  const calls: string[][] = [];
  const rows = (opts.containers ?? []).map((c) => JSON.stringify({
    ID: c.id, Names: c.name, Image: c.image, State: c.state, Status: c.status,
    CreatedAt: c.createdAt, Labels: Object.entries(c.labels).map(([k, v]) => `${k}=${v}`).join(','),
  }));
  const run: DockerRun = (args) => {
    calls.push(args);
    if (args[0] === 'info') {
      const rootDir = opts.rootDir === undefined ? '/mnt/data/docker' : opts.rootDir;
      return rootDir === null
        ? { ok: false, out: '', error: 'Cannot connect to the Docker daemon' }
        : { ok: true, out: `${rootDir}\n` };
    }
    if (args[0] === 'ps') return { ok: true, out: `${[...rows, ...(opts.lines ?? [])].join('\n')}\n` };
    if (args[0] === 'rm') return { ok: true, out: 'removed\n' };
    return { ok: false, out: '', error: `unexpected docker call: ${args.join(' ')}` };
  };
  return { run, calls };
}

/** `/mnt/data` is wide, `/` is nearly full: the machine this contract was written on. */
const twoDisks = (target: string): { bavail: number; bsize: number } => (
  target.startsWith('/mnt/data')
    ? { bavail: (370 * GIB) / 4096, bsize: 4096 }
    : { bavail: (5 * GIB) / 4096, bsize: 4096 }
);

function fakeRunner(answers: Record<string, number>, calls: string[] = []): CommandRunner {
  return (command) => {
    calls.push(command);
    const code = answers[command] ?? 0;
    return { code, stdout: `ran ${command}`, stderr: '', timedOut: false };
  };
}

function opts(extra: Partial<RunOptions> = {}): RunOptions {
  const docker = fakeDocker();
  return {
    cmd: 'orca-ide', run: fakeOrca(), log: (line) => logs.push(line),
    docker: docker.run, statfs: twoDisks,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// capacity and verify parsing

describe('capacity block', () => {
  it('falls back to the documented defaults when the key is absent', () => {
    const capacity = parseCapacity(undefined, 'projects.yaml: capacity');
    expect(capacity).toEqual(DEFAULT_CAPACITY);
  });

  it('reads 90m, 2h and bare seconds as seconds', () => {
    expect(parseCapacity({ stack_idle_ttl: '90m' }, 'c').stack_idle_ttl_seconds).toBe(5400);
    expect(parseCapacity({ stack_idle_ttl: '2h' }, 'c').stack_idle_ttl_seconds).toBe(7200);
    expect(parseCapacity({ stack_idle_ttl: 45 }, 'c').stack_idle_ttl_seconds).toBe(45);
  });

  it('names the offending key instead of silently clamping', () => {
    expect(() => parseCapacity({ cpu_budget: 0 }, 'file: capacity')).toThrow(/file: capacity\.cpu_budget/);
    expect(() => parseCapacity({ port_band: [3999, 3100] }, 'file: capacity')).toThrow(/port_band/);
  });
});

describe('verify block', () => {
  it('requires kind and test, and names the key path', () => {
    expect(() => parseVerifyConfig({ test: 'npm test' }, 'sessions[0].verify', 'be')).toThrow(/sessions\[0\]\.verify\.kind/);
    expect(() => parseVerifyConfig({ kind: 'none' }, 'sessions[0].verify', 'be')).toThrow(/sessions\[0\]\.verify\.test/);
  });

  it('parses 25m as 1500s and keeps cost defaults', () => {
    const config = parseVerifyConfig({
      kind: 'none', test: 'npm test', timeout: { test: '25m' }, ports: { web: 4200 },
    }, 'v', 'be');
    expect(config.timeout).toEqual({ up: 180, seed: 180, test: 1500 });
    expect(config.cost).toEqual({ cpu: 1, ram_mb: 0, disk_mb: 0 });
    expect(config.namespace).toBe('be');
    expect(config.warm).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// env and slots

describe('verify env', () => {
  it('injects exactly the six variables, with one port per declared name', () => {
    const env = verifyEnv({ namespace: 'be', slot: 2, ports: { web: 3000 }, todoId: 7, worktree: '/wt/x', out: '/out' });
    expect(env).toEqual({
      QA_PROJECT: 'be-2',
      QA_SLOT: '2',
      QA_TODO: '7',
      QA_WORKTREE: '/wt/x',
      QA_OUT: '/out',
      QA_PORT_web: '3020',
    });
  });

  it('gives two slots disjoint ports inside the band', () => {
    const capacity = { ...DEFAULT_CAPACITY, port_band: [3100, 3999] as [number, number] };
    const ports = { web: 3000 };
    const first = pickVerifySlot({ ports, capacity, usedSlots: [] });
    const second = pickVerifySlot({ ports, capacity, usedSlots: [first as number] });
    expect(first).toBe(10);
    expect(second).toBe(11);
    const a = verifyEnv({ namespace: 'be', slot: first as number, ports, todoId: 1, worktree: '/w', out: '/o' });
    const b = verifyEnv({ namespace: 'be', slot: second as number, ports, todoId: 2, worktree: '/w', out: '/o' });
    expect(a.QA_PORT_web).not.toBe(b.QA_PORT_web);
  });
});

// ---------------------------------------------------------------------------
// the disk gate measures DockerRootDir, never `/`

describe('disk gate', () => {
  it('allows work when docker is wide even if / is nearly full', () => {
    const docker = fakeDocker({ rootDir: '/mnt/data/docker' });
    const gate = diskGate(25, { docker: docker.run, statfs: twoDisks });
    expect(gate.ok).toBe(true);
    expect(gate.target).toBe('/mnt/data/docker');
    expect(gate.freeGb).toBeGreaterThan(300);
    expect(gate.detail).toBe('disk gate: /mnt/data/docker free=370GB floor=25GB');
  });

  it('refuses when the docker filesystem itself is under the floor', () => {
    const gate = diskGate(25, {
      docker: fakeDocker({ rootDir: '/mnt/data/docker' }).run,
      statfs: () => ({ bavail: (4 * GIB) / 4096, bsize: 4096 }),
    });
    expect(gate.ok).toBe(false);
    expect(gate.detail).toContain('free=4GB floor=25GB');
  });

  it('skips loudly when docker info fails', () => {
    const gate = diskGate(25, { docker: fakeDocker({ rootDir: null }).run, statfs: twoDisks });
    expect(gate.skipped).toBe(true);
    expect(gate.ok).toBe(true);
    expect(gate.detail).toContain('disk gate skipped: docker info failed');
  });
});

// ---------------------------------------------------------------------------
// admission: one decision, three dispatch paths

function rejection(admission: Admission): string {
  if (admission.ok) throw new Error('expected the gate to refuse');
  return admission.reason;
}

describe('admission ceiling', () => {
  const capacity = { ...DEFAULT_CAPACITY, cpu_budget: 3 };

  it('rejects a second 2-core verify and accepts a 1-core one', () => {
    const queue: Pick<TodoQueue, 'maxParallel'> = { maxParallel: 4 };
    expect(canDispatch(queue, capacity, { active: 0, cpuUsed: 0, freeDiskGb: 370 }, { cpu: 2, ram_mb: 0, disk_mb: 0 }).ok)
      .toBe(true);
    const second = canDispatch(queue, capacity, { active: 0, cpuUsed: 2, freeDiskGb: 370 }, { cpu: 2, ram_mb: 0, disk_mb: 0 });
    expect(second).toEqual({ ok: false, reason: 'over-cpu', detail: expect.stringContaining('cpu_budget 3') });
    expect(canDispatch(queue, capacity, { active: 0, cpuUsed: 2, freeDiskGb: 370 }, { cpu: 1, ram_mb: 0, disk_mb: 0 }).ok)
      .toBe(true);
  });

  it('rejects a full slot list and a disk under the floor', () => {
    const queue: Pick<TodoQueue, 'maxParallel'> = { maxParallel: 2 };
    expect(rejection(canDispatch(queue, capacity, { active: 2, cpuUsed: 0, freeDiskGb: 370 }))).toBe('over-slot');
    expect(rejection(canDispatch(queue, capacity, { active: 0, cpuUsed: 0, freeDiskGb: 10 }))).toBe('over-disk');
  });

  it('dispatchNow keeps the item in ready when every slot is taken', () => {
    writeRegistry();
    seed([
      item(1, { state: 'running', worktreePath: makeWorktree('job-1') }),
      item(2, { state: 'running', worktreePath: makeWorktree('job-2') }),
      item(3),
    ], 2);
    expect(() => dispatchNow(home, 3, opts())).toThrow(/maxParallel/);
    expect(stateOf(3)).toBe('ready');
  });

  it('dispatchNow runs the item when a slot is free, and logs where it came from', () => {
    writeRegistry();
    seed([item(1)], 2);
    const dispatched = dispatchNow(home, 1, opts());
    expect(dispatched.state).toBe('running');
    expect(logs).toContain('dispatched #1 via --now');
  });

  it('sendTodo queues at the limit and never sets running', () => {
    writeRegistry();
    const worktree = makeWorktree('done-1');
    seed([
      item(1, { state: 'done', worktreePath: worktree }),
      item(2, { state: 'running', worktreePath: makeWorktree('job-2') }),
      item(3, { state: 'running', worktreePath: makeWorktree('job-3') }),
    ], 2);
    const queued = sendTodo(home, 1, 'more work', opts());
    expect(queued.via).toBe('queued');
    expect(queued.item.pendingSend?.text).toBe('more work');
    expect(queued.item.pendingSend?.reason).toContain('slot');
    expect(stateOf(1)).toBe('done');
  });

  it('parks the item in verify-queued when cpu is exhausted on every path', () => {
    // capacity cpu_budget 1, one verify already running at cost 1.
    writeRegistry({ verify: COMPOSE_VERIFY, capacity: 'capacity:\n  cpu_budget: 1\n  disk_floor_gb: 25\n' });
    const running = makeWorktree('job-1');
    const done = makeWorktree('job-9');
    seed([
      item(1, { state: 'running', worktreePath: running, verify: { state: 'running', startedAt: new Date().toISOString() } }),
      item(2),
      item(3, { state: 'done', worktreePath: done }),
    ], 4);

    const dispatch = dispatchNow(home, 2, opts());
    expect(dispatch.state).toBe('verify-queued');
    expect(dispatch.error).toContain('over-cpu');

    seed([
      item(1, { state: 'running', worktreePath: running, verify: { state: 'running', startedAt: new Date().toISOString() } }),
      item(2),
    ], 4);
    runQueue(home, opts());
    expect(stateOf(2)).toBe('verify-queued');

    seed([
      item(1, { state: 'running', worktreePath: running, verify: { state: 'running', startedAt: new Date().toISOString() } }),
      item(3, { state: 'done', worktreePath: done }),
    ], 4);
    // A follow-up waits for the cpu it needs instead of failing, and the todo stays as it was.
    const queued = sendTodo(home, 3, 'more', opts());
    expect(queued.via).toBe('queued');
    expect(queued.item.pendingSend?.reason).toContain('cpu_budget');
    expect(stateOf(3)).toBe('done');
  });
});

// ---------------------------------------------------------------------------
// the five commands: warm path, verdict, teardown

describe('verify plan', () => {
  const config = parseVerifyConfig({
    kind: 'compose',
    ports: { web: 3000 },
    up: 'up',
    health: 'health',
    seed: 'seed',
    test: 'test',
    down: 'down',
    timeout: { up: '30s', seed: '30s', test: '1m' },
  }, 'v', 'be');

  const run = (answers: Record<string, number>, warm = true): { result: ReturnType<typeof runVerifyPlan>; calls: string[] } => {
    const calls: string[] = [];
    const result = runVerifyPlan({ ...config, warm }, {
      cwd: home, env: { QA_SLOT: '0' }, runner: fakeRunner(answers, calls),
    });
    return { result, calls };
  };

  it('skips up when the stack already answers health', () => {
    const { result, calls } = run({ health: 0, seed: 0, test: 0 });
    expect(result.state).toBe('passed');
    expect(calls).not.toContain('up');
    expect(calls).toEqual(['health', 'seed', 'test']);
  });

  it('runs up then health, seed and test on a cold stack', () => {
    const calls: string[] = [];
    let healthCalls = 0;
    const result = runVerifyPlan(config, {
      cwd: home,
      env: {},
      runner: (command) => {
        calls.push(command);
        if (command === 'health') {
          healthCalls++;
          // Cold probe fails, the post-up check succeeds.
          return { code: healthCalls === 1 ? 1 : 0, stdout: '', stderr: '', timedOut: false };
        }
        return { code: 0, stdout: '', stderr: '', timedOut: false };
      },
    });
    expect(result.state).toBe('passed');
    expect(calls).toEqual(['health', 'up', 'health', 'seed', 'test']);
  });

  it('tears the stack down when warm is false, even after a passing test', () => {
    const { result, calls } = run({ up: 0, health: 0, seed: 0, test: 0, down: 0 }, false);
    expect(result.state).toBe('passed');
    expect(calls.at(-1)).toBe('down');
  });

  it('maps exit codes to passed, failed and blocked', () => {
    expect(run({ health: 0, seed: 0, test: 0 }).result.state).toBe('passed');
    const failed = run({ health: 0, seed: 0, test: 3 }).result;
    expect(failed.state).toBe('failed');
    expect(failed.reason).toContain('test exit 3');
    expect(run({ health: 23 }).result.state).toBe('blocked');
    expect(run({ health: 0, seed: 9 }).result.state).toBe('blocked');
  });
});

// ---------------------------------------------------------------------------
// definition of done: verify passed AND a committed worktree

describe('done gate', () => {
  function seedWorkDone(verifyState: 'passed' | 'failed'): string {
    writeRegistry({ verify: '    verify:\n      kind: none\n      test: test-cmd\n' });
    const worktree = makeWorktree('job-1');
    seed([item(1, { state: 'work-done', worktreePath: worktree, verify: { state: verifyState } })], 2);
    return worktree;
  }

  it('marks a todo done when verify passed and the worktree is clean', () => {
    seedWorkDone('passed');
    const outcome = verifyTodo(home, 1, opts({ verifyRunner: fakeRunner({ 'test-cmd': 0 }), gitStatus: () => '' }));
    expect(outcome.ran).toBe(true);
    expect(outcome.item.verify?.state).toBe('passed');
    expect(outcome.item.state).toBe('done');
  });

  it('allows untracked plans/ output but blocks on a modified file', () => {
    seedWorkDone('passed');
    const withPlans = verifyTodo(home, 1, opts({
      verifyRunner: fakeRunner({ 'test-cmd': 0 }),
      gitStatus: () => '?? plans/reports/handoff.md\n',
    }));
    expect(withPlans.item.state).toBe('done');

    seedWorkDone('passed');
    const dirty = verifyTodo(home, 1, opts({
      verifyRunner: fakeRunner({ 'test-cmd': 0 }),
      gitStatus: () => ' M src/x.ts\n',
    }));
    expect(dirty.item.state).toBe('blocked');
    expect(dirty.item.verify?.state).toBe('passed');
    expect(dirty.item.error).toBe('worktree còn 1 file chưa commit');
  });

  it('passes with an empty QA_OUT and only warns in the note', () => {
    seedWorkDone('passed');
    const outcome = verifyTodo(home, 1, opts({
      verifyRunner: fakeRunner({ 'test-cmd': 0 }),
      gitStatus: () => '',
      verifyOutDir: () => '',
    }));
    expect(outcome.item.verify?.state).toBe('passed');
    expect(outcome.item.state).toBe('done');
    expect(outcome.item.error).toContain('QA_OUT');
  });

  it('blocks a failing test and keeps the output in run.log', () => {
    const worktree = seedWorkDone('passed');
    const outcome = verifyTodo(home, 1, opts({
      verifyRunner: () => ({
        code: 2, stdout: 'AssertionError: expected 1 to be 2', stderr: '', timedOut: false,
      }),
      gitStatus: () => '',
    }));
    expect(outcome.item.verify?.state).toBe('failed');
    expect(outcome.item.state).toBe('blocked');
    expect(outcome.item.error).toContain('verify failed');
    const logFile = outcome.item.verify?.log as string;
    expect(logFile.startsWith(worktree)).toBe(false);
    expect(fs.readFileSync(logFile, 'utf-8')).toContain('AssertionError');
  });

  it('does nothing at all when the project declares no verify block', () => {
    writeRegistry();
    seed([item(1, { state: 'work-done', worktreePath: makeWorktree('job-1') })], 2);
    const outcome = verifyTodo(home, 1, opts());
    expect(outcome.ran).toBe(false);
    expect(itemOf(1).verify).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// reaper

describe('reaper', () => {
  const container = (over: Partial<StackContainer> = {}): StackContainer => ({
    id: 'c1', name: 'qa-be-0', image: 'be:qa', state: 'running', status: 'Up 2 hours',
    createdAt: '2026-12-04 01:00:00 +0700 +07', labels: { 'intec.qa': '1', 'intec.todo': '5' }, ...over,
  });
  const capacity = { ...DEFAULT_CAPACITY, max_warm_stacks: 2, stack_idle_ttl_seconds: 5400 };
  const now = Date.parse('2026-12-04T03:00:00+07:00');

  it('never lists a container without the intec.qa=1 label', () => {
    const plan = planReap({
      containers: [container({ labels: { 'com.docker.compose.project': 'qa-dt15' } })],
      capacity: { ...capacity, stack_idle_ttl_seconds: 1, max_warm_stacks: 1 },
      todoState: () => 'done',
      now,
      freeDiskGb: 1,
    });
    expect(plan).toEqual([]);
    expect(suspectedOrphanStacks([container({ labels: { 'com.docker.compose.project': 'qa-dt15' } })])).toHaveLength(1);
  });

  it('reaps a stack whose todo ended and one idle past the TTL', () => {
    const ended = planReap({
      containers: [container()], capacity: { ...capacity, stack_idle_ttl_seconds: 24 * 3600 },
      todoState: () => 'done', now, freeDiskGb: 370,
    });
    expect(ended).toHaveLength(1);
    expect(ended[0].reasons[0]).toContain('todo #5 đã done');

    // A stack with no todo at all is the one the age rule can speak about honestly.
    const idle = planReap({
      containers: [container({ labels: { 'intec.qa': '1' } })],
      capacity: { ...capacity, stack_idle_ttl_seconds: 60 }, todoState: () => null, now, freeDiskGb: 370,
    });
    expect(idle[0].reasons.join(' ')).toContain('rảnh');
  });

  it('never reaps a stack whose todo is still live, even when its age says idle', () => {
    const stacks = [
      container({ id: 'live', name: 'qa-live', labels: { 'intec.qa': '1', 'intec.todo': '5' }, createdAt: '2026-12-04 00:00:00 +0700 +07' }),
      container({ id: 'fresh', name: 'qa-fresh', labels: { 'intec.qa': '1', 'intec.todo': '6' }, createdAt: '2026-12-04 02:59:00 +0700 +07' }),
    ];
    const plan = planReap({
      containers: stacks, capacity: { ...capacity, max_warm_stacks: 1 },
      todoState: () => 'running', now, freeDiskGb: 370,
    });
    expect(plan).toEqual([]);
  });

  it('keeps the freshest max_warm_stacks and reaps the oldest', () => {
    const stacks = [
      container({ id: 'a', name: 'qa-a', labels: { 'intec.qa': '1' }, createdAt: '2026-12-04 01:00:00 +0700 +07' }),
      container({ id: 'b', name: 'qa-b', labels: { 'intec.qa': '1' }, createdAt: '2026-12-04 02:30:00 +0700 +07' }),
      container({ id: 'c', name: 'qa-c', labels: { 'intec.qa': '1' }, createdAt: '2026-12-04 02:55:00 +0700 +07' }),
    ];
    // A day-long TTL keeps the time rule out of the way, so only the warm ceiling decides.
    const plan = planReap({
      containers: stacks, capacity: { ...capacity, stack_idle_ttl_seconds: 24 * 3600 },
      todoState: () => null, now, freeDiskGb: 370,
    });
    expect(plan.map((p) => p.container.name)).toEqual(['qa-a']);
    expect(plan[0].reasons[0]).toContain('max_warm_stacks');
  });

  it('dry run removes nothing and --apply re-checks the label', () => {
    const docker = fakeDocker();
    const plan = planReap({ containers: [container()], capacity, todoState: () => 'done', now, freeDiskGb: 370 });
    expect(docker.calls).toHaveLength(0);
    const result = applyReap(plan, docker.run);
    expect(result.reaped).toEqual(['qa-be-0']);
    expect(docker.calls).toEqual([['rm', '-f', 'c1']]);
  });

  it('refuses to remove a candidate that lost its label', () => {
    const plan = planReap({ containers: [container()], capacity, todoState: () => 'done', now, freeDiskGb: 370 });
    const unlabeled = { ...plan[0], container: { ...plan[0].container, labels: {} } };
    const docker = fakeDocker();
    const result = applyReap([unlabeled], docker.run);
    expect(result.reaped).toEqual([]);
    expect(docker.calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// regressions the advisor flagged

describe('a project without verify is not gated by docker disk', () => {
  it('dispatches even when the docker filesystem is under the floor', () => {
    writeRegistry();
    seed([item(1)], 2);
    const tight: CommandRunner = () => ({ code: 0, stdout: '', stderr: '', timedOut: false });
    const report = runQueue(home, opts({
      docker: fakeDocker({ rootDir: '/mnt/data/docker' }).run,
      statfs: () => ({ bavail: (5 * GIB) / 4096, bsize: 4096 }),
      verifyRunner: tight,
    }));
    expect(report.dispatched).toEqual([1]);
    expect(stateOf(1)).toBe('running');
  });

  it('still refuses at maxParallel, which is the one ceiling that always applies', () => {
    writeRegistry();
    seed([item(1, { state: 'running', worktreePath: makeWorktree('a') }), item(2)], 1);
    expect(() => dispatchNow(home, 2, opts())).toThrow(/maxParallel/);
  });
});

describe('verify-queued for capacity is retried by the next pass', () => {
  it('dispatches once the rival verify releases its cpu', () => {
    writeRegistry({ verify: COMPOSE_VERIFY, capacity: 'capacity:\n  cpu_budget: 1\n  disk_floor_gb: 25\n' });
    seed([
      item(1, { state: 'running', worktreePath: makeWorktree('job-1'), verify: { state: 'running', startedAt: new Date().toISOString() } }),
      item(2),
    ], 4);
    runQueue(home, opts());
    expect(stateOf(2)).toBe('verify-queued');

    // The rival finishes its verify; the next pass must pick the parked item up again.
    const rival = itemOf(1);
    rival.verify = { state: 'passed' };
    saveTodos(home, { ...loadTodos(home), items: [rival, itemOf(2)] });

    runQueue(home, opts());
    expect(stateOf(2)).toBe('running');
  });

  it('clears a leftover running marker instead of holding cpu forever', () => {
    writeRegistry({ verify: COMPOSE_VERIFY, capacity: 'capacity:\n  cpu_budget: 1\n  disk_floor_gb: 25\n' });
    const stale = new Date(Date.now() - 3 * 3600_000).toISOString();
    seed([
      item(1, {
        state: 'work-done', worktreePath: makeWorktree('job-1'),
        verify: { state: 'running', startedAt: stale, slot: 10 },
      }),
      item(2),
    ], 4);
    const report = runQueue(home, opts({ verifyRunner: fakeRunner({}), gitStatus: () => '' }));
    expect(report.dispatched).toEqual([2]);
    // The leftover marker is dropped, so the verify runs instead of holding cpu forever.
    expect(itemOf(1).verify?.state).toBe('passed');
    expect(stateOf(1)).toBe('done');
  });
});

describe('a broken registry never reads as "this project declares none"', () => {
  it('blocks the finished worker with the parse error instead of marking it done', () => {
    writeRegistry({ verify: '    verify:\n      kind: compose\n' }); // no `test`
    seed([item(1, { state: 'running', worktreePath: makeWorktree('job-1') })], 2);
    const report = runQueue(home, opts({ verifyRunner: fakeRunner({}), gitStatus: () => '' }));
    expect(report.blocked).toContain(1);
    expect(stateOf(1)).toBe('blocked');
    expect(itemOf(1).error).toMatch(/registry không đọc được/);
  });
});

describe('more work invalidates the previous verify', () => {
  it('clears verify when a send starts a new attempt, so the follow-up must verify again', () => {
    writeRegistry({ verify: '    verify:\n      kind: none\n      test: test-cmd\n' });
    const worktree = makeWorktree('job-1');
    seed([item(1, {
      state: 'done', worktreePath: worktree, verify: { state: 'passed' }, verifySlot: 0, verifyOut: '/tmp/old',
    })], 2);
    const terminal = { handle: 'term-1', connected: true, writable: true, agentIdentity: 'pi' };
    const sent = sendTodo(home, 1, 'please also fix X', opts({ run: fakeOrca([], [terminal]) }));
    expect(sent.via).toBe('terminal');
    const after = itemOf(1);
    expect(after.state).toBe('running');
    expect(after.verify).toBeUndefined();
    expect(after.verifyOut).toBeUndefined();

    // The follow-up ends: without a fresh verify it waits in work-done, never jumps to done.
    const finishing = fakeOrca([{ worktreeId: `repo-be::${worktree}`, state: 'done' }]);
    // Past the send grace: a follow-up gets SEND_GRACE_MS to show up before a missing agent counts.
    // The new work fails its test, which proves the pass really verified the follow-up instead of
    // trusting the `passed` that belonged to the previous attempt.
    runQueue(home, opts({
      run: finishing, verifyRunner: fakeRunner({ 'test-cmd': 2 }), gitStatus: () => '',
      now: () => Date.now() + SEND_GRACE_MS + 1,
    }));
    expect(stateOf(1)).toBe('blocked');
    expect(itemOf(1).verify?.state).toBe('failed');
  });
});

// ---------------------------------------------------------------------------
// a whole queue pass

describe('a queue pass with verify configured', () => {
  it('moves a finished worker through work-done, runs the commands and lands on done', () => {
    writeRegistry({ verify: '    verify:\n      kind: none\n      test: test-cmd\n' });
    seed([item(1, { state: 'running', worktreePath: makeWorktree('job-1') })], 2);
    runQueue(home, opts({ verifyRunner: fakeRunner({ 'test-cmd': 0 }), gitStatus: () => '' }));
    const done = itemOf(1);
    expect(done.state).toBe('done');
    expect(done.verify?.state).toBe('passed');
    expect(done.verifySlot).toBe(0);
    expect(done.verifyOut).toContain('todo-1-');
    expect(logs.some((line) => line.startsWith('disk gate: '))).toBe(true);
  });

  it('refuses a review while verify has not passed', () => {
    writeRegistry({ verify: '    verify:\n      kind: none\n      test: test-cmd\n' });
    seed([item(1, { state: 'work-done', worktreePath: makeWorktree('job-1') })], 2);
    expect(() => reviewTodo(home, 1, opts())).toThrow(/verify/);
  });
});

// ---------------------------------------------------------------------------
// backward compatibility

describe('queues written before verify existed', () => {
  it('loads and runs without a verify block, exactly as before', () => {
    writeRegistry();
    const queue: TodoQueue = {
      version: 1, maxParallel: 2, items: [item(1)],
      defaults: { agent: 'pi', model: 'litellm/default', effort: null },
    };
    saveTodos(home, queue);
    const report = runQueue(home, opts());
    expect(report.dispatched).toEqual([1]);
    expect(stateOf(1)).toBe('running');
    expect(itemOf(1).verify).toBeUndefined();
    expect(capacityOf({})).toEqual(DEFAULT_CAPACITY);
  });

  it('rejects an unknown verify.state instead of loading a broken file', () => {
    seed([item(1, { verify: { state: 'weird' as TodoVerifyResult['state'] } })]);
    expect(() => loadTodos(home)).toThrow(/verify/);
  });
});

describe('label helper', () => {
  it('finds only containers carrying intec.qa=1', () => {
    const labeled: StackContainer = {
      id: 'a', name: 'a', image: 'i', state: 'running', status: '', createdAt: '',
      labels: { 'intec.qa': '1' },
    };
    const other: StackContainer = { ...labeled, id: 'b', name: 'b', labels: { 'intec.qa': '0' } };
    expect(qaContainers([labeled, other])).toEqual([labeled]);
    expect(isQaContainer(labeled)).toBe(true);
  });
});
