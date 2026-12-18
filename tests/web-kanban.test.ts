import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { setPassword } from '../src/dashboard/auth.js';
import { startWebServer, type WebServerHandle } from '../src/dashboard/server.js';
import type { OrcaRun } from '../src/projects.js';
import { registryPath } from '../src/projects.js';
import { saveTodos, type TodoQueue } from '../src/todos.js';
import type { TodoItemWithPreview } from '../src/preview-lifecycle.js';
import {
  formatBytesMb,
  formatEtaDuration,
  formatPhaseDuration,
  KANBAN_COLUMNS,
  kanbanColumnOf,
  projectTodoPreviewState,
  queueWaitBadge,
  resourceWarningLevel,
  stripUrlCredentials,
} from '../web/src/lib/kanban.js';
import { buildUrlSearch, readUrlState } from '../web/src/lib/url-state.js';
import type { TodoView } from '../web/src/lib/types.js';

const PASSWORD = 'intec-kanban-password';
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
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-kanban-'));
  setPassword(home, PASSWORD);
  webRoot = path.join(home, 'webroot');
  fs.mkdirSync(path.join(webRoot, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(webRoot, 'index.html'), '<!doctype html><title>kanban</title>');
  fs.mkdirSync(path.dirname(registryPath(home)), { recursive: true });
  fs.writeFileSync(registryPath(home), YAML.stringify({
    version: 1,
    sessions: [{ name: 'demo-web', cwd: path.join(home, 'demo-web'), role: 'dev' }],
  }));
});

afterEach(async () => {
  for (const s of servers) await s.close();
  servers = [];
  fs.rmSync(home, { recursive: true, force: true });
});

describe('web kanban helpers & URL state', () => {
  it('exposes the 7 active columns and maps all 13 states', () => {
    expect(KANBAN_COLUMNS).toEqual([
      'Queue',
      'Running',
      'Build/Test',
      'Fixing',
      'Review',
      'Ready',
      'Blocked',
    ]);
    expect(kanbanColumnOf('queued')).toBe('Queue');
    expect(kanbanColumnOf('running')).toBe('Running');
    expect(kanbanColumnOf('linting')).toBe('Running');
    expect(kanbanColumnOf('building')).toBe('Build/Test');
    expect(kanbanColumnOf('starting')).toBe('Build/Test');
    expect(kanbanColumnOf('testing')).toBe('Build/Test');
    expect(kanbanColumnOf('fixing')).toBe('Fixing');
    expect(kanbanColumnOf('reviewing')).toBe('Review');
    expect(kanbanColumnOf('pr_open')).toBe('Review');
    expect(kanbanColumnOf('ready')).toBe('Ready');
    expect(kanbanColumnOf('blocked')).toBe('Blocked');
    expect(kanbanColumnOf('merged')).toBe('Archived');
    expect(kanbanColumnOf('cancelled')).toBe('Archived');
  });

  it('places a todo by queue state and preview phase only, never by a leftover review block', () => {
    const base = { id: 1, state: 'done', preview: undefined } as unknown as TodoView;
    expect(projectTodoPreviewState(base)).toBe('ready');
    // An older queue file may still carry the removed review block; it must not pull the card into Review.
    const legacy = { ...base, review: { state: 'running', round: 1, attempt: 1, messages: [] } } as unknown as TodoView;
    expect(projectTodoPreviewState(legacy)).toBe('ready');
    const running = { ...legacy, state: 'running' } as unknown as TodoView;
    expect(projectTodoPreviewState(running)).toBe('running');
    const reviewing = { ...base, state: 'running', preview: { phase: 'reviewing' } } as unknown as TodoView;
    expect(projectTodoPreviewState(reviewing)).toBe('reviewing');
  });

  it('strips embedded credentials from preview URLs and formats badges/thresholds', () => {
    expect(stripUrlCredentials('https://alice:super-secret@pr-12.preview.local/demo')).toBe('https://pr-12.preview.local/demo');
    expect(queueWaitBadge('worker-slot')).toBe('chờ worker slot');
    expect(queueWaitBadge('build-slot')).toBe('chờ build slot');
    expect(resourceWarningLevel(0.74)).toBe('ok');
    expect(resourceWarningLevel(0.75)).toBe('warn75');
    expect(resourceWarningLevel(0.9)).toBe('warn90');
    expect(formatPhaseDuration(4500)).toBe('5s');
    expect(formatEtaDuration(null)).toBe('—');
    expect(formatEtaDuration(90)).toBe('1p 30s');
    expect(formatBytesMb(null)).toBe('n/a');
    expect(formatBytesMb(512 * 1024 * 1024)).toBe('512 MB');
  });

  it('parses and serializes ?view=kanban without changing default ?view=todos mode', () => {
    const k = readUrlState('?view=kanban&project=demo-web');
    expect(k.view).toBe('todos');
    expect(k.mode).toBe('kanban');
    expect(k.project).toBe('demo-web');
    expect(buildUrlSearch(k)).toBe('?view=kanban&project=demo-web');

    const t = readUrlState('?view=todos');
    expect(t.view).toBe('todos');
    expect(t.mode).toBe('table');
    expect(buildUrlSearch(t)).toBe('?view=todos');
  });
});

describe('kanban server endpoints (/api/todos & /?view=kanban&format=md)', () => {
  it('never leaks basicAuthPassword and renders shared test data badge and 7 columns', async () => {
    const secret = 'ULTRA_SECRET_DO_NOT_LEAK_123';
    const item1: TodoItemWithPreview = {
      id: 1,
      projects: ['demo-web'],
      agent: 'pi',
      model: 'litellm/m',
      effort: 'high',
      name: 'Preview Ready Job',
      brief: 'Objective: preview ready',
      after: [],
      state: 'done',
      createdAt: '2026-12-01T00:00:00.000Z',
      worktreePath: null,
      worktrees: [],
      orcaSessionId: null,
      branch: 'feat/1',
      error: null,
      preview: {
        phase: 'ready',
        round: 1,
        maxRounds: 3,
        previewUrl: `https://intec:${secret}@pr-1.preview.local/demo`,
        basicAuthUser: 'intec',
        dbState: 'shared',
        counters: { testFails: 0, fixLoops: 1, reviewFails: 0 },
      },
    };
    const item2: TodoItemWithPreview = {
      id: 2,
      projects: ['demo-web'],
      agent: 'pi',
      model: null,
      effort: null,
      name: 'Blocked Job',
      brief: 'Objective: blocked',
      after: [],
      state: 'blocked',
      createdAt: '2026-12-01T00:01:00.000Z',
      worktreePath: null,
      worktrees: [],
      orcaSessionId: null,
      branch: 'feat/2',
      error: 'lint failed',
      preview: {
        phase: 'blocked',
        round: 0,
        maxRounds: 3,
        blockedReason: 'lint',
        blockedMessage: 'eslint failed',
        counters: { testFails: 0, fixLoops: 0, reviewFails: 0 },
      },
    };
    const queue: TodoQueue = {
      version: 1,
      maxParallel: 2,
      defaults: { agent: 'pi', model: 'litellm/m', effort: 'high' },
      items: [item1, item2],
    };
    saveTodos(home, queue);

    const { server, cookie } = await startServer();

    const jsonRes = await fetch(`http://127.0.0.1:${server.port}/api/todos`, {
      headers: { cookie },
    });
    expect(jsonRes.status).toBe(200);
    const jsonText = await jsonRes.text();
    expect(jsonText).not.toContain(secret);
    const jsonBody = JSON.parse(jsonText) as { schemaVersion: string; items: { id: number; kanbanColumn: string; basicAuthUser: string | null; previewUrl: string | null }[] };
    expect(jsonBody.schemaVersion).toBe('1');
    expect(jsonBody.items.find((i) => i.id === 1)?.kanbanColumn).toBe('Ready');
    expect(jsonBody.items.find((i) => i.id === 1)?.basicAuthUser).toBe('intec-preview');
    expect(jsonBody.items.find((i) => i.id === 1)?.previewUrl).toBe('https://pr-1.preview.local/demo');
    expect(jsonBody.items.find((i) => i.id === 2)?.kanbanColumn).toBe('Blocked');

    const mdRes = await fetch(`http://127.0.0.1:${server.port}/?view=kanban&format=md`, {
      headers: { cookie },
    });
    expect(mdRes.status).toBe(200);
    const mdText = await mdRes.text();
    expect(mdText).not.toContain(secret);
    expect(mdText).toContain('## Queue');
    expect(mdText).toContain('## Ready (1)');
    expect(mdText).toContain('## Blocked (1)');
    expect(mdText).toContain('dữ liệu test, không phải môi trường thật');
  });
});
