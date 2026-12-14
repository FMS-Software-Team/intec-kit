import fs from 'node:fs';
import path from 'node:path';

/**
 * How much RAM an agent run is expected to need, learned from the runs that already finished.
 * The numbers live in one append-only JSONL file under the per-machine config directory, so the
 * queue pass (a child process) and the dashboard (the service) read the same history.
 */

/** Only the worker is sampled; a stats line an older intec wrote for its reviewer is skipped. */
export type AgentKind = 'worker';

/** Where a peak came from; a p90 never mixes the two, because they are not comparable. */
export type MemorySource = 'sampled' | 'cgroup-peak';

/** One finished agent run, keyed the way admission asks for an estimate. */
export interface AgentMemoryKey {
  kind: AgentKind;
  agent: string;
  model: string | null;
  project: string | null;
}

export interface CapacitySample {
  key: AgentMemoryKey;
  /** Peak RSS of the agent's process tree in MB. */
  peakRssMb: number;
  source: MemorySource;
  endedAt: string;
}

export const CAPACITY_STATS_FILE = 'capacity-stats.jsonl';
/** Newest samples kept per key; older ones say nothing useful about today's model. */
export const CAPACITY_STATS_MAX_PER_KEY = 500;
/** A p90 of the last 20 runs: fewer than that is not a distribution yet. */
export const MEMORY_SAMPLE_WINDOW = 20;
/** A run this much bigger than its estimate is a miss, and its real value is used next time. */
export const MEMORY_ESTIMATE_MISS_RATIO = 1.3;
export const DEFAULT_AGENT_MEMORY_MB = 700;
export const AGENT_MEMORY_DEFAULTS_MB: Record<string, number> = { pi: 700, codex: 400, claude: 400 };

export function capacityStatsPath(home: string): string {
  return path.join(home, '.config', 'intec', CAPACITY_STATS_FILE);
}

/** The memory defaults a runner uses before it has 20 samples of its own. */
export function defaultAgentMemoryMb(agent: string): number {
  return AGENT_MEMORY_DEFAULTS_MB[agent] ?? DEFAULT_AGENT_MEMORY_MB;
}

function keyId(key: AgentMemoryKey): string {
  return JSON.stringify([key.kind, key.agent, key.model ?? '', key.project ?? '']);
}

function sampleOf(raw: unknown): CapacitySample | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const key = o.key;
  if (!key || typeof key !== 'object' || Array.isArray(key)) return null;
  const k = key as Record<string, unknown>;
  if (k.kind !== 'worker') return null;
  if (typeof k.agent !== 'string' || !k.agent) return null;
  const model = typeof k.model === 'string' ? k.model : null;
  const project = typeof k.project === 'string' ? k.project : null;
  if (typeof o.peakRssMb !== 'number' || !Number.isFinite(o.peakRssMb) || o.peakRssMb <= 0) return null;
  if (o.source !== 'sampled' && o.source !== 'cgroup-peak') return null;
  const endedAt = typeof o.endedAt === 'string' ? o.endedAt : '';
  return { key: { kind: k.kind, agent: k.agent, model, project }, peakRssMb: o.peakRssMb, source: o.source, endedAt };
}

/** Every readable sample, oldest first; a torn or unknown line is skipped instead of throwing. */
export function readCapacitySamples(home: string): CapacitySample[] {
  let text: string;
  try {
    text = fs.readFileSync(capacityStatsPath(home), 'utf-8');
  } catch {
    return [];
  }
  const out: CapacitySample[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const sample = sampleOf(parsed);
    if (sample) out.push(sample);
  }
  return out;
}

/**
 * Appends one finished run and keeps only the newest `CAPACITY_STATS_MAX_PER_KEY` lines per key.
 * The file is 0600 and replaced atomically, so a crash never leaves a half-written history that
 * the next estimate would read as a real sample.
 */
export function appendCapacitySample(home: string, sample: CapacitySample): void {
  const file = capacityStatsPath(home);
  const all = [...readCapacitySamples(home), sample];
  // Keep the newest entries per key, in file order.
  const perKey = new Map<string, CapacitySample[]>();
  for (const entry of all) {
    const id = keyId(entry.key);
    const list = perKey.get(id) ?? [];
    list.push(entry);
    perKey.set(id, list);
  }
  const kept = new Set<CapacitySample>();
  for (const list of perKey.values()) {
    for (const entry of list.slice(-CAPACITY_STATS_MAX_PER_KEY)) kept.add(entry);
  }
  const text = all.filter((entry) => kept.has(entry)).map((entry) => `${JSON.stringify(entry)}\n`).join('');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

export interface MemoryEstimate {
  mb: number;
  /** `p90` from enough samples, the runner default, or one miss whose real value wins. */
  source: 'p90' | 'default' | 'miss';
  /** How many samples the window held for this key and source. */
  samples: number;
}

/** Nearest-rank p90 of an ascending list; `n` is 1 or more. */
function p90(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil(0.9 * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

/**
 * Estimate = p90 of the last 20 samples for the key, from the newest sample's source only. Fewer
 * than 20 samples falls back to the runner default. A newest run that overshoots the estimate by
 * more than 30% is a miss, and its own peak is used until a new p90 catches up.
 */
export function estimateAgentMemoryMb(samples: readonly CapacitySample[], key: AgentMemoryKey): MemoryEstimate {
  const own = samples.filter((sample) => keyId(sample.key) === keyId(key));
  const source = own.at(-1)?.source;
  const window = own.filter((sample) => sample.source === source).slice(-MEMORY_SAMPLE_WINDOW);
  if (window.length === 0) return { mb: defaultAgentMemoryMb(key.agent), source: 'default', samples: 0 };
  const estimate = p90(window.map((sample) => sample.peakRssMb));
  const newest = window[window.length - 1];
  if (newest.peakRssMb > estimate * MEMORY_ESTIMATE_MISS_RATIO) {
    return { mb: newest.peakRssMb, source: 'miss', samples: window.length };
  }
  if (window.length < MEMORY_SAMPLE_WINDOW) {
    return { mb: defaultAgentMemoryMb(key.agent), source: 'default', samples: window.length };
  }
  return { mb: estimate, source: 'p90', samples: window.length };
}

/** One read of the file, for a caller that asks about several keys in a row. */
export function memoryEstimator(home: string): (key: AgentMemoryKey) => MemoryEstimate {
  const samples = readCapacitySamples(home);
  return (key) => estimateAgentMemoryMb(samples, key);
}

/** True when the run should be reported as an estimate miss, so the log explains the next jump. */
export function isEstimateMiss(peakRssMb: number, estimateMb: number): boolean {
  return peakRssMb > estimateMb * MEMORY_ESTIMATE_MISS_RATIO;
}

export interface HostMemory {
  totalMb: number | null;
  availableMb: number | null;
  /** `some avg10` from `/proc/pressure/memory`, in percent; null when the kernel has no PSI. */
  psiSome10: number | null;
}

type ReadFile = (file: string, encoding: 'utf-8') => string;

const MEMINFO_PATH = '/proc/meminfo';
const PRESSURE_PATH = '/proc/pressure/memory';

function mbFromKb(text: string | undefined): number | null {
  if (!text) return null;
  const kb = Number(text);
  return Number.isFinite(kb) && kb >= 0 ? Math.round(kb / 1024) : null;
}

/** Host totals per host; the two files simply do not exist on macOS, which reads as unknown. */
export function readHostMemory(readFile: ReadFile = fs.readFileSync as ReadFile): HostMemory {
  let totalMb: number | null = null;
  let availableMb: number | null = null;
  try {
    const meminfo = readFile(MEMINFO_PATH, 'utf-8');
    totalMb = mbFromKb(/^MemTotal:\s+(\d+)\s+kB$/m.exec(meminfo)?.[1]);
    availableMb = mbFromKb(/^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo)?.[1]);
  } catch {
    // /proc is Linux-only; an unknown host total must not break the payload.
  }
  let psiSome10: number | null = null;
  try {
    const some = /^some\s+avg10=([0-9.]+)/m.exec(readFile(PRESSURE_PATH, 'utf-8'))?.[1];
    const value = some === undefined ? Number.NaN : Number(some);
    psiSome10 = Number.isFinite(value) ? value : null;
  } catch {
    psiSome10 = null;
  }
  return { totalMb, availableMb, psiSome10 };
}
