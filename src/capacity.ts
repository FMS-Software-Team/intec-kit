import { execOrca, loadRegistry, type OrcaRun, type ProjectRegistry } from './projects.js';
import { capacityOf } from './verify.js';
import {
  appendCapacitySample, estimateAgentMemoryMb, isEstimateMiss, readCapacitySamples, readHostMemory,
  type AgentMemoryKey, type HostMemory, type MemoryEstimate,
} from './memory.js';
import { defaultProcDeps, pidsForTerminal, rssMbOfPids } from './proc-tree.js';
import {
  resolveReviewer, resolveRunner, type TodoItem, type TodoQueue,
} from './todos.js';

/**
 * The live capacity view: how much RAM the host has, what every running agent's process tree holds,
 * and how much the queue's own estimates say those agents need. The dashboard reads it, and the
 * estimates it records are what admission later uses.
 */

export const CAPACITY_SCHEMA_VERSION = '1';
export const CAPACITY_SAMPLE_INTERVAL_MS = 5_000;

export interface CapacityAgent {
  todoId: number;
  agent: string;
  model: string | null;
  /** RSS of the agent's process tree in MB; 0 for a stopped agent. */
  rssMb: number;
  /** Estimated peak the admission gate uses for this key. */
  estimateMb: number;
  source: MemoryEstimate['source'];
  state: 'running' | 'stopped';
}

export interface CapacityPayload {
  schemaVersion: '1';
  generatedAt: string;
  host: HostMemory;
  agents: CapacityAgent[];
  budget: { agentMemoryBudgetMb: number; reservedMb: number };
}

/** The fields of an Orca terminal row this module reads. */
export interface TerminalRowLike {
  handle?: unknown;
  agentIdentity?: unknown;
  connected?: unknown;
  writable?: unknown;
}

export interface CapacityDeps {
  home: string;
  now: () => number;
  loadQueue: () => TodoQueue;
  /** Live terminals of one worktree; a failing Orca call reads as "unknown", never as \"no agent\". */
  terminalsOf: (worktreePath: string) => TerminalRowLike[];
  pidsOf?: (handle: string) => number[];
  rssMb?: (pids: number[]) => number;
  hostMemory?: () => HostMemory;
  log?: (line: string) => void;
}

/** `orca terminal list --worktree path:<p> --json`, tolerant of an Orca that is busy or restarting. */
export function listTerminalsVia(cmd: string, run: OrcaRun = execOrca, worktreePath?: string): TerminalRowLike[] {
  if (!worktreePath) return [];
  const out = run(cmd, ['terminal', 'list', '--worktree', `path:${worktreePath}`, '--json']);
  if (!out.trim()) return [];
  const parsed: unknown = JSON.parse(out);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const result = (parsed as Record<string, unknown>).result;
  if (!result || typeof result !== 'object' || Array.isArray(result)) return [];
  const rows = (result as Record<string, unknown>).terminals;
  return Array.isArray(rows) ? rows as TerminalRowLike[] : [];
}

function reviewerHandlesOf(item: TodoItem): string[] {
  const review = item.review;
  if (!review) return [];
  return [...new Set([
    ...(review.reviewerTerminals ?? []),
    ...(review.reviewerTerminal ? [review.reviewerTerminal] : []),
  ].filter((handle): handle is string => typeof handle === 'string' && handle.length > 0))];
}

function isLiveItem(item: TodoItem): boolean {
  return item.state === 'running' || item.state === 'dispatching';
}

/**
 * Samples the machine every 5 seconds, keeps the peak of every running agent, and appends one
 * sample to the history when an agent stops being live. The peaks are what make the next
 * estimate learn from real runs instead of a declared number.
 */
export class CapacityMonitor {
  private readonly deps: CapacityDeps;
  private readonly pidsOf: (handle: string) => number[];
  private readonly rssMb: (pids: number[]) => number;
  private readonly hostMemory: () => HostMemory;
  private readonly peaks = new Map<number, { key: AgentMemoryKey; peakMb: number }>();
  private last: CapacityPayload | null = null;
  private lastSampledAt = 0;

  constructor(deps: CapacityDeps) {
    this.deps = deps;
    const proc = defaultProcDeps();
    this.pidsOf = deps.pidsOf ?? ((handle) => pidsForTerminal(handle, proc));
    this.rssMb = deps.rssMb ?? ((pids) => rssMbOfPids(pids, proc));
    this.hostMemory = deps.hostMemory ?? (() => readHostMemory());
  }

  /** The newest payload, sampled when the cached one is older than one tick interval. */
  peek(): CapacityPayload {
    const at = this.deps.now();
    if (this.last && at - this.lastSampledAt < CAPACITY_SAMPLE_INTERVAL_MS) return this.last;
    return this.sample();
  }

  sample(): CapacityPayload {
    const at = this.deps.now();
    const payload = this.build(at);
    this.last = payload;
    this.lastSampledAt = at;
    return payload;
  }

  private registry(): ProjectRegistry | null {
    try {
      return loadRegistry(this.deps.home);
    } catch {
      // A broken registry keeps the default budget; it must not stop the sampler from reporting.
      return null;
    }
  }

  private queue(): TodoQueue | null {
    try {
      return this.deps.loadQueue();
    } catch {
      return null;
    }
  }

  private estimateFor(queue: TodoQueue, item: TodoItem, registry: ProjectRegistry | null, key: 'worker' | 'reviewer'): MemoryEstimate {
    const project = item.projects[0] ?? null;
    const resolved = key === 'reviewer'
      ? resolveReviewer(registry, item, queue)
      : resolveRunner(registry, item, queue);
    const samples = readCapacitySamples(this.deps.home);
    return estimateAgentMemoryMb(samples, {
      kind: key, agent: resolved.agent, model: resolved.model, project,
    });
  }

  private build(at: number): CapacityPayload {
    const queue = this.queue();
    const registry = this.registry();
    const budgetMb = Math.round(capacityOf(registry ?? {}).agent_memory_budget_gb * 1024);
    const agents: CapacityAgent[] = [];
    if (!queue) {
      return {
        schemaVersion: CAPACITY_SCHEMA_VERSION,
        generatedAt: new Date(at).toISOString(),
        host: this.hostMemory(),
        agents,
        budget: { agentMemoryBudgetMb: budgetMb, reservedMb: 0 },
      };
    }
    const terminals = new Map<string, TerminalRowLike[]>();
    const rowsOf = (worktree: string): TerminalRowLike[] => {
      const cached = terminals.get(worktree);
      if (cached) return cached;
      let rows: TerminalRowLike[] = [];
      try {
        rows = this.deps.terminalsOf(worktree);
      } catch {
        rows = [];
      }
      terminals.set(worktree, rows);
      return rows;
    };
    const live = new Set<number>();
    for (const item of queue.items) {
      const reviewerHandles = reviewerHandlesOf(item);
      const workerLive = isLiveItem(item);
      const reviewLive = item.review?.state === 'running' || item.review?.state === 'queued';
      const stopped = Boolean(item.session) && !workerLive && (item.state === 'done' || item.state === 'failed');
      if (!workerLive && !reviewLive && !stopped) continue;
      const worktree = item.worktreePath ?? '';
      const rows = worktree ? rowsOf(worktree) : [];
      const liveHandles = rows
        .filter((row) => typeof row.handle === 'string' && row.connected !== false && row.writable !== false)
        .map((row) => row.handle as string);
      const workerHandles = liveHandles.filter((handle) => !reviewerHandles.includes(handle));
      const reviewerLive = reviewerHandles.filter((handle) => liveHandles.includes(handle));
      const pids = [
        ...(workerLive ? workerHandles.flatMap((handle) => this.pidsOf(handle)) : []),
        ...(reviewLive ? reviewerLive.flatMap((handle) => this.pidsOf(handle)) : []),
      ];
      const rssMb = pids.length ? this.rssMb(pids) : 0;
      const kind: 'worker' | 'reviewer' = workerLive || !reviewLive ? 'worker' : 'reviewer';
      const estimate = this.estimateFor(queue, item, registry, kind);
      agents.push({
        todoId: item.id,
        agent: kind === 'reviewer' ? resolveReviewer(registry, item, queue).agent : item.agent,
        model: kind === 'reviewer' ? resolveReviewer(registry, item, queue).model : item.model,
        rssMb,
        estimateMb: estimate.mb,
        source: estimate.source,
        state: stopped && !workerLive && !reviewLive ? 'stopped' : 'running',
      });
      if (workerLive || reviewLive) {
        live.add(item.id);
        const current = this.peaks.get(item.id);
        const peakMb = Math.max(current?.peakMb ?? 0, rssMb);
        this.peaks.set(item.id, {
          key: {
            kind,
            agent: kind === 'reviewer' ? resolveReviewer(registry, item, queue).agent : item.agent,
            model: kind === 'reviewer' ? resolveReviewer(registry, item, queue).model : item.model,
            project: item.projects[0] ?? null,
          },
          peakMb,
        });
      }
    }
    this.recordFinished(live, queue, registry);
    const reservedMb = agents
      .filter((agent) => agent.state === 'running')
      .reduce((total, agent) => total + agent.estimateMb, 0);
    return {
      schemaVersion: CAPACITY_SCHEMA_VERSION,
      generatedAt: new Date(at).toISOString(),
      host: this.hostMemory(),
      agents,
      budget: { agentMemoryBudgetMb: budgetMb, reservedMb },
    };
  }

  /** One finished run per key, appended once, so the next admission learns from its real peak. */
  private recordFinished(live: ReadonlySet<number>, queue: TodoQueue, registry: ProjectRegistry | null): void {
    for (const [todoId, peak] of [...this.peaks]) {
      if (live.has(todoId)) continue;
      this.peaks.delete(todoId);
      if (peak.peakMb <= 0) continue;
      const item = queue.items.find((entry) => entry.id === todoId);
      const before = this.estimateFor(queue, item ?? starterItem(todoId), registry, peak.key.kind);
      if (isEstimateMiss(peak.peakMb, before.mb)) {
        this.deps.log?.(`todo #${todoId}: estimate-miss ${peak.key.kind} ${peak.key.agent}`
          + ` — peak ${peak.peakMb}MB > ước tính ${before.mb}MB +30%, dùng số thật lần tới`);
      }
      try {
        appendCapacitySample(this.deps.home, {
          key: peak.key,
          peakRssMb: peak.peakMb,
          source: 'sampled',
          endedAt: new Date(this.deps.now()).toISOString(),
        });
      } catch (e) {
        this.deps.log?.(`không ghi được capacity-stats: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
}

/** A minimal todo shape for the estimator when the item already left the queue. */
function starterItem(id: number): TodoItem {
  return {
    id,
    projects: [],
    agent: 'pi',
    model: null,
    effort: null,
    name: '',
    brief: '',
    after: [],
    state: 'done',
    createdAt: new Date(0).toISOString(),
    worktreePath: null,
    orcaSessionId: null,
    operationId: null,
    branch: null,
    error: null,
  };
}
