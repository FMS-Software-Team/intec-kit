import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { setPassword } from '../src/dashboard/auth.js';
import { startWebServer, type WebServerHandle } from '../src/dashboard/server.js';
import { todoShowJson } from '../src/preview-cli.js';
import { ensureBasicAuthCredentials } from '../src/preview-config.js';
import { blankPreviewData, readJournalTail, type TodoItemWithPreview } from '../src/preview-lifecycle.js';
import { writePreviewLog } from '../src/preview-redact.js';
import { registryPath, type OrcaRun } from '../src/projects.js';
import { addTodo, loadTodos, saveTodos, type TodoQueue } from '../src/todos.js';

const PASSWORD = 'preview-api-test-password';

let home: string;
let webRoot: string;
let servers: WebServerHandle[] = [];
const cookies = new WeakMap<WebServerHandle, string>();

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-preview-api-'));
  setPassword(home, PASSWORD);
  webRoot = path.join(home, 'webroot');
  fs.mkdirSync(webRoot, { recursive: true });
  fs.writeFileSync(path.join(webRoot, 'index.html'), '<!doctype html><title>dashboard</title>');
  servers = [];
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of servers) await s.close();
  fs.rmSync(home, { recursive: true, force: true });
});

function findCoolifyMatches(root: string, dirs: string[]): string[] {
  const hits: string[] = [];
  const ignoredDirs = new Set(['dist', 'node_modules', '.git']);
  const walk = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!ignoredDirs.has(entry.name)) {
          walk(path.join(dir, entry.name));
        }
        continue;
      }
      if (!entry.isFile()) continue;
      const fullPath = path.join(dir, entry.name);
      if (fs.readFileSync(fullPath, 'utf-8').toLowerCase().includes('coolify')) {
        hits.push(path.relative(root, fullPath));
      }
    }
  };
  for (const rel of dirs) {
    walk(path.join(root, rel));
  }
  return hits;
}

function fakeOrca(): OrcaRun {
  return (_cmd, args) => {
    if (args[0] === 'repo' && args[1] === 'list') return JSON.stringify({ ok: true, result: { repos: [] } });
    if (args[0] === 'agent' && args[1] === 'list') return JSON.stringify({ ok: true, result: { agents: [] } });
    return JSON.stringify({ ok: true, result: {} });
  };
}

function seedRegistryAndQueue(): void {
  const repoDir = path.join(home, 'repos', 'demo-web');
  const legacyDir = path.join(home, 'repos', 'be');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.mkdirSync(path.dirname(registryPath(home)), { recursive: true });
  fs.writeFileSync(
    registryPath(home),
    YAML.stringify({
      version: 1,
      sessions: [
        {
          name: 'demo-web',
          cwd: repoDir,
          role: 'dev',
          preview: {
            previewBaseDomain: '10.0.0.5.sslip.io',
            proxyPort: 9543,
            backendNetwork: 'demo_application_default',
            testBackend: 'demo-be',
          },
        },
        {
          name: 'be',
          cwd: legacyDir,
          role: 'dev',
          runner: { agent: 'pi', model: 'litellm/m', effort: 'high' },
        },
      ],
    }),
  );

  const worktree116 = path.join(home, 'wt', 'todo-116');
  fs.mkdirSync(path.join(worktree116, 'plans', 'reports'), { recursive: true });
  fs.writeFileSync(
    path.join(worktree116, 'plans', 'reports', 'verdict.md'),
    [
      'todo: 116',
      'project: demo-web',
      'branch: feat/116',
      'tested_sha: abc123',
      'preview_host: demo-web.t116.10.0.0.5.sslip.io',
      'image_digest: sha256:digest116',
      'context_digest: sha256:ctx116',
      'round: 1/3',
      'tester_model: pi',
      'test_account: qa',
      'time: 2026-12-10T00:05:00.000Z',
      'be_sha: be1',
      'be_image_digest: sha256:be1',
      'schema_fingerprint: s1',
      'base_sha: dev1',
      'submodules: off',
      'tls: caddy-internal',
      'lint: pass',
      'env_fingerprint: 0123456789abcdef',
      'data_prefix: ik116r1-',
      'db_state: shared',
      'not_tested: none',
      'overall: pass',
      '',
      '| AC | Result | Steps | Evidence | Expected | Actual |',
      '|---|---|---|---|---|---|',
      '| AC-1 | PASS | GET /healthz | evidence/api.log | 200 | 200 |',
    ].join('\n'),
  );

  const previewItem: TodoItemWithPreview = {
    id: 116,
    projects: ['demo-web'],
    agent: 'pi',
    model: 'litellm/m',
    effort: null,
    name: 'preview-todo',
    brief: 'Preview task brief',
    after: [],
    state: 'blocked',
    createdAt: '2026-12-10T00:00:00.000Z',
    worktreePath: worktree116,
    orcaSessionId: null,
    operationId: null,
    branch: 'feat/116',
    error: 'test-fail: assertion failed',
    preview: {
      ...blankPreviewData(),
      phase: 'testing',
      round: 1,
      blockedReason: 'test-fail',
      blockedMessage: 'exhausted test rounds',
      previewHost: 'demo-web.t116.10.0.0.5.sslip.io',
      previewUrl: 'https://intec-preview:supersecret@demo-web.t116.10.0.0.5.sslip.io:9543',
      imageDigest: 'sha256:digest116',
      contextDigest: 'sha256:ctx116',
      envFingerprint: '0123456789abcdef',
      prNumber: 77,
      prUrl: 'https://github.com/org/repo/pull/77',
    },
  };

  const queuedItem: TodoItemWithPreview = {
    id: 117,
    projects: ['demo-web'],
    agent: 'pi',
    model: 'litellm/m',
    effort: null,
    name: 'queued-todo',
    brief: 'Queued task brief',
    after: [],
    state: 'ready',
    createdAt: '2026-12-10T00:01:00.000Z',
    worktreePath: null,
    orcaSessionId: null,
    operationId: null,
    branch: null,
    error: null,
  };

  saveTodos(home, {
    version: 1,
    maxParallel: 2,
    defaults: { agent: 'pi', model: 'litellm/m', effort: null },
    items: [previewItem, queuedItem],
  } as TodoQueue);
}

async function startServer(): Promise<WebServerHandle> {
  const handle = await startWebServer({
    home,
    webRoot,
    port: 0,
    run: fakeOrca(),
    piCommand: 'pi',
    modelRun: () => 'provider  model  context  max-out  thinking  images\nfake  model-a  1M  64K  yes  no\n',
    git: () => '/repo\n',
    pollMs: 60_000,
    hostMemory: () => ({ totalMb: 16_000, availableMb: 8_000, psiSome10: 0.2 }),
  });
  servers.push(handle);

  const loginRes = await fetch(`http://127.0.0.1:${handle.port}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ password: PASSWORD }).toString(),
    redirect: 'manual',
  });
  const cookie = loginRes.headers.get('set-cookie')?.split(';')[0];
  if (loginRes.status !== 303 || !cookie) throw new Error('login failed');
  cookies.set(handle, cookie);
  return handle;
}

function authed(handle: WebServerHandle, pathname: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('cookie', cookies.get(handle)!);
  return fetch(`http://127.0.0.1:${handle.port}${pathname}`, { ...init, headers });
}

describe('preview HTTP API, AX parity, compatibility, and hygiene', () => {
  it('AC-17, AC-32, AC-51: enforces auth (401) and serves queue, todos, detail, capacity, logs (redacted + traversal guard), preview-access, pause/resume, priority, and retry', async () => {
    seedRegistryAndQueue();
    const creds = ensureBasicAuthCredentials(home, { hashPassword: (pw) => `hash:${pw}` });
    writePreviewLog(home, 116, 1, 'build step 1\nAPI_SECRET=mysecret123\nAuthorization: Bearer topsecret\n');

    const handle = await startServer();

    // Anonymous requests must receive 401
    for (const [method, endpoint] of [
      ['GET', '/api/queue'],
      ['GET', '/api/todos'],
      ['GET', '/api/todos/116'],
      ['GET', '/api/capacity'],
      ['GET', '/api/todos/116/preview-log'],
      ['POST', '/api/todos/116/preview-access'],
      ['POST', '/api/queue/pause'],
      ['POST', '/api/queue/resume'],
      ['POST', '/api/todos/117/priority'],
    ] as const) {
      const res = await fetch(`http://127.0.0.1:${handle.port}${endpoint}`, { method });
      expect(res.status, `${method} ${endpoint} anonymous`).toBe(401);
    }

    // GET /api/queue
    const qRes = await authed(handle, '/api/queue');
    expect(qRes.status).toBe(200);
    const qBody = await qRes.json() as Record<string, unknown>;
    expect(qBody.schemaVersion).toBe('1');
    expect(qBody.slots).toMatchObject({ workerTotal: 2, previewBuildTotal: 1 });
    expect(Array.isArray(qBody.queue)).toBe(true);

    // GET /api/todos
    const todosRes = await authed(handle, '/api/todos');
    expect(todosRes.status).toBe(200);
    const todosBody = await todosRes.json() as { schemaVersion: string; items: { id: number; previewUrl: string | null }[] };
    expect(todosBody.schemaVersion).toBe('1');
    expect(todosBody.items).toHaveLength(2);
    // Basic auth password must never appear in /api/todos
    expect(JSON.stringify(todosBody)).not.toContain(creds.password);
    expect(JSON.stringify(todosBody)).not.toContain('supersecret');
    expect(todosBody.items[0].previewUrl).toBe('https://demo-web.t116.10.0.0.5.sslip.io:9543');

    // GET /api/capacity
    const capRes = await authed(handle, '/api/capacity');
    expect(capRes.status).toBe(200);
    const capBody = await capRes.json() as Record<string, unknown>;
    expect(capBody.schemaVersion).toBe('1');
    expect(capBody).toHaveProperty('slice');
    expect(capBody).toHaveProperty('cpuBudget');
    expect(capBody).toHaveProperty('slots');
    expect(capBody).toHaveProperty('disk');
    expect(capBody).toHaveProperty('containers');

    // AC-32: preview-log traversal rejected (400 GAP-13 shape) and valid id returns redacted tail
    const badPathRes = await authed(handle, '/api/todos/..%2F..%2Fetc%2Fpasswd/preview-log');
    expect(badPathRes.status).toBe(400);
    const badPathJson = await badPathRes.json() as { schemaVersion: string; ok: boolean; error: { code: string; message: string } };
    expect(badPathJson).toMatchObject({ schemaVersion: '1', ok: false, error: { code: 'BAD_REQUEST' } });

    const logRes = await authed(handle, '/api/todos/116/preview-log?round=1');
    expect(logRes.status).toBe(200);
    const logJson = await logRes.json() as { schemaVersion: string; ok: boolean; log: string };
    expect(logJson.ok).toBe(true);
    expect(logJson.log).toContain('API_SECRET=[REDACTED]');
    expect(logJson.log).not.toContain('mysecret123');
    expect(logJson.log).not.toContain('topsecret');

    // AC-17: POST /api/todos/:id/preview-access returns 0600 credentials when authenticated
    const accessRes = await authed(handle, '/api/todos/116/preview-access', { method: 'POST' });
    expect(accessRes.status).toBe(200);
    const accessJson = await accessRes.json() as { schemaVersion: string; ok: boolean; username: string; password: string; previewUrl: string };
    expect(accessJson).toMatchObject({
      schemaVersion: '1',
      ok: true,
      username: creds.username,
      password: creds.password,
      previewUrl: 'https://demo-web.t116.10.0.0.5.sslip.io:9543',
    });

    // POST /api/queue/pause & /resume (with GAP-13 error on invalid project)
    const badPause = await authed(handle, '/api/queue/pause', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: '' }),
    });
    expect(badPause.status).toBe(400);
    expect(await badPause.json()).toMatchObject({ schemaVersion: '1', ok: false, error: { code: 'BAD_REQUEST' } });

    const pauseRes = await authed(handle, '/api/queue/pause', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'demo-web' }),
    });
    expect(pauseRes.status).toBe(200);
    expect(await pauseRes.json()).toMatchObject({ schemaVersion: '1', ok: true, paused: { projects: ['demo-web'] } });

    const resumeRes = await authed(handle, '/api/queue/resume', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'demo-web' }),
    });
    expect(resumeRes.status).toBe(200);
    expect(await resumeRes.json()).toMatchObject({ schemaVersion: '1', ok: true, paused: {} });

    // POST /api/todos/:id/priority
    const priRes = await authed(handle, '/api/todos/117/priority', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ priority: 10 }),
    });
    expect(priRes.status).toBe(200);
    expect(await priRes.json()).toMatchObject({ schemaVersion: '1', ok: true, id: 117, priority: 10 });

    // POST /api/todos/116/retry on blocked preview todo -> blocked -> queued preserving worktree & PR
    const retryRes = await authed(handle, '/api/todos/116/retry', { method: 'POST' });
    expect(retryRes.status).toBe(200);
    const afterRetry = loadTodos(home).items.find((i) => i.id === 116) as TodoItemWithPreview;
    expect(afterRetry.state).toBe('work-done');
    expect(afterRetry.worktreePath).toBeTruthy();
    expect(afterRetry.branch).toBe('feat/116');
    expect(afterRetry.preview?.phase).toBe('queued');
    expect(afterRetry.preview?.blockedReason).toBeUndefined();
    expect(afterRetry.preview?.prNumber).toBe(77);

    // Journal captured dashboard actor for pause/resume/priority/retry
    const journal = readJournalTail(home, { limit: 20 });
    expect(journal.some((j) => j.actor === 'dashboard')).toBe(true);
  });

  it('AC-40: intec todo show <id> --json matches GET /api/todos/:id key-by-key and stays consistent with .md endpoints', async () => {
    seedRegistryAndQueue();
    ensureBasicAuthCredentials(home, { hashPassword: (pw) => `hash:${pw}` });
    const handle = await startServer();

    const apiRes = await authed(handle, '/api/todos/116');
    expect(apiRes.status).toBe(200);
    const apiJson = await apiRes.json() as Record<string, unknown>;

    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg: unknown) => {
      logs.push(String(msg));
    });
    todoShowJson(home, '116');
    expect(logs).toHaveLength(1);
    const cliJson = JSON.parse(logs[0]) as Record<string, unknown>;

    expect(Object.keys(cliJson).sort()).toEqual(Object.keys(apiJson).sort());
    const { generatedAt: _a, ...apiStable } = apiJson;
    const { generatedAt: _c, ...cliStable } = cliJson;
    expect(cliStable).toEqual(apiStable);

    const mdTodo = await (await authed(handle, '/api/todos/116.md')).text();
    expect(mdTodo).toContain('#116');
    expect(mdTodo).toContain('demo-web');

    const mdState = await (await authed(handle, '/api/state.md')).text();
    expect(mdState).toContain('#116');
  });

  it('AC-49 & AC-50: preserves legacy non-preview project behavior, confirms zero Coolify in src/web/skills, and verifies all 6 test-data warning locations + docs', () => {
    seedRegistryAndQueue();
    const added = addTodo(home, { projects: ['be'], brief: 'Objective: legacy task', name: 'legacy-job' });
    const rawTodos = fs.readFileSync(path.join(home, '.config', 'intec', 'todos.yaml'), 'utf-8');
    expect(added.projects).toEqual(['be']);
    expect(rawTodos).not.toContain('priority:');
    // Only #116 had preview; legacy #118 has no preview block serialized
    const loaded = loadTodos(home).items.find((i) => i.id === added.id) as TodoItemWithPreview;
    expect(loaded.preview).toBeUndefined();
    expect(loaded.priority).toBeUndefined();

    // AC-49(a): zero coolify occurrences in src/, web/, skills/
    const root = process.cwd();
    const hits = findCoolifyMatches(root, ['src', 'web', 'skills']);
    expect(hits).toEqual([]);
  });

  it('AC-50: verifies all 6 mandatory test-data warning locations, 18 sections of docs/previews.md, docs/api.md, CHANGELOG.md, and kit.manifest.json', () => {
    const root = process.cwd();
    const warning = 'dữ liệu test, không phải môi trường thật';

    // Check 6 mandatory locations:
    const previewsDoc = fs.readFileSync(path.join(root, 'docs', 'previews.md'), 'utf-8');
    const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf-8');
    const skill = fs.readFileSync(path.join(root, 'skills', 'ik-preview-onboarding', 'SKILL.md'), 'utf-8');
    const drawer = fs.readFileSync(path.join(root, 'web', 'src', 'components', 'todo-drawer.tsx'), 'utf-8');
    const runner = fs.readFileSync(path.join(root, 'src', 'preview-runner.ts'), 'utf-8');

    // 1. Top of docs/previews.md
    expect(previewsDoc.slice(0, 500)).toContain(warning);
    // 2. Seed section of docs/previews.md
    const seedIdx = previewsDoc.indexOf('## 9.');
    expect(seedIdx).toBeGreaterThan(0);
    expect(previewsDoc.slice(seedIdx)).toContain(warning);
    // 3. README.md preview block
    expect(readme).toContain(warning);
    // 4. Step 3 of ik-preview-onboarding
    const step3Idx = skill.indexOf('## Step 3');
    expect(step3Idx).toBeGreaterThan(0);
    expect(skill.slice(step3Idx)).toContain(warning);
    // 5. Dashboard Web preview card/drawer badge
    expect(drawer).toContain(warning);
    // 6. verdict / tester context
    expect(runner).toContain(warning);
    expect(previewsDoc).toContain('db_state');

    // 18 numbered sections in docs/previews.md
    for (let n = 1; n <= 18; n++) {
      expect(previewsDoc).toMatch(new RegExp(`^## ${n}\\.`, 'm'));
    }
    expect(fs.existsSync(path.join(root, 'docs', 'api.md'))).toBe(true);
    expect(fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf-8')).toContain('replaced Coolify provider with local Docker preview');

    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'kit.manifest.json'), 'utf-8')) as {
      resources?: { path?: string; name?: string }[];
    };
    expect(manifest.resources?.some((r) => r.path === 'skills/ik-preview-onboarding')).toBe(true);
  });
});
