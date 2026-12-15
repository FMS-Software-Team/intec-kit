import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { registryPath } from '../src/projects.js';
import {
  appendCapacitySample, capacityStatsPath, defaultAgentMemoryMb, estimateAgentMemoryMb,
  readCapacitySamples, readHostMemory, MEMORY_SAMPLE_WINDOW, CAPACITY_STATS_MAX_PER_KEY,
  type AgentMemoryKey, type CapacitySample,
} from '../src/memory.js';
import { CapacityMonitor } from '../src/capacity.js';
import { pidsForTerminal, rssMbOfPids, stopProcessTree, alivePids, type ProcDeps } from '../src/proc-tree.js';
import { saveTodos, type TodoItem, type TodoQueue } from '../src/todos.js';

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-capacity-'));
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

const workerKey: AgentMemoryKey = { kind: 'worker', agent: 'pi', model: 'litellm/m', project: 'be' };

function sample(peakRssMb: number, source: 'sampled' | 'cgroup-peak' = 'sampled', key = workerKey): CapacitySample {
  return { key, peakRssMb, source, endedAt: '2026-12-01T00:00:00.000Z' };
}

describe('agent memory estimate', () => {
  it('falls back to the runner default until 20 samples exist', () => {
    expect(defaultAgentMemoryMb('pi')).toBe(700);
    expect(defaultAgentMemoryMb('codex')).toBe(400);
    expect(defaultAgentMemoryMb('claude')).toBe(400);
    expect(defaultAgentMemoryMb('omp')).toBe(700);

    const few = Array.from({ length: MEMORY_SAMPLE_WINDOW - 1 }, () => sample(500));
    expect(estimateAgentMemoryMb(few, workerKey)).toMatchObject({ mb: 700, source: 'default', samples: 19 });
    expect(estimateAgentMemoryMb([], workerKey)).toMatchObject({ mb: 700, source: 'default' });
  });

  it('uses the p90 of the last 20 samples from one source only', () => {
    const samples = Array.from({ length: MEMORY_SAMPLE_WINDOW }, (_, i) => sample(100 + i * 50));
    // The newest source is `sampled`, so the older and much larger cgroup-peak sample is ignored.
    const estimate = estimateAgentMemoryMb([sample(9000, 'cgroup-peak'), ...samples], workerKey);
    // Nearest-rank p90 of 100..1050 over 20 samples is the 18th value, 950.
    expect(estimate.mb).toBe(950);
    expect(estimate.source).toBe('p90');
    expect(estimate.samples).toBe(20);
  });

  it('uses the real value of a run that overshoots the estimate by more than 30%', () => {
    const samples = [...Array.from({ length: MEMORY_SAMPLE_WINDOW }, () => sample(500)), sample(900)];
    const estimate = estimateAgentMemoryMb(samples, workerKey);
    expect(estimate).toMatchObject({ mb: 900, source: 'miss' });
    // Exactly 30% over is not a miss.
    const edge = [...Array.from({ length: MEMORY_SAMPLE_WINDOW }, () => sample(500)), sample(650)];
    expect(estimateAgentMemoryMb(edge, workerKey).source).toBe('p90');
  });
});

describe('capacity stats file', () => {
  it('appends with 0600 and keeps only the newest 500 samples per key', () => {
    for (let i = 0; i < CAPACITY_STATS_MAX_PER_KEY + 5; i += 1) appendCapacitySample(home, sample(100 + i));
    const stored = readCapacitySamples(home);
    expect(stored).toHaveLength(CAPACITY_STATS_MAX_PER_KEY);
    expect(stored[0].peakRssMb).toBe(105);
    expect(stored.at(-1)?.peakRssMb).toBe(604);
    const stat = fs.statSync(capacityStatsPath(home));
    expect(stat.mode & 0o777).toBe(0o600);

    // A reviewer line an older intec wrote is skipped; the worker history is untouched.
    appendCapacitySample(home, sample(700, 'sampled', { ...workerKey, kind: 'reviewer' } as unknown as typeof workerKey));
    const after = readCapacitySamples(home);
    expect(after.filter((entry) => (entry.key.kind as string) === 'reviewer')).toHaveLength(0);
    expect(after).toHaveLength(CAPACITY_STATS_MAX_PER_KEY);
  });

  it('skips a torn or unknown line instead of failing the whole history', () => {
    appendCapacitySample(home, sample(500));
    fs.appendFileSync(capacityStatsPath(home), '{"key":{"kind":"worker"');
    fs.appendFileSync(capacityStatsPath(home), '\n{"nope":1}\n');
    expect(readCapacitySamples(home)).toHaveLength(1);
  });
});

describe('host memory', () => {
  it('reads MemAvailable, MemTotal and the PSI some avg10', () => {
    const read = (file: string): string => {
      if (file === '/proc/meminfo') {
        return 'MemTotal:        16384000 kB\nMemFree:           100000 kB\nMemAvailable:    8192000 kB\n';
      }
      if (file === '/proc/pressure/memory') return 'some avg10=1.25 avg60=0.40 avg300=0.10 total=9\nfull avg10=0.00\n';
      throw new Error('ENOENT');
    };
    expect(readHostMemory(read)).toEqual({ totalMb: 16_000, availableMb: 8_000, psiSome10: 1.25 });
  });

  it('reports unknown values where the kernel has no such files', () => {
    expect(readHostMemory(() => {
      throw new Error('ENOENT');
    })).toEqual({ totalMb: null, availableMb: null, psiSome10: null });
  });
});

function procDeps(state: {
  pids: number[];
  environ: Record<number, string>;
  residentPages: Record<number, number>;
  kills: { pid: number; signal: string }[];
  dieOnTerm?: boolean;
  deadAfterTerm?: number[];
}): ProcDeps {
  return {
    listPids: () => state.pids,
    readFile: (file) => {
      const match = /^\/proc\/(\d+)\/environ$/.exec(file);
      if (!match) throw new Error('ENOENT');
      const text = state.environ[Number(match[1])];
      if (text === undefined) throw new Error('ENOENT');
      return text;
    },
    kill: (pid, signal) => {
      state.kills.push({ pid, signal });
      if (signal === 'SIGKILL' || (signal === 'SIGTERM' && state.dieOnTerm !== false)) {
        state.pids = state.pids.filter((entry) => entry !== pid);
      }
    },
    rssPages: (pid) => state.residentPages[pid] ?? null,
  };
}

describe('process trees', () => {
  it('names exactly the processes of one terminal by its inherited handle', () => {
    const deps = procDeps({
      pids: [10, 11, 12],
      environ: {
        10: 'HOME=/u\0ORCA_TERMINAL_HANDLE=term_a\0',
        11: 'HOME=/u\0ORCA_TERMINAL_HANDLE=term_a\0',
        12: 'HOME=/u\0ORCA_TERMINAL_HANDLE=term_b\0',
      },
      residentPages: { 10: 512, 11: 256, 12: 4096 },
      kills: [],
    });
    expect(pidsForTerminal('term_a', deps)).toEqual([10, 11]);
    // 768 pages of 4 KiB.
    expect(rssMbOfPids([10, 11], deps)).toBe(3);
    expect(alivePids([10, 12], deps)).toEqual([10, 12]);
  });

  it('waits for the close, then escalates to SIGTERM and SIGKILL', () => {
    const state = {
      pids: [20, 21],
      environ: {},
      residentPages: {},
      kills: [] as { pid: number; signal: string }[],
      dieOnTerm: false,
    };
    const slept: number[] = [];
    const result = stopProcessTree([20, 21], {
      deps: procDeps(state),
      sleep: (ms) => slept.push(ms),
      closeGraceMs: 5,
      graceMs: 10,
    });
    expect(slept).toEqual([5, 10, 0]);
    expect(result.escalated).toBe(true);
    expect(result.killed).toBe(true);
    expect(result.survivors).toEqual([]);
    expect(state.kills.map((kill) => kill.signal)).toEqual(['SIGTERM', 'SIGTERM', 'SIGKILL', 'SIGKILL']);
  });
});

function todoItem(id: number, overrides: Partial<TodoItem> = {}): TodoItem {
  return {
    id,
    projects: ['be'],
    agent: 'pi',
    model: 'litellm/m',
    effort: null,
    name: `job-${id}`,
    brief: 'brief',
    after: [],
    state: 'running',
    createdAt: '2026-12-01T00:00:00.000Z',
    worktreePath: `/w/${id}`,
    orcaSessionId: null,
    operationId: null,
    branch: null,
    error: null,
    ...overrides,
  };
}

function seedQueue(items: TodoItem[]): TodoQueue {
  const queue: TodoQueue = {
    version: 1,
    maxParallel: 2,
    defaults: { agent: 'pi', model: 'litellm/m', effort: null },
    items,
  };
  saveTodos(home, queue);
  return queue;
}

describe('capacity monitor', () => {
  function registry(budgetGb = 8): void {
    fs.mkdirSync(path.dirname(registryPath(home)), { recursive: true });
    fs.writeFileSync(registryPath(home), YAML.stringify({
      version: 1,
      capacity: { agent_memory_budget_gb: budgetGb },
      sessions: [{ name: 'be', cwd: home, role: 'dev', runner: { agent: 'pi', model: 'litellm/m' } }],
    }));
  }

  it('reports host memory, per-agent RSS, the estimate and the reserved budget', () => {
    registry();
    const queue = seedQueue([todoItem(1)]);
    const lines: string[] = [];
    const monitor = new CapacityMonitor({
      home,
      now: () => Date.parse('2026-12-02T00:00:00.000Z'),
      loadQueue: () => queue,
      terminalsOf: () => [{ handle: 'term_pi', agentIdentity: 'pi', connected: true, writable: true }],
      pidsOf: () => [11],
      rssMb: () => 640,
      hostMemory: () => ({ totalMb: 16_000, availableMb: 4_000, psiSome10: 2.5 }),
      log: (line) => lines.push(line),
    });

    const payload = monitor.sample();

    expect(payload.schemaVersion).toBe('1');
    expect(payload.generatedAt).toBe('2026-12-02T00:00:00.000Z');
    expect(payload.host).toEqual({ totalMb: 16_000, availableMb: 4_000, psiSome10: 2.5 });
    expect(payload.agents).toEqual([{
      todoId: 1,
      agent: 'pi',
      model: 'litellm/m',
      rssMb: 640,
      estimateMb: 700,
      source: 'default',
      state: 'running',
    }]);
    expect(payload.budget).toEqual({ agentMemoryBudgetMb: 8 * 1024, reservedMb: 700 });
    expect(lines).toEqual([]);
  });

  it('lists a stopped agent with 0 MB and still reserves nothing for it', () => {
    registry();
    const queue = seedQueue([todoItem(1, {
      state: 'done',
      stoppedAt: '2026-12-01T00:00:00.000Z',
      session: { agent: 'pi', sessionFile: '/tmp/w.jsonl', worktree: '/w/1', recordedAt: '2026-12-01T00:00:00.000Z' },
    })]);
    const monitor = new CapacityMonitor({
      home,
      now: () => 0,
      loadQueue: () => queue,
      terminalsOf: () => [],
      hostMemory: () => ({ totalMb: null, availableMb: null, psiSome10: null }),
    });
    const payload = monitor.sample();
    expect(payload.agents).toHaveLength(1);
    expect(payload.agents[0]).toMatchObject({ todoId: 1, rssMb: 0, state: 'stopped' });
    expect(payload.budget.reservedMb).toBe(0);
  });

  it('records the peak of a finished run and logs an estimate miss over 30%', () => {
    registry();
    let queue = seedQueue([todoItem(1)]);
    const lines: string[] = [];
    let rss = 500;
    let now = Date.parse('2026-12-02T00:00:00.000Z');
    const monitor = new CapacityMonitor({
      home,
      now: () => now,
      loadQueue: () => queue,
      terminalsOf: () => [{ handle: 'term_pi', agentIdentity: 'pi' }],
      pidsOf: () => [11],
      rssMb: () => rss,
      hostMemory: () => ({ totalMb: null, availableMb: null, psiSome10: null }),
      log: (line) => lines.push(line),
    });

    monitor.sample();
    rss = 1500;
    now += 5_000;
    monitor.sample();
    queue = { ...queue, items: [{ ...queue.items[0], state: 'done' }] };
    now += 5_000;
    monitor.sample();

    const samples = readCapacitySamples(home);
    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({ peakRssMb: 1500, source: 'sampled' });
    expect(samples[0].key).toMatchObject({ kind: 'worker', agent: 'pi', model: 'litellm/m', project: 'be' });
    expect(lines.join('\n')).toContain('estimate-miss');
  });

  it('survives an agent that vanishes between samples', () => {
    registry();
    const queue = seedQueue([todoItem(1)]);
    let pids: number[] = [11];
    const monitor = new CapacityMonitor({
      home,
      now: () => 0,
      loadQueue: () => queue,
      terminalsOf: () => [{ handle: 'term_pi', agentIdentity: 'pi' }],
      pidsOf: () => pids,
      rssMb: () => 0,
      hostMemory: () => ({ totalMb: null, availableMb: null, psiSome10: null }),
    });
    expect(monitor.sample().agents[0].rssMb).toBe(0);
    pids = [];
    expect(monitor.sample().agents[0].rssMb).toBe(0);
  });

  it('caches one sample for five seconds', () => {
    registry();
    const queue = seedQueue([todoItem(1)]);
    let now = 1_000;
    let calls = 0;
    const monitor = new CapacityMonitor({
      home,
      now: () => now,
      loadQueue: () => { calls += 1; return queue; },
      terminalsOf: () => [],
      hostMemory: () => ({ totalMb: null, availableMb: null, psiSome10: null }),
    });
    monitor.peek();
    expect(calls).toBe(1);
    now += 1_000;
    monitor.peek();
    expect(calls).toBe(1);
    now += 5_000;
    monitor.peek();
    expect(calls).toBe(2);
  });
});
