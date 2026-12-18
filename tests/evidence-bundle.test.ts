import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setPassword } from '../src/dashboard/auth.js';
import { startWebServer, type WebServerHandle } from '../src/dashboard/server.js';
import {
  EVIDENCE_BUNDLE_CHANGED_FILES_LIMIT,
  buildEvidenceBundle,
  evidenceBundlePath,
  evidenceBundleReportPath,
  loadEvidenceBundle,
  persistBundlesForCompleted,
  saveEvidenceBundle,
  tryPersistEvidenceBundle,
} from '../src/evidence-bundle.js';
import type { TodoItemWithPreview } from '../src/preview-lifecycle.js';
import { serializeTodoDetail } from '../src/preview-view.js';
import type { OrcaRun } from '../src/projects.js';
import { registryPath } from '../src/projects.js';
import { buildNotificationText, saveTodos, type TodoQueue } from '../src/todos.js';
import { notifyThreads } from '../src/todos/notify.js';
import YAML from 'yaml';

const PASSWORD = 'intec-evidence-password';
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
  return { server, cookie: res.headers.get('set-cookie')?.split(';')[0] ?? '' };
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-evidence-'));
  setPassword(home, PASSWORD);
  webRoot = path.join(home, 'webroot');
  fs.mkdirSync(path.join(webRoot, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(webRoot, 'index.html'), '<!doctype html><title>evidence</title>');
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

function sampleItem(overrides: Partial<TodoItemWithPreview> = {}): TodoItemWithPreview {
  return {
    id: 7,
    projects: ['demo-web'],
    agent: 'pi',
    model: 'litellm/m',
    effort: 'high',
    name: 'Build evidence bundle',
    brief: 'Objective: generate evidence',
    after: [],
    state: 'done',
    createdAt: '2026-12-01T00:00:00.000Z',
    worktreePath: null,
    worktrees: [],
    orcaSessionId: null,
    branch: 'feat/evidence',
    error: null,
    verify: { state: 'passed', at: '2026-12-01T01:00:00.000Z' },
    preview: {
      phase: 'ready',
      round: 1,
      maxRounds: 3,
      previewUrl: 'https://intec:supersecret@pr-7.preview.local/demo',
      imageDigest: 'sha256:abc123',
      contextDigest: 'ctx:def456',
      counters: { test: 0, lint: 0, ci: 0 },
      lastTest: { sha: 'deadbeef', imageDigest: 'sha256:abc123', verdict: 'pass', at: '2026-12-01T00:55:00.000Z', counted: true },
    },
    ...overrides,
  };
}

describe('EvidenceBundle build, security, caps & persistence', () => {
  it('strips URL credentials, caps changedFiles to 100, enforces 0600 mode, and parses verdict.md', () => {
    const worktree = path.join(home, 'wt-7');
    fs.mkdirSync(path.join(worktree, 'plans', 'reports'), { recursive: true });
    fs.writeFileSync(
      path.join(worktree, 'plans', 'reports', 'verdict.md'),
      [
        'sha: deadbeef',
        'overall: pass',
        '',
        '| id | result | steps | evidence | expected | actual |',
        '| --- | --- | --- | --- | --- | --- |',
        '| AC-1 | PASS | GET /demo | HTTP 200 | 200 | 200 |',
      ].join('\n'),
    );

    const files = Array.from({ length: 150 }, (_, i) => `src/file-${i}.ts`);
    const item = sampleItem({ worktreePath: worktree });
    const bundle = buildEvidenceBundle({ home, item, gitDiffFiles: files, now: Date.UTC(2026, 11, 2, 0, 0, 0) });

    expect(bundle.schemaVersion).toBe('1');
    expect(bundle.previewUrl).toBe('https://pr-7.preview.local/demo');
    expect(bundle.previewUrl).not.toContain('supersecret');
    expect(bundle.changedFiles).toHaveLength(EVIDENCE_BUNDLE_CHANGED_FILES_LIMIT);
    expect(bundle.totalChangedFiles).toBe(150);
    expect(bundle.verifyOutcome.verdictOverall).toBe('pass');
    expect(bundle.verifyOutcome.acSummary).toHaveLength(1);

    const savedPath = saveEvidenceBundle(home, bundle, worktree);
    expect(savedPath).toBe(evidenceBundlePath(home, 7));
    expect(fs.statSync(savedPath).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(evidenceBundleReportPath(worktree, 7))).toBe(true);
  });

  it('persists every done todo, skips one still running, and survives worktree deletion', async () => {
    const wt = path.join(home, 'wt-del');
    fs.mkdirSync(wt, { recursive: true });

    const doneItem = sampleItem({ id: 10, state: 'done', worktreePath: wt });
    const agreedItem = sampleItem({ id: 11, state: 'done', worktreePath: wt });
    const runningItem = sampleItem({ id: 12, state: 'running' });

    const queue: TodoQueue = {
      version: 1,
      maxParallel: 2,
      defaults: { agent: 'pi', model: 'litellm/m', effort: 'high' },
      items: [doneItem, agreedItem, runningItem],
    };
    saveTodos(home, queue);

    persistBundlesForCompleted(home, queue, [10, 11, 12]);
    expect(loadEvidenceBundle(home, 10)).not.toBeNull();
    expect(loadEvidenceBundle(home, 11)?.todoId).toBe(11);
    expect(loadEvidenceBundle(home, 12)).toBeNull();

    // Simulate worktree deletion after merge/cleanup; HTTP JSON + Markdown still include the cached bundle.
    fs.rmSync(wt, { recursive: true, force: true });

    const detail = serializeTodoDetail({ home, item: agreedItem, queue });
    expect(detail.evidenceBundle?.todoId).toBe(11);

    const { server, cookie } = await startServer();
    const jsonRes = await fetch(`http://127.0.0.1:${server.port}/api/todos/11`, { headers: { cookie } });
    expect(jsonRes.status).toBe(200);
    const jsonBody = await jsonRes.json() as { evidenceBundle: { todoId: number; previewUrl: string } | null };
    expect(jsonBody.evidenceBundle?.todoId).toBe(11);
    expect(jsonBody.evidenceBundle?.previewUrl).toBe('https://pr-7.preview.local/demo');

    const mdRes = await fetch(`http://127.0.0.1:${server.port}/api/todos/11.md`, { headers: { cookie } });
    expect(mdRes.status).toBe(200);
    const mdText = await mdRes.text();
    expect(mdText).toContain('## Evidence Bundle (#11)');
    expect(mdText).toContain('sha256:abc123');
    expect(mdText).not.toContain('supersecret');
  });

  it('drops the review summary an older intec stored in a bundle', () => {
    const bundle = buildEvidenceBundle({ item: sampleItem({ id: 30, state: 'done', worktreePath: null }) });
    fs.mkdirSync(path.dirname(evidenceBundlePath(home, 30)), { recursive: true });
    fs.writeFileSync(evidenceBundlePath(home, 30), JSON.stringify({ ...bundle, reviewSummary: { state: 'agreed', rounds: 2 } }));
    const loaded = loadEvidenceBundle(home, 30) as Record<string, unknown> | null;
    expect(loaded?.todoId).toBe(30);
    expect(loaded).not.toHaveProperty('reviewSummary');
  });

  it('appends EvidenceBundle to notify before footer when cached, and keeps bare-done unchanged without a bundle', () => {
    const bareItem = sampleItem({ id: 20, worktreePath: null, verify: undefined, preview: undefined });
    const bareEvent = {
      item: bareItem,
      thread: 'thr-1',
      key: 'done#0',
      line: '#20 (demo-web) xong · nhánh - · không mở worktree',
    };
    const withoutBundle = buildNotificationText([bareEvent], 'custom footer', home);
    expect(withoutBundle).toBe(`[intec todo] ${bareEvent.line}\ncustom footer`);

    // Even if a bare bundle (no diff/preview/verify/review) was persisted, notify keeps bare-done output identical.
    tryPersistEvidenceBundle({ home, item: bareItem, gitDiffFiles: [] });
    const withEmptyBundle = buildNotificationText([bareEvent], 'custom footer', home);
    expect(withEmptyBundle).toBe(`[intec todo] ${bareEvent.line}\ncustom footer`);

    tryPersistEvidenceBundle({ home, item: sampleItem({ id: 21 }), gitDiffFiles: ['a.ts', 'b.ts'] });
    const sentTexts: string[] = [];
    const queue: TodoQueue = {
      version: 1,
      maxParallel: 2,
      defaults: { agent: 'pi', model: 'litellm/m', effort: 'high' },
      items: [sampleItem({ id: 21, notifyThread: 'thr-1', state: 'done' })],
    };
    saveTodos(home, queue);

    notifyThreads(
      home,
      [{
        item: queue.items[0],
        thread: 'thr-1',
        key: 'done#0',
        line: '#21 (demo-web) xong',
      }],
      {
        notify: (_thread, text) => {
          sentTexts.push(text);
          return { ok: true };
        },
      },
      () => {},
      '2026-12-01T02:00:00.000Z',
      'footer prompt here',
    );

    expect(sentTexts).toHaveLength(1);
    const msg = sentTexts[0];
    expect(msg).toContain('evidence: changed 2 file(s)');
    expect(msg).toContain('preview: https://pr-7.preview.local/demo');
    expect(msg).not.toContain('supersecret');
    expect(msg.indexOf('evidence: changed 2 file(s)')).toBeLessThan(msg.indexOf('footer prompt here'));
  });
});
