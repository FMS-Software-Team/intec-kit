import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SLICE_MEMORY_MAX_BYTES,
  readSliceStatus,
  resolveSliceCgroupPath,
  sliceCgroupCandidatePaths,
} from '../src/preview-stats.js';

describe('preview slice cgroup resolution', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-slice-'));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('maps dashes in slice names to nested systemd slice cgroups', () => {
    expect(sliceCgroupCandidatePaths('intec-preview.slice', '/sys/fs/cgroup')).toEqual([
      '/sys/fs/cgroup/intec.slice/intec-preview.slice/memory.current',
      '/sys/fs/cgroup/intec-preview.slice/memory.current',
    ]);
    expect(sliceCgroupCandidatePaths('intec.slice', '/sys/fs/cgroup')).toEqual([
      '/sys/fs/cgroup/intec.slice/memory.current',
    ]);
  });

  it('resolves the nested path and reads the enforced memory.max', () => {
    const dir = path.join(tmp, 'intec.slice', 'intec-preview.slice');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'memory.current'), String(4 * 1024 ** 3));
    fs.writeFileSync(path.join(dir, 'memory.max'), String(DEFAULT_SLICE_MEMORY_MAX_BYTES));
    fs.writeFileSync(path.join(dir, 'memory.high'), String(9 * 1024 ** 3));

    const cgroupPath = path.join(dir, 'memory.current');
    expect(resolveSliceCgroupPath('intec-preview.slice', tmp)).toBe(cgroupPath);
    const status = readSliceStatus({ cgroupPath, cgroupDriver: 'systemd' });
    expect(status).toMatchObject({
      status: 'active',
      memoryCurrentBytes: 4 * 1024 ** 3,
      memoryHighBytes: 9 * 1024 ** 3,
      memoryMaxBytes: DEFAULT_SLICE_MEMORY_MAX_BYTES,
      warnLevel: 'ok',
    });
  });

  it('treats a transient slice without a finite MemoryMax as degraded', () => {
    const dir = path.join(tmp, 'intec.slice', 'intec-preview.slice');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'memory.current'), String(1024));
    fs.writeFileSync(path.join(dir, 'memory.max'), 'max\n');

    const status = readSliceStatus({ cgroupPath: path.join(dir, 'memory.current'), cgroupDriver: 'systemd' });
    expect(status.status).toBe('none');
    expect(status.memoryCurrentBytes).toBeNull();
  });
});
