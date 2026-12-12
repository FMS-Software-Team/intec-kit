import { describe, expect, it } from 'vitest';
import {
  containerCpuSummary,
  diskBuildCacheSummary,
  diskFreeSummary,
  diskRootSummary,
  sliceHighSummary,
  sliceMemorySummary,
  slicePercentSummary,
  sliceQuotaSummary,
  sliceStatusTitle,
} from '../web/src/lib/capacity-text.js';
import type { CapacityDisk, CapacitySlice } from '../web/src/lib/types.js';

const GB = 1024 ** 3;

function slice(overrides: Partial<CapacitySlice> = {}): CapacitySlice {
  return {
    name: 'intec-preview.slice',
    status: 'active',
    memoryCurrentBytes: 2 * GB,
    memoryHighBytes: 9 * GB,
    memoryMaxBytes: 10 * GB,
    cpuQuotaPct: 300,
    warnLevel: 'ok',
    ...overrides,
  };
}

const disk: CapacityDisk = {
  dockerRootDir: '/var/lib/docker',
  freeGb: 41.2,
  buildCacheGb: 6.5,
  floorGb: 25,
  perTodoDelta: {},
};

describe('slice text', () => {
  it('explains a missing slice payload instead of printing n/a', () => {
    expect(sliceMemorySummary(undefined)).toBe('chưa có số liệu slice');
    expect(slicePercentSummary(undefined)).toBe('chưa có số liệu');
    expect(sliceHighSummary(undefined)).toBe('chưa rõ cấu hình');
    expect(sliceQuotaSummary(undefined)).toBe('chưa rõ cấu hình');
    expect(sliceStatusTitle(undefined)).toContain('Chưa đọc được cgroup');
  });

  it('says the slice is not running while keeping its configured caps', () => {
    const inactive = slice({ status: 'none', memoryCurrentBytes: null, warnLevel: 'ok' });
    expect(sliceMemorySummary(inactive)).toBe('slice chưa chạy');
    expect(slicePercentSummary(inactive)).toBe('chưa có mẫu');
    expect(sliceHighSummary(inactive)).toBe('9.0 GB');
    expect(sliceQuotaSummary(inactive)).toBe('300%');
    expect(sliceStatusTitle(inactive)).toContain('Degraded');
  });

  it('reports usage when the cgroup is readable', () => {
    expect(sliceMemorySummary(slice())).toBe('2.0 GB / 10.0 GB');
    expect(slicePercentSummary(slice())).toBe('20%');
  });

  it('says the memory sample is unreadable when the slice reports no current value', () => {
    const blank = slice({ memoryCurrentBytes: null });
    expect(sliceMemorySummary(blank)).toBe('chưa đọc được bộ nhớ slice');
    expect(slicePercentSummary(blank)).toBe('chưa đọc được');
  });

  it('explains the badge tone for the warning levels', () => {
    expect(sliceStatusTitle(slice({ warnLevel: 'warn75' }))).toContain('75%');
    expect(sliceStatusTitle(slice({ warnLevel: 'warn90' }))).toContain('90%');
    expect(sliceStatusTitle(slice())).toContain('đang chạy');
  });
});

describe('docker disk text', () => {
  it('reports real numbers when the daemon answered', () => {
    expect(diskFreeSummary(disk)).toBe('41.2 GB');
    expect(diskBuildCacheSummary(disk)).toBe('6.5 GB');
    expect(diskRootSummary(disk)).toBe('/var/lib/docker');
  });

  it('names the missing daemon when nothing could be read', () => {
    const unknown: CapacityDisk = {
      dockerRootDir: null,
      freeGb: null,
      buildCacheGb: null,
      floorGb: 25,
      perTodoDelta: {},
    };
    expect(diskFreeSummary(unknown)).toBe('không đọc được Docker daemon');
    expect(diskBuildCacheSummary(unknown)).toBe('không đọc được Docker daemon');
    expect(diskRootSummary(unknown)).toContain('docker info');
    expect(diskFreeSummary(undefined)).toBe('không đọc được Docker daemon');
  });

  it('separates "root known but free space unreadable" from "no daemon"', () => {
    const partial: CapacityDisk = { ...disk, freeGb: null, buildCacheGb: null };
    expect(diskFreeSummary(partial)).toBe('không đọc được dung lượng trống');
    expect(diskBuildCacheSummary(partial)).toBe('chưa có dữ liệu build cache');
    expect(diskRootSummary(partial)).toBe('/var/lib/docker');
  });
});

describe('container cpu text', () => {
  it('says a stopped container has no live sample', () => {
    expect(containerCpuSummary(null, null)).toBe('đã dừng / chưa có mẫu');
    expect(containerCpuSummary(null, { cpuPct: 12 })).toBe('đã dừng / 12%');
    expect(containerCpuSummary({ cpuPct: 7 }, { cpuPct: 21 })).toBe('7% / 21%');
  });
});
