/**
 * Every number on the Tài nguyên page that cannot be measured gets a sentence instead of "n/a":
 * the page exists to answer "can this machine still take work", and a bare placeholder answers
 * nothing. Values are only ever derived from the payload the server sent.
 */
import { formatBytesMb } from './kanban';
import type { CapacityDisk, CapacitySlice } from './types';

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** `n/a` only survives here for a broken payload; the caller always has a sentence otherwise. */
export function sliceMemorySummary(slice: CapacitySlice | null | undefined): string {
  if (!slice) return 'chưa có số liệu slice';
  if (slice.status !== 'active') return 'slice chưa chạy';  const current = slice.memoryCurrentBytes;
  if (!isNumber(current)) return 'chưa đọc được bộ nhớ slice';
  return `${formatBytesMb(current)} / ${formatBytesMb(slice.memoryMaxBytes)}`;
}

/** Share of the hard cap in use, or why no share exists. */
export function sliceUsedPercent(slice: CapacitySlice | null | undefined): string | null {
  if (slice?.status !== 'active') return null;
  const current = slice.memoryCurrentBytes;
  if (!isNumber(current) || !isNumber(slice.memoryMaxBytes) || slice.memoryMaxBytes <= 0) return null;
  return `${Math.min(100, Math.round((current / slice.memoryMaxBytes) * 100))}%`;
}

export function slicePercentSummary(slice: CapacitySlice | null | undefined): string {
  const percent = sliceUsedPercent(slice);
  if (percent) return percent;
  if (!slice) return 'chưa có số liệu';
  if (slice.status !== 'active') return 'chưa có mẫu';  return 'chưa đọc được';
}

/** MemoryHigh is a configured target, so an inactive slice can still report it. */
export function sliceHighSummary(slice: CapacitySlice | null | undefined): string {
  if (!slice) return 'chưa rõ cấu hình';
  const high = slice.memoryHighBytes;
  if (!isNumber(high) || high <= 0) return 'chưa rõ cấu hình';
  return formatBytesMb(high);
}

export function sliceQuotaSummary(slice: CapacitySlice | null | undefined): string {
  if (!slice) return 'chưa rõ cấu hình';
  const quota = slice.cpuQuotaPct;
  if (!isNumber(quota) || quota <= 0) return 'chưa rõ cấu hình';
  return `${quota}%`;
}

/** Tooltip for the slice badge: what "degraded" actually means for this payload. */
export function sliceStatusTitle(slice: CapacitySlice | null | undefined): string {
  if (!slice) {
    return 'Chưa đọc được cgroup của intec-preview.slice, nên mức dùng RAM của slice không đo được.';
  }
  if (slice.status !== 'active') {
    return 'Degraded: không thấy cgroup của intec-preview.slice. Preview vẫn chạy với --memory từng container, nhưng tổng bộ nhớ toàn slice chưa được systemd giới hạn ở mức 10 GB.';
  }
  if (slice.warnLevel === 'warn90') {
    return 'Slice đã dùng từ 90% trần bộ nhớ: container mới có thể bị OOM.';
  }
  if (slice.warnLevel === 'warn75') {
    return 'Slice đã dùng từ 75% trần bộ nhớ: cân nhắc giảm preview đang chạy.';
  }
  return 'Slice đang chạy trong trần bộ nhớ đã cấu hình.';
}

/** Free space on DockerRootDir, or why Docker could not be read at all. */
export function diskFreeSummary(disk: CapacityDisk | null | undefined): string {
  if (isNumber(disk?.freeGb)) return `${disk.freeGb} GB`;
  if (!disk?.dockerRootDir) return 'không đọc được Docker daemon';
  return 'không đọc được dung lượng trống';
}

export function diskBuildCacheSummary(disk: CapacityDisk | null | undefined): string {
  if (isNumber(disk?.buildCacheGb)) return `${disk.buildCacheGb} GB`;
  if (!disk?.dockerRootDir) return 'không đọc được Docker daemon';
  return 'chưa có dữ liệu build cache';
}

export function diskRootSummary(disk: CapacityDisk | null | undefined): string {
  if (disk?.dockerRootDir) return disk.dockerRootDir;
  return 'không đọc được Docker daemon (chạy docker info)';
}

/** A stopped container has no live sample, so the row says that instead of printing "n/a". */
export function containerCpuSummary(
  latest: { cpuPct: number } | null | undefined,
  max10m: { cpuPct: number } | null | undefined,
): string {
  const live = latest ? `${latest.cpuPct}%` : 'đã dừng';
  const peak = max10m ? `${max10m.cpuPct}%` : 'chưa có mẫu';
  return `${live} / ${peak}`;
}
