import fs from 'node:fs';
import path from 'node:path';
import { realDockerPreviewRunner, type DockerPreviewRunner } from './docker-preview.js';
import {
  dockerRootDir,
  diskFreeGb,
  PREVIEW_LABEL,
  PREVIEW_TODO_LABEL,
  type StatfsFn,
} from './verify.js';

export const STATS_SAMPLE_INTERVAL_MS = 15_000;
export const STATS_WINDOW_MS = 10 * 60_000;
export const STATS_MAX_SAMPLES = Math.ceil(STATS_WINDOW_MS / STATS_SAMPLE_INTERVAL_MS);
export const WARN_THRESHOLD_75 = 0.75;
export const WARN_THRESHOLD_90 = 0.9;
export const BUILD_ETA_MIN_SAMPLES = 5;
export const BUILD_ETA_WINDOW_SAMPLES = 20;

export type ResourceWarningLevel = 'ok' | 'warn75' | 'warn90';

export interface PreviewContainerSample {
  at: number;
  cpuPct: number;
  memoryBytes: number;
  memoryLimitBytes: number;
  diskDeltaBytes: number;
}

export interface PreviewContainerSummary {
  todoId: number;
  containerName: string;
  alive: boolean;
  latest: {
    cpuPct: number;
    memoryBytes: number;
    memoryLimitBytes: number;
    diskDeltaBytes: number;
    at: string;
  } | null;
  max10m: {
    cpuPct: number;
    memoryBytes: number;
    diskDeltaBytes: number;
  } | null;
  warnLevel: ResourceWarningLevel;
}

export function warningLevelForRatio(ratio: number): ResourceWarningLevel {
  if (!Number.isFinite(ratio) || ratio < WARN_THRESHOLD_75) return 'ok';
  if (ratio >= WARN_THRESHOLD_90) return 'warn90';
  return 'warn75';
}

export function parseDockerSizeBytes(raw: string): number {
  const m = /^\s*([\d.]+)\s*(B|KiB|MiB|GiB|TiB|kB|MB|GB|TB)\b/i.exec(raw);
  if (!m) return 0;
  const val = Number(m[1]);
  if (!Number.isFinite(val)) return 0;
  const unit = m[2].toLowerCase();
  const factors: Record<string, number> = {
    b: 1,
    kb: 1000,
    mb: 1000 ** 2,
    gb: 1000 ** 3,
    tb: 1000 ** 4,
    kib: 1024,
    mib: 1024 ** 2,
    gib: 1024 ** 3,
    tib: 1024 ** 4,
  };
  return Math.round(val * (factors[unit] ?? 1));
}

export function parseDockerCpuPct(raw: string): number {
  const val = Number(raw.replace('%', '').trim());
  return Number.isFinite(val) ? val : 0;
}

export function parseDockerMemUsage(raw: string): { usedBytes: number; limitBytes: number } {
  const parts = raw.split('/').map((p) => p.trim());
  return {
    usedBytes: parts[0] ? parseDockerSizeBytes(parts[0]) : 0,
    limitBytes: parts[1] ? parseDockerSizeBytes(parts[1]) : 0,
  };
}

/**
 * Computes diskDelta = containerSize + imageSize (R-V8).
 */
export function computeTodoDiskDelta(containerSizeBytes: number, imageSizeBytes: number): number {
  return Math.max(0, containerSizeBytes) + Math.max(0, imageSizeBytes);
}

interface ContainerRing {
  todoId: number;
  containerName: string;
  alive: boolean;
  samples: PreviewContainerSample[];
}

/**
 * In-memory 15s ring buffer holding up to 10 minutes of `docker stats` per preview container (R-V7).
 */
export class PreviewStatsCollector {
  private readonly rings = new Map<number, ContainerRing>();

  recordSample(
    todoId: number,
    containerName: string,
    sample: PreviewContainerSample | null,
    now = Date.now(),
  ): void {
    const existing = this.rings.get(todoId) ?? {
      todoId,
      containerName,
      alive: sample !== null,
      samples: [],
    };
    existing.containerName = containerName;
    existing.alive = sample !== null;
    if (sample) {
      existing.samples.push(sample);
    }
    const cutoff = now - STATS_WINDOW_MS;
    existing.samples = existing.samples.filter((s) => s.at >= cutoff).slice(-STATS_MAX_SAMPLES);
    this.rings.set(todoId, existing);
  }

  markDead(todoId: number): void {
    const existing = this.rings.get(todoId);
    if (existing) existing.alive = false;
  }

  sampleFromDocker(opts: {
    containers: { todoId: number; containerName: string; imageTag?: string }[];
    runner?: DockerPreviewRunner;
    now?: number;
  }): PreviewContainerSummary[] {
    const runner = opts.runner ?? realDockerPreviewRunner;
    const now = opts.now ?? Date.now();
    if (opts.containers.length === 0) return [];

    const names = opts.containers.map((c) => c.containerName);
    const statsRes = runner.exec('docker', ['stats', '--no-stream', '--format', '{{json .}}', ...names]);
    const statsByName = new Map<string, { cpuPct: number; usedBytes: number; limitBytes: number }>();
    if (statsRes.ok) {
      for (const line of statsRes.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const o = JSON.parse(trimmed) as Record<string, unknown>;
          const name = String(o.Name ?? o.Container ?? '');
          if (!name) continue;
          const mem = parseDockerMemUsage(String(o.MemUsage ?? ''));
          statsByName.set(name, {
            cpuPct: parseDockerCpuPct(String(o.CPUPerc ?? '0')),
            usedBytes: mem.usedBytes,
            limitBytes: mem.limitBytes,
          });
        } catch {
          // ignore malformed line
        }
      }
    }

    const psRes = runner.exec('docker', [
      'ps',
      '-s',
      '--filter',
      `label=${PREVIEW_LABEL}=1`,
      '--format',
      '{{json .}}',
    ]);
    const sizeByName = new Map<string, number>();
    if (psRes.ok) {
      for (const line of psRes.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const o = JSON.parse(trimmed) as Record<string, unknown>;
          const name = String(o.Names ?? '');
          const sizeStr = String(o.Size ?? '');
          // e.g. "12.4MB (virtual 420MB)"
          const rwPart = sizeStr.split('(')[0].trim();
          const rwBytes = parseDockerSizeBytes(rwPart);
          if (name) sizeByName.set(name, rwBytes);
        } catch {
          // ignore
        }
      }
    }

    const imageSizes = new Map<string, number>();
    const imgTags = [...new Set(opts.containers.map((c) => c.imageTag).filter((t): t is string => Boolean(t)))];
    if (imgTags.length > 0) {
      const imgRes = runner.exec('docker', ['image', 'inspect', '--format', '{{index .RepoTags 0}} {{.Size}}', ...imgTags]);
      if (imgRes.ok) {
        for (const line of imgRes.stdout.split(/\r?\n/)) {
          const parts = line.trim().split(/\s+/);
          if (parts.length >= 2) {
            const bytes = Number(parts[1]);
            if (Number.isFinite(bytes)) imageSizes.set(parts[0], bytes);
          }
        }
      }
    }

    for (const target of opts.containers) {
      const st = statsByName.get(target.containerName);
      if (!st) {
        this.recordSample(target.todoId, target.containerName, null, now);
        continue;
      }
      const containerRw = sizeByName.get(target.containerName) ?? 0;
      const imgBytes = target.imageTag ? (imageSizes.get(target.imageTag) ?? 0) : 0;
      this.recordSample(
        target.todoId,
        target.containerName,
        {
          at: now,
          cpuPct: st.cpuPct,
          memoryBytes: st.usedBytes,
          memoryLimitBytes: st.limitBytes,
          diskDeltaBytes: computeTodoDiskDelta(containerRw, imgBytes),
        },
        now,
      );
    }

    return opts.containers.map((c) => this.getSummary(c.todoId, now)!);
  }

  getSummary(todoId: number, now = Date.now()): PreviewContainerSummary | null {
    const ring = this.rings.get(todoId);
    if (!ring) return null;
    const cutoff = now - STATS_WINDOW_MS;
    const recent = ring.samples.filter((s) => s.at >= cutoff);
    if (!ring.alive || recent.length === 0) {
      return {
        todoId: ring.todoId,
        containerName: ring.containerName,
        alive: ring.alive,
        latest: null,
        max10m: recent.length
          ? {
            cpuPct: Math.max(...recent.map((s) => s.cpuPct)),
            memoryBytes: Math.max(...recent.map((s) => s.memoryBytes)),
            diskDeltaBytes: Math.max(...recent.map((s) => s.diskDeltaBytes)),
          }
          : null,
        warnLevel: 'ok',
      };
    }
    const last = recent[recent.length - 1];
    const ratio = last.memoryLimitBytes > 0 ? last.memoryBytes / last.memoryLimitBytes : 0;
    return {
      todoId: ring.todoId,
      containerName: ring.containerName,
      alive: true,
      latest: {
        cpuPct: last.cpuPct,
        memoryBytes: last.memoryBytes,
        memoryLimitBytes: last.memoryLimitBytes,
        diskDeltaBytes: last.diskDeltaBytes,
        at: new Date(last.at).toISOString(),
      },
      max10m: {
        cpuPct: Math.max(...recent.map((s) => s.cpuPct)),
        memoryBytes: Math.max(...recent.map((s) => s.memoryBytes)),
        diskDeltaBytes: Math.max(...recent.map((s) => s.diskDeltaBytes)),
      },
      warnLevel: warningLevelForRatio(ratio),
    };
  }

  getAllSummaries(now = Date.now()): PreviewContainerSummary[] {
    const out: PreviewContainerSummary[] = [];
    for (const todoId of this.rings.keys()) {
      const s = this.getSummary(todoId, now);
      if (s) out.push(s);
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// systemd slice status (Tier 1, 10 GB cap)

export const DEFAULT_SLICE_MEMORY_HIGH_BYTES = 9 * 1024 ** 3;
export const DEFAULT_SLICE_MEMORY_MAX_BYTES = 10 * 1024 ** 3;
export const DEFAULT_SLICE_CPU_QUOTA_PCT = 300;
export const DEFAULT_SLICE_NAME = 'intec-preview.slice';
export const DEFAULT_SLICE_CGROUP_ROOT = '/sys/fs/cgroup';
// systemd encodes dashes in slice names as hierarchy: intec-preview.slice lives
// under intec.slice, not at the cgroup root.
export const DEFAULT_SLICE_CGROUP_PATH = path.join(
  DEFAULT_SLICE_CGROUP_ROOT,
  'intec.slice',
  'intec-preview.slice',
  'memory.current',
);

/** Candidate cgroup v2 paths for a systemd slice: hierarchical path first, then a flat fallback. */
export function sliceCgroupCandidatePaths(
  sliceName = DEFAULT_SLICE_NAME,
  cgroupRoot = DEFAULT_SLICE_CGROUP_ROOT,
): string[] {
  const base = sliceName.replace(/\.slice$/, '');
  const prefixes: string[] = [];
  let acc = '';
  for (const part of base.split('-')) {
    acc = acc ? `${acc}-${part}` : part;
    prefixes.push(`${acc}.slice`);
  }
  const hierarchical = path.join(cgroupRoot, ...prefixes, 'memory.current');
  const flat = path.join(cgroupRoot, `${base}.slice`, 'memory.current');
  return hierarchical === flat ? [hierarchical] : [hierarchical, flat];
}

export function resolveSliceCgroupPath(
  sliceName = DEFAULT_SLICE_NAME,
  cgroupRoot = DEFAULT_SLICE_CGROUP_ROOT,
): string {
  const candidates = sliceCgroupCandidatePaths(sliceName, cgroupRoot);
  return candidates.find((candidate) => fs.existsSync(candidate))
    ?? candidates.find((candidate) => fs.existsSync(path.dirname(candidate)))
    ?? DEFAULT_SLICE_CGROUP_PATH;
}

export interface SliceStatus {
  name: string;
  status: 'active' | 'none';
  memoryCurrentBytes: number | null;
  memoryHighBytes: number;
  memoryMaxBytes: number;
  cpuQuotaPct: number;
  warnLevel: ResourceWarningLevel;
}

export function readSliceStatus(opts: {
  cgroupPath?: string;
  runner?: DockerPreviewRunner;
  cgroupDriver?: string;
  memoryHighBytes?: number;
  memoryMaxBytes?: number;
  cpuQuotaPct?: number;
} = {}): SliceStatus {
  const cgroupPath = opts.cgroupPath ?? resolveSliceCgroupPath();
  let memoryHighBytes = opts.memoryHighBytes ?? DEFAULT_SLICE_MEMORY_HIGH_BYTES;
  let memoryMaxBytes = opts.memoryMaxBytes ?? DEFAULT_SLICE_MEMORY_MAX_BYTES;
  const cpuQuotaPct = opts.cpuQuotaPct ?? DEFAULT_SLICE_CPU_QUOTA_PCT;

  let cgroupDriver = opts.cgroupDriver;
  if (!cgroupDriver && opts.runner) {
    const res = opts.runner.exec('docker', ['info', '--format', '{{.CgroupDriver}}']);
    if (res.ok) cgroupDriver = res.stdout.trim();
  }

  if (cgroupDriver && cgroupDriver !== 'systemd') {
    return {
      name: 'intec-preview.slice',
      status: 'none',
      memoryCurrentBytes: null,
      memoryHighBytes,
      memoryMaxBytes,
      cpuQuotaPct,
      warnLevel: 'ok',
    };
  }

  if (!fs.existsSync(cgroupPath)) {
    return {
      name: 'intec-preview.slice',
      status: 'none',
      memoryCurrentBytes: null,
      memoryHighBytes,
      memoryMaxBytes,
      cpuQuotaPct,
      warnLevel: 'ok',
    };
  }

  try {
    const dir = path.dirname(cgroupPath);
    // Docker/systemd can create a transient slice with MemoryMax=infinity. That
    // is not the capped Tier 1 slice, so keep reporting degraded until a real
    // unit sets a finite memory.max.
    if (opts.memoryMaxBytes === undefined) {
      const maxPath = path.join(dir, 'memory.max');
      if (fs.existsSync(maxPath)) {
        const rawMax = fs.readFileSync(maxPath, 'utf-8').trim();
        if (rawMax === 'max') {
          return {
            name: 'intec-preview.slice',
            status: 'none',
            memoryCurrentBytes: null,
            memoryHighBytes,
            memoryMaxBytes,
            cpuQuotaPct,
            warnLevel: 'ok',
          };
        }
        const parsedMax = Number(rawMax);
        if (Number.isFinite(parsedMax) && parsedMax > 0) memoryMaxBytes = parsedMax;
      }
    }
    if (opts.memoryHighBytes === undefined) {
      const highPath = path.join(dir, 'memory.high');
      if (fs.existsSync(highPath)) {
        const parsedHigh = Number(fs.readFileSync(highPath, 'utf-8').trim());
        if (Number.isFinite(parsedHigh) && parsedHigh > 0) memoryHighBytes = parsedHigh;
      }
    }
    const raw = fs.readFileSync(cgroupPath, 'utf-8').trim();
    const bytes = Number(raw);
    if (!Number.isFinite(bytes) || bytes < 0) {
      return {
        name: 'intec-preview.slice',
        status: 'none',
        memoryCurrentBytes: null,
        memoryHighBytes,
        memoryMaxBytes,
        cpuQuotaPct,
        warnLevel: 'ok',
      };
    }
    return {
      name: 'intec-preview.slice',
      status: 'active',
      memoryCurrentBytes: bytes,
      memoryHighBytes,
      memoryMaxBytes,
      cpuQuotaPct,
      warnLevel: warningLevelForRatio(memoryMaxBytes > 0 ? bytes / memoryMaxBytes : 0),
    };
  } catch {
    return {
      name: 'intec-preview.slice',
      status: 'none',
      memoryCurrentBytes: null,
      memoryHighBytes,
      memoryMaxBytes,
      cpuQuotaPct,
      warnLevel: 'ok',
    };
  }
}

// ---------------------------------------------------------------------------
// Docker disk measurement & preflight (GAP-06)

export interface DockerDiskInfo {
  dockerRootDir: string | null;
  freeGb: number | null;
  buildCacheGb: number | null;
  floorGb: number;
  perTodoDelta: Record<number, number>;
}

export function measureDockerDisk(opts: {
  floorGb?: number;
  runner?: DockerPreviewRunner;
  statfs?: StatfsFn;
  perTodoDelta?: Record<number, number>;
} = {}): DockerDiskInfo {
  const runner = opts.runner ?? realDockerPreviewRunner;
  const floorGb = opts.floorGb ?? 25;
  const dockerFn = (args: string[]) => {
    const res = runner.exec('docker', args);
    return res.ok ? { ok: true as const, out: res.stdout } : { ok: false as const, out: res.stdout, error: res.stderr };
  };
  const root = dockerRootDir(dockerFn);
  const freeGb = root.path ? diskFreeGb(root.path, opts.statfs) : null;

  let buildCacheGb: number | null = null;
  const dfRes = runner.exec('docker', ['system', 'df', '--format', '{{json .}}']);
  if (dfRes.ok) {
    for (const line of dfRes.stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const o = JSON.parse(trimmed) as Record<string, unknown>;
        if (String(o.Type ?? '').toLowerCase() === 'build cache') {
          const bytes = parseDockerSizeBytes(String(o.Size ?? '0'));
          buildCacheGb = Math.round((bytes / 1024 ** 3) * 100) / 100;
        }
      } catch {
        // ignore
      }
    }
  }

  return {
    dockerRootDir: root.path,
    freeGb: freeGb === null ? null : Math.round(freeGb * 10) / 10,
    buildCacheGb,
    floorGb,
    perTodoDelta: opts.perTodoDelta ?? {},
  };
}

/** GAP-06 preflight formula: max(capacity.disk_floor_gb, imageSizeGb * 3). */
export function checkPreviewDiskPreflight(opts: {
  freeGb: number | null;
  floorGb: number;
  imageSizeGb?: number;
}): { ok: boolean; requiredGb: number; freeGb: number | null } {
  const requiredGb = Math.max(opts.floorGb, (opts.imageSizeGb ?? 0) * 3);
  if (opts.freeGb === null) {
    return { ok: true, requiredGb, freeGb: null };
  }
  return {
    ok: opts.freeGb >= requiredGb,
    requiredGb,
    freeGb: opts.freeGb,
  };
}

// ---------------------------------------------------------------------------
// Build duration history & ETA p50 (last 20 builds per project; null if < 5)

export interface BuildDurationRecord {
  project: string;
  todoId: number;
  round: number;
  durationSec: number;
  finishedAt: string;
}

export function previewBuildsPath(home: string): string {
  return path.join(home, '.config', 'intec', 'preview-builds.jsonl');
}

export function recordBuildDuration(
  home: string,
  entry: BuildDurationRecord,
): void {
  const file = previewBuildsPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(file, 'a', 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(entry)}\n`, 'utf-8');
  } finally {
    fs.closeSync(fd);
  }
}

export function readBuildDurations(home: string, project: string): number[] {
  const file = previewBuildsPath(home);
  if (!fs.existsSync(file)) return [];
  const durations: number[] = [];
  for (const raw of fs.readFileSync(file, 'utf-8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as Partial<BuildDurationRecord>;
      if (parsed.project === project && typeof parsed.durationSec === 'number' && Number.isFinite(parsed.durationSec) && parsed.durationSec >= 0) {
        durations.push(parsed.durationSec);
      }
    } catch {
      // ignore malformed line
    }
  }
  return durations;
}

export function computeBuildEtaP50(home: string, project: string): number | null {
  const all = readBuildDurations(home, project);
  const window = all.slice(-BUILD_ETA_WINDOW_SAMPLES);
  if (window.length < BUILD_ETA_MIN_SAMPLES) return null;
  const sorted = [...window].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return Math.round(sorted[mid]);
  return Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/** Reads running preview containers mapped to todo IDs from `docker ps`. */
export function listRunningPreviewTodoContainers(
  runner: DockerPreviewRunner = realDockerPreviewRunner,
): { todoId: number; containerName: string; imageTag: string }[] {
  const res = runner.exec('docker', [
    'ps',
    '--filter',
    `label=${PREVIEW_LABEL}=1`,
    '--format',
    '{{json .}}',
  ]);
  if (!res.ok) return [];
  const out: { todoId: number; containerName: string; imageTag: string }[] = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const o = JSON.parse(trimmed) as Record<string, unknown>;
      const labelsStr = String(o.Labels ?? '');
      const todoMatch = new RegExp(`${PREVIEW_TODO_LABEL}=(\\d+)`).exec(labelsStr);
      const todoId = todoMatch ? Number(todoMatch[1]) : null;
      const name = String(o.Names ?? '');
      const imageTag = String(o.Image ?? '');
      if (todoId && name) {
        out.push({ todoId, containerName: name, imageTag });
      }
    } catch {
      // skip
    }
  }
  return out;
}
