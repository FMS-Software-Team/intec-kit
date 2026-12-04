import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isStale, readRun, resetWorkerRun, writeRun, RUN_VERSION, STALE_MINUTES, type RunPhase, type RunState,
} from '../src/dashboard/runs.js';

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-runs-'));
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

/** One worker run of todo 7 with everything a reset must keep, stamped at `at`. */
function workerRun(phase: RunPhase, at: string, report: RunState['report'] = null): RunState {
  return {
    version: RUN_VERSION,
    runner: 'pi',
    todoId: 7,
    role: 'worker',
    attempt: null,
    phase,
    model: 'litellm/m',
    effort: 'high',
    configuredModel: 'litellm/m',
    configuredEffort: 'high',
    sessionId: 'sess-1',
    workspace: { worktreePath: '/w/job-7', worktrees: ['/w/job-7-extra'] },
    startedAt: at,
    updatedAt: at,
    lastActivity: { type: 'tool', label: 'read', at },
    tokens: { used: 10, contextWindow: 100 },
    checklist: [{ key: 'a', subject: 'Đọc code', status: 'completed' }],
    report,
    reportMissing: false,
    violations: [],
  };
}

describe('resetWorkerRun', () => {
  it('records the follow-up as fresh activity, so a sent todo never looks hung', () => {
    const old = new Date(Date.now() - (STALE_MINUTES + 5) * 60000).toISOString();
    writeRun(home, workerRun('working', old));
    expect(isStale(readRun(home, 7)!, Date.now())).toBe(true);

    const now = Date.now();
    const next = resetWorkerRun(home, 7, now);
    expect(next?.phase).toBe('working');
    expect(next?.lastActivity).toEqual({
      type: 'state', label: 'nhận yêu cầu tiếp nối', at: new Date(now).toISOString(),
    });
    // The session is still recognised, so the next status tick keeps writing the same record.
    expect(next?.sessionId).toBe('sess-1');
    expect(next?.workspace).toEqual({ worktreePath: '/w/job-7', worktrees: ['/w/job-7-extra'] });
    expect(next?.model).toBe('litellm/m');
    expect(next?.startedAt).toBe(old);
    expect(isStale(next!, now)).toBe(false);

    // What a reader sees on disk is the same fresh record.
    const stored = readRun(home, 7);
    expect(stored?.phase).toBe('working');
    expect(stored?.lastActivity?.at).toBe(new Date(now).toISOString());
    expect(isStale(stored!, now)).toBe(false);
  });

  it('clears the previous conclusion but keeps the run identity', () => {
    const at = '2026-12-04T09:00:00.000Z';
    writeRun(home, workerRun('done', at, {
      status: 'done', summary: 'xong', doneMeans: [{ item: 'a', ok: true }], reportedAt: at,
    }));
    const now = Date.parse('2026-12-04T09:30:00.000Z');
    const next = resetWorkerRun(home, 7, now);
    expect(next?.report).toBeNull();
    expect(next?.reportMissing).toBe(false);
    expect(next?.updatedAt).toBe(new Date(now).toISOString());
    expect(next?.startedAt).toBe(at);
    expect(next?.configuredModel).toBe('litellm/m');
  });

  it('does nothing for a todo without a run record', () => {
    expect(resetWorkerRun(home, 404, Date.now())).toBeNull();
  });
});
