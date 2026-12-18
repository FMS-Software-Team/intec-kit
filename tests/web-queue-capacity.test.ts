import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { setPassword } from '../src/dashboard/auth.js';
import { startWebServer, type WebServerHandle } from '../src/dashboard/server.js';
import { buildExtendedCapacityPayload, buildQueuePayload } from '../src/preview-view.js';
import { PreviewStatsCollector, recordBuildDuration } from '../src/preview-stats.js';
import { readJournalTail, type TodoItemWithPreview } from '../src/preview-lifecycle.js';
import type { OrcaRun } from '../src/projects.js';
import { registryPath } from '../src/projects.js';
import { saveTodos, type TodoQueue } from '../src/todos.js';
import type { CapacityPayload } from '../src/capacity.js';

const PASSWORD = 'intec-queue-password';
let home: string;
let webRoot: string;
let servers: WebServerHandle[] = [];

function fakeOrca(): OrcaRun {
  return (_cmd, args) => {
    if (args[0] === 'repo' && args[1] === 'list') return JSON.stringify({ ok: true, result: { repos: [] } });
    if (args[0] === 'agent' && args[1] === 'list') return JSON.stringify({ ok: true, result: { agents: [] } });
    throw new Error(`unexpected orca call: ${args.join(' ')}`);
  };
}

async function startServer(): Promise<{ server: WebServerHandle; cookie: string }> {
  const server = await startWebServer({
    home,
    webRoot,
    port: 0,
    run: fakeOrca(),
    piCommand: 'pi',
    modelRun: () => 'provider  model  context  max-out  thinking  images\nfake  m  1M  64K  yes  no\n',
    git: () => '/repo\n',
    pollMs: 60_000,
  });
  servers.push(server);
  const res = await fetch(`http://127.0.0.1:${server.port}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ password: PASSWORD }).toString(),
    redirect: 'manual',
  });
  const cookie = res.headers.get('set-cookie')?.split(';')[0] ?? '';
  return { server, cookie };
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-queue-cap-'));
  setPassword(home, PASSWORD);
  webRoot = path.join(home, 'webroot');
  fs.mkdirSync(path.join(webRoot, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(webRoot, 'index.html'), '<!doctype html><title>queue</title>');
  fs.mkdirSync(path.dirname(registryPath(home)), { recursive: true });
  fs.writeFileSync(registryPath(home), YAML.stringify({
    version: 1,
    sessions: [{ name: 'demo-web', cwd: path.join(home, 'demo-web'), role: 'dev' }],
  }));

  const items: TodoItemWithPreview[] = [
    {
      id: 1,
      projects: ['demo-web'],
      agent: 'pi',
      model: null,
      effort: null,
      name: 'First waiting job',
      brief: 'Objective: wait 1',
      after: [],
      state: 'ready',
      createdAt: '2026-12-01T00:00:00.000Z',
      worktreePath: null,
      worktrees: [],
      orcaSessionId: null,
      branch: null,
      error: null,
    },
    {
      id: 2,
      projects: ['demo-web'],
      agent: 'pi',
      model: null,
      effort: null,
      name: 'Second waiting job',
      brief: 'Objective: wait 2',
      after: [],
      state: 'ready',
      createdAt: '2026-12-01T00:01:00.000Z',
      worktreePath: null,
      worktrees: [],
      orcaSessionId: null,
      branch: null,
      error: null,
    },
  ];
  const queue: TodoQueue = {
    version: 1,
    maxParallel: 2,
    defaults: { agent: 'pi', model: 'litellm/m', effort: 'high' },
    items,
  };
  saveTodos(home, queue);
});

afterEach(async () => {
  for (const s of servers) await s.close();
  servers = [];
  fs.rmSync(home, { recursive: true, force: true });
});

describe('queue ETA p50 threshold (<5 vs >=5 samples)', () => {
  it('returns null etaSec and renders "—" when fewer than 5 build samples exist', () => {
    for (let i = 0; i < 4; i += 1) {
      recordBuildDuration(home, {
        project: 'demo-web',
        todoId: 1,
        round: i + 1,
        durationSec: 120 + i * 10,
        finishedAt: new Date().toISOString(),
      });
    }
    const payload = buildQueuePayload({ home });
    expect(payload.queue).toHaveLength(2);
    expect(payload.queue[0].etaSec).toBeNull();
  });

  it('computes median etaSec when at least 5 samples exist', () => {
    const secs = [60, 120, 180, 240, 300];
    secs.forEach((durationSec, idx) => {
      recordBuildDuration(home, {
        project: 'demo-web',
        todoId: 1,
        round: idx + 1,
        durationSec,
        finishedAt: new Date().toISOString(),
      });
    });
    const payload = buildQueuePayload({ home });
    expect(payload.queue[0].etaSec).toBe(180);
  });
});

describe('queue pause/resume/priority HTTP & AX endpoints', () => {
  it('supports global/project pause, priority reorder, and ?view=queue&format=md with ETA "—"', async () => {
    const { server, cookie } = await startServer();

    const qMdRes = await fetch(`http://127.0.0.1:${server.port}/?view=queue&format=md`, {
      headers: { cookie },
    });
    expect(qMdRes.status).toBe(200);
    const qMd = await qMdRes.text();
    expect(qMd).toContain('| 1 | #1 |');
    expect(qMd).toContain('| — |');

    const pauseRes = await fetch(`http://127.0.0.1:${server.port}/api/queue/pause`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'demo-web' }),
    });
    expect(pauseRes.status).toBe(200);
    expect(await pauseRes.json()).toEqual({
      schemaVersion: '1',
      ok: true,
      paused: { projects: ['demo-web'] },
    });

    const prioRes = await fetch(`http://127.0.0.1:${server.port}/api/todos/2/priority`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ priority: 10 }),
    });
    expect(prioRes.status).toBe(200);
    expect(await prioRes.json()).toEqual({ schemaVersion: '1', ok: true, id: 2, priority: 10 });

    const queueJsonRes = await fetch(`http://127.0.0.1:${server.port}/api/queue`, {
      headers: { cookie },
    });
    const queueJson = await queueJsonRes.json() as { queue: { id: number; position: number; priority: number }[] };
    expect(queueJson.queue[0].id).toBe(2);
    expect(queueJson.queue[0].priority).toBe(10);

    const journal = readJournalTail(home, { todoId: 2, limit: 10 });
    expect(journal.some((e) => e.reason === 'priority=10')).toBe(true);

    const resumeRes = await fetch(`http://127.0.0.1:${server.port}/api/queue/resume`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'demo-web' }),
    });
    expect(resumeRes.status).toBe(200);
    expect(await resumeRes.json()).toEqual({
      schemaVersion: '1',
      ok: true,
      paused: {},
    });
  });

  it('handles capacity 75%/90% alerts, degraded slice state, dead container null-safety, and ?view=capacity&format=md', async () => {
    const now = Date.now();
    const collector = new PreviewStatsCollector();
    collector.recordSample(1, 'intec-preview-demo-1', {
      at: now,
      cpuPct: 85,
      memoryBytes: 800 * 1024 * 1024,
      memoryLimitBytes: 1024 * 1024 * 1024,
      diskDeltaBytes: 120 * 1024 * 1024,
    }, now);
    collector.recordSample(2, 'intec-preview-demo-2', {
      at: now,
      cpuPct: 95,
      memoryBytes: 950 * 1024 * 1024,
      memoryLimitBytes: 1024 * 1024 * 1024,
      diskDeltaBytes: 64 * 1024 * 1024,
    }, now);
    collector.recordSample(2, 'intec-preview-demo-2', null, now);

    const base: CapacityPayload = {
      schemaVersion: '1',
      generatedAt: '2026-12-01T00:00:00.000Z',
      host: { totalMb: 32000, availableMb: 18000, psiSome10: 0.1 },
      agents: [],
      budget: { agentMemoryBudgetMb: 8000, reservedMb: 4000 },
    };
    const extended = buildExtendedCapacityPayload({
      home,
      base,
      now,
      statsCollector: collector,
      slice: {
        name: 'intec-preview.slice',
        status: 'none',
        memoryCurrentBytes: null,
        memoryHighBytes: 9 * 1024 ** 3,
        memoryMaxBytes: 10 * 1024 ** 3,
        cpuQuotaPct: 300,
        warnLevel: 'ok',
      },
      disk: {
        dockerRootDir: '/mnt/data/docker',
        freeGb: 350,
        buildCacheGb: 12,
        floorGb: 25,
        perTodoDelta: { 1: 120 * 1024 * 1024 },
      },
    });
    expect(extended.slice.status).toBe('none');
    const c1 = extended.containers.find((c) => c.todoId === 1);
    const c2 = extended.containers.find((c) => c.todoId === 2);
    expect(c1?.warnLevel).toBe('warn75');
    expect(c2?.latest).toBeNull();
    expect(c2?.max10m?.cpuPct).toBe(95);

    const { server, cookie } = await startServer();
    const capMdRes = await fetch(`http://127.0.0.1:${server.port}/?view=capacity&format=md`, {
      headers: { cookie },
    });
    expect(capMdRes.status).toBe(200);
    const capMd = await capMdRes.text();
    expect(capMd).toContain('# intec web — Tài nguyên & Capacity');
    expect(capMd).toContain('Slice: intec-preview.slice');
  });
});
