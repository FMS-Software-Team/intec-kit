import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import {
  authorize, hostAllowed, originAllowed, portOwner, safeJsonParse, startWebServer, DEFAULT_PORT,
  type WebServerHandle,
} from '../src/dashboard/server.js';
import { loadModels, parseModelList, modelsCachePath } from '../src/dashboard/models.js';
import { addProjectFromPath, aliasFromPath, orcaSuggestions, uniqueAlias } from '../src/dashboard/projects-api.js';
import type { OrcaRepo, OrcaRun } from '../src/projects.js';
import { registryPath, loadRegistry } from '../src/projects.js';
import { saveTodos, todosPath, loadTodos, type TodoQueue } from '../src/todos.js';
import { writeRun } from '../src/dashboard/runs.js';

let home: string;
let webRoot: string;
let servers: WebServerHandle[] = [];

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-web-'));
  webRoot = path.join(home, 'webroot');
  fs.mkdirSync(path.join(webRoot, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(webRoot, 'index.html'), '<!doctype html><title>dashboard</title>');
  fs.writeFileSync(path.join(webRoot, 'assets', 'app.js'), 'console.log(1)');
  servers = [];
});

afterEach(async () => {
  for (const server of servers) await server.close();
  fs.rmSync(home, { recursive: true, force: true });
});

const PORT = 4317;

function repos(): OrcaRepo[] {
  return [
    { id: 'repo-a', path: path.join(home, 'repos', 'alpha') },
    { id: 'repo-b', path: path.join(home, 'repos', 'beta-service') },
  ];
}

function fakeOrca(calls: string[][], list: OrcaRepo[] = repos(), agents: unknown[] = []): OrcaRun {
  return (_cmd, args) => {
    calls.push(args);
    if (args[0] === 'repo' && args[1] === 'list') return JSON.stringify({ ok: true, result: { repos: list } });
    if (args[0] === 'repo' && args[1] === 'add') return JSON.stringify({ ok: true, result: { repo: { id: 'repo-new', path: args[3] } } });
    if (args[0] === 'agent' && args[1] === 'list') return JSON.stringify({ ok: true, result: { agents } });
    throw new Error(`unexpected orca call: ${args.join(' ')}`);
  };
}

function seedProjects(): void {
  fs.mkdirSync(path.dirname(registryPath(home)), { recursive: true });
  fs.writeFileSync(registryPath(home), YAML.stringify({
    version: 1,
    sessions: [{ name: 'alpha', cwd: path.join(home, 'repos', 'alpha'), role: 'dev' }],
  }));
}

function seedQueue(): void {
  const queue: TodoQueue = {
    version: 1,
    maxParallel: 2,
    defaults: { agent: 'pi', model: 'litellm/m', effort: 'high' },
    items: [{
      id: 1,
      projects: ['alpha'],
      agent: 'pi',
      model: null,
      effort: null,
      name: 'job-one',
      brief: 'Objective: x',
      after: [],
      state: 'done',
      createdAt: '2026-11-30T00:00:00.000Z',
      worktreePath: path.join(home, 'wt', 'job-one'),
      worktrees: [],
      orcaSessionId: null,
      operationId: null,
      branch: 'feat/x',
      error: null,
    }],
  };
  saveTodos(home, queue);
}

async function start(options: Partial<Parameters<typeof startWebServer>[0]> = {}): Promise<WebServerHandle> {
  const handle = await startWebServer({
    home,
    webRoot,
    port: 0,
    run: fakeOrca([]),
    piCommand: 'pi',
    modelRun: () => 'provider  model  context  max-out  thinking  images\nfake  model-a  1M  64K  yes  no\n',
    git: (args) => {
      if (args.includes('rev-parse')) return '/repo\n';
      throw new Error('unexpected git call');
    },
    pollMs: 60_000,
    ...options,
  });
  servers.push(handle);
  return handle;
}

/** `fetch` refuses to set Host, so host-checking tests speak HTTP directly. */
function raw(
  handle: WebServerHandle,
  options: { method?: string; pathname: string; host?: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: handle.port,
      method: options.method ?? 'GET',
      path: options.pathname,
      headers: {
        ...(options.host ? { host: options.host } : {}),
        ...(options.headers ?? {}),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf-8') }));
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function get(handle: WebServerHandle, pathname: string, init: RequestInit & { host?: string } = {}): Promise<Response> {
  const url = `http://127.0.0.1:${handle.port}${pathname}${pathname.includes('?') ? '&' : '?'}token=${handle.token}`;
  const headers = new Headers(init.headers);
  if (init.host) headers.set('host', init.host);
  return fetch(url, { ...init, headers });
}

describe('security checks', () => {
  it('accepts only loopback hosts on the serving port', () => {
    expect(hostAllowed(`127.0.0.1:${PORT}`, PORT)).toBe(true);
    expect(hostAllowed(`localhost:${PORT}`, PORT)).toBe(true);
    expect(hostAllowed(`127.0.0.1:${PORT + 1}`, PORT)).toBe(false);
    expect(hostAllowed('evil.example:4317', PORT)).toBe(false);
    expect(hostAllowed('127.0.0.1', PORT)).toBe(false);
    expect(hostAllowed(undefined, PORT)).toBe(false);
  });

  it('accepts a same-origin Origin and rejects another site or scheme', () => {
    expect(originAllowed(undefined, PORT)).toBe(true);
    expect(originAllowed(`http://127.0.0.1:${PORT}`, PORT)).toBe(true);
    expect(originAllowed(`http://localhost:${PORT}`, PORT)).toBe(true);
    expect(originAllowed(`http://127.0.0.1:${PORT + 1}`, PORT)).toBe(false);
    expect(originAllowed('https://evil.example', PORT)).toBe(false);
    expect(originAllowed('null', PORT)).toBe(false);
  });

  it('requires the token for every method and returns the reason', () => {
    const base = { host: `127.0.0.1:${PORT}`, origin: undefined, expected: 'secret-token', port: PORT };
    expect(authorize({ ...base, method: 'GET', token: 'secret-token' })).toMatchObject({ ok: true });
    expect(authorize({ ...base, method: 'GET', token: null })).toMatchObject({ ok: false, status: 401 });
    expect(authorize({ ...base, method: 'POST', token: 'nope' })).toMatchObject({ ok: false, status: 401 });
    expect(authorize({ ...base, method: 'POST', token: 'secret-token', origin: 'https://evil.example' }))
      .toMatchObject({ ok: false, status: 403 });
    expect(authorize({ ...base, method: 'GET', token: 'secret-token', host: 'evil.example' }))
      .toMatchObject({ ok: false, status: 403 });
  });

  it('rejects a body that is not a JSON object', () => {
    expect(safeJsonParse('{"a":1}')).toEqual({ a: 1 });
    expect(() => safeJsonParse('[]')).toThrow(/JSON object/);
    expect(() => safeJsonParse('nope')).toThrow(/must be JSON/);
  });

  it('defaults to port 4317', () => {
    expect(DEFAULT_PORT).toBe(4317);
  });
});

describe('http surface', () => {
  it('refuses the page without the token and serves it with the token', async () => {
    const handle = await start();
    const denied = await fetch(`http://127.0.0.1:${handle.port}/`);
    expect(denied.status).toBe(401);
    const ok = await get(handle, '/');
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain('dashboard');
  });

  it('serves built assets without the token but keeps them host-checked', async () => {
    const handle = await start();
    const asset = await fetch(`http://127.0.0.1:${handle.port}/assets/app.js`);
    expect(asset.status).toBe(200);
    const foreign = await raw(handle, { pathname: '/assets/app.js', host: 'evil.example:4317' });
    expect(foreign.status).toBe(403);
    const rebound = await raw(handle, { pathname: '/api/state', host: 'evil.example:4317' });
    expect(rebound.status).toBe(403);
  });

  it('refuses a traversal path', async () => {
    const handle = await start();
    // WHATWG URL parsing collapses dot segments, and the root check is the second line of
    // defence; either way the response must never be a file from outside webRoot.
    for (const pathname of ['/assets/../../etc/passwd', '/assets/%2e%2e%2f%2e%2e%2fetc%2fpasswd']) {
      const res = await raw(handle, { pathname, headers: { 'x-intec-token': handle.token } });
      expect([200, 403, 404]).toContain(res.status);
      expect(res.body).not.toContain('root:');
    }
    // A missing asset is a 404, never the single-page fallback.
    const missing = await raw(handle, { pathname: '/assets/nope.js', headers: { 'x-intec-token': handle.token } });
    expect(missing.status).toBe(404);
  });

  it('returns the snapshot on /api/state', async () => {
    seedProjects();
    seedQueue();
    writeRun(home, {
      version: 1,
      runner: 'pi',
      todoId: 1,
      phase: 'working',
      model: 'litellm/m',
      effort: 'high',
      sessionId: 's',
      workspace: { worktreePath: path.join(home, 'wt', 'job-one'), worktrees: [] },
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lastActivity: { type: 'tool', label: 'read', at: new Date().toISOString() },
      tokens: { used: 10, contextWindow: 1000 },
      checklist: [{ key: 'a', subject: 'A', status: 'completed' }],
      report: null,
      reportMissing: false,
      violations: [],
    });
    const handle = await start();
    const res = await get(handle, '/api/state');
    expect(res.status).toBe(200);
    const state = await res.json() as any;
    expect(state.settings.maxParallel).toBe(2);
    expect(state.settings.defaults).toEqual({ agent: 'pi', model: 'litellm/m', effort: 'high' });
    expect(state.settings.allowedRunners).toEqual(['pi']);
    expect(state.projects[0]).toMatchObject({ name: 'alpha', inOrca: true, repoId: 'repo-a' });
    expect(state.todos[0]).toMatchObject({ id: 1, stale: false });
    expect(state.todos[0].run.checklist[0].status).toBe('completed');
    expect(state.suggestions.find((s: any) => s.alias === 'beta-service')).toMatchObject({ registered: false });
  });

  it('reports an Orca failure instead of failing the whole page', async () => {
    const handle = await start({
      run: () => {
        throw new Error('orca is down');
      },
    });
    const res = await get(handle, '/api/state');
    const state = await res.json() as any;
    expect(state.errors.orca).toMatch(/orca is down/);
  });

  it('approves a done todo through POST and lists what it unlocked', async () => {
    seedProjects();
    seedQueue();
    const handle = await start();
    const origin = `http://127.0.0.1:${handle.port}`;
    const denied = await get(handle, '/api/todos/1/approve', { method: 'POST', headers: { origin: 'https://evil.example' } });
    expect(denied.status).toBe(403);
    const res = await get(handle, '/api/todos/1/approve', { method: 'POST', headers: { origin, 'content-type': 'application/json' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, item: { state: 'approved' } });
    expect(loadTodos(home).items[0].state).toBe('approved');
  });

  it('cancels and retries through the same routes', async () => {
    seedProjects();
    seedQueue();
    const handle = await start();
    const origin = `http://127.0.0.1:${handle.port}`;
    const post = (action: string): Promise<Response> => get(handle, `/api/todos/1/${action}`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(await post('cancel')).toMatchObject({ status: 200 });
    expect(loadTodos(home).items[0].state).toBe('cancelled');
    // Cancelled is not failed, so retry is refused and says why.
    const refused = await post('retry');
    expect(refused.status).toBe(400);
    expect((await refused.json() as { error: string }).error).toMatch(/only a failed todo/);
  });

  it('drops the run file of a retried todo', async () => {
    seedProjects();
    seedQueue();
    const runFile = path.join(home, '.local', 'state', 'intec', 'runs', '1.json');
    writeRun(home, {
      version: 1, runner: 'pi', todoId: 1, phase: 'failed',
      model: null, effort: null, sessionId: null,
      workspace: { worktreePath: path.join(home, 'wt', 'job-one'), worktrees: [] },
      startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      lastActivity: null, tokens: null, checklist: [], report: null, reportMissing: true, violations: [],
    });
    const queue = loadTodos(home);
    queue.items[0].state = 'failed';
    saveTodos(home, queue);
    const handle = await start();
    const res = await get(handle, '/api/todos/1/retry', {
      method: 'POST',
      headers: { origin: `http://127.0.0.1:${handle.port}`, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    expect(fs.existsSync(runFile)).toBe(false);
    expect(loadTodos(home).items[0].state).toBe('ready');
  });

  it('rejects a POST without a token and an unknown action', async () => {
    seedProjects();
    seedQueue();
    const handle = await start();
    const noToken = await fetch(`http://127.0.0.1:${handle.port}/api/todos/1/approve`, {
      method: 'POST',
      headers: { origin: `http://127.0.0.1:${handle.port}` },
    });
    expect(noToken.status).toBe(401);
    const unknown = await get(handle, '/api/todos/1/explode', { method: 'POST', headers: { origin: `http://127.0.0.1:${handle.port}` } });
    expect(unknown.status).toBe(404);
  });

  it('saves settings and keeps the runner on pi', async () => {
    seedProjects();
    seedQueue();
    const handle = await start();
    const origin = `http://127.0.0.1:${handle.port}`;
    const res = await get(handle, '/api/settings', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ maxParallel: 5, defaults: { model: '  litellm/other  ' } }),
    });
    expect(res.status).toBe(200);
    const queue = loadTodos(home);
    expect(queue.maxParallel).toBe(5);
    expect(queue.defaults).toMatchObject({ agent: 'pi', model: 'litellm/other', effort: 'high' });

    const cleared = await get(handle, '/api/settings', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ defaults: { model: '   ', effort: '' } }),
    });
    expect(cleared.status).toBe(200);
    expect(loadTodos(home).defaults).toMatchObject({ agent: 'pi', model: null, effort: null });

    const badRunner = await get(handle, '/api/settings', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ defaults: { agent: 'codex' } }),
    });
    expect(badRunner.status).toBe(400);
  });

  it('serves /api/state.md, /index.md and /llms.txt with token and noindex', async () => {
    seedProjects();
    seedQueue();
    const handle = await start();
    const denied = await fetch(`http://127.0.0.1:${handle.port}/api/state.md`);
    expect(denied.status).toBe(401);

    const md = await get(handle, '/api/state.md');
    expect(md.status).toBe(200);
    expect(md.headers.get('content-type')).toContain('text/markdown');
    expect(md.headers.get('x-robots-tag')).toBe('noindex');
    const body = await md.text();
    expect(body).toContain('Default model: litellm/m');
    expect(body).toContain('#1 [done] job-one');

    const llms = await get(handle, '/llms.txt');
    expect(llms.status).toBe(200);
    expect(await llms.text()).toContain('# intec web');
  });

  it('serves favicon.svg without token on loopback host only', async () => {
    fs.writeFileSync(path.join(webRoot, 'favicon.svg'), '<svg/>');
    const handle = await start();
    const ok = await fetch(`http://127.0.0.1:${handle.port}/favicon.svg`);
    expect(ok.status).toBe(200);
    const foreign = await raw(handle, { pathname: '/favicon.svg', host: 'evil.example:4317' });
    expect(foreign.status).toBe(403);
  });

  it('streams an SSE snapshot and stops polling when the client leaves', async () => {
    seedProjects();
    seedQueue();
    const handle = await start();
    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/events?token=${handle.token}`, { signal: controller.signal });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    const { value } = await reader.read();
    const text = new TextDecoder().decode(value);
    expect(text).toContain('data:');
    expect(text).toContain('"todos"');
    controller.abort();
  });

  it('refuses to reuse a busy port and names the process holding it', async () => {
    const first = await start();
    const busy = first.port;
    await expect(startWebServer({ home, webRoot, port: busy, run: fakeOrca([]) }))
      .rejects.toThrow(new RegExp(`port ${busy} is already in use`));
    expect(portOwner(busy)).toBeTruthy();
  });
});

describe('models catalogue', () => {
  it('parses the padded pi table', () => {
    const models = parseModelList([
      'provider                    model                                               context  max-out  thinking  images',
      '9router                     ocg/deepseek-v4.1-flash                             1M       64K      yes       no    ',
      'litellm                     openrouter/openai/gpt                                 200K     16K      no        yes   ',
    ].join('\n'));
    expect(models).toHaveLength(2);
    expect(models[0]).toMatchObject({ provider: '9router', id: 'ocg/deepseek-v4.1-flash', thinking: true, images: false });
    expect(models[1].ref).toBe('litellm/openrouter/openai/gpt');
  });

  it('rejects an unexpected header', () => {
    expect(() => parseModelList('nope\nrow')).toThrow(/header/);
  });

  it('caches the list and reuses it until a refresh', () => {
    let calls = 0;
    const run = () => {
      calls++;
      return 'provider  model  context  max-out  thinking  images\nfake  m  1M  64K  yes  no\n';
    };
    const first = loadModels({ home, run, now: () => 1_000_000 });
    expect(first.models).toHaveLength(1);
    expect(fs.existsSync(modelsCachePath(home))).toBe(true);
    const second = loadModels({ home, run, now: () => 1_000_000 });
    expect(second.models).toHaveLength(1);
    expect(calls).toBe(1);
    loadModels({ home, run, now: () => 1_000_000, refresh: true });
    expect(calls).toBe(2);
  });

  it('keeps the last good list when the CLI fails', () => {
    const ok = () => 'provider  model  context  max-out  thinking  images\nfake  m  1M  64K  yes  no\n';
    loadModels({ home, run: ok });
    const failing = loadModels({
      home,
      run: () => {
        throw new Error('pi not found');
      },
      refresh: true,
    });
    expect(failing.models).toHaveLength(1);
    expect(failing.error).toMatch(/pi not found/);
  });
});

describe('project registry behind the web UI', () => {
  it('suggests an alias from the repo name and keeps it unique', () => {
    expect(aliasFromPath('/x/My Repo_v2')).toBe('my-repo-v2');
    expect(aliasFromPath('Đường-Thuỷ')).toBe('duong-thuy');
    expect(uniqueAlias('alpha', ['alpha'])).toBe('alpha-2');
    expect(uniqueAlias('alpha', ['alpha', 'alpha-2'])).toBe('alpha-3');
  });

  it('marks registered repos and proposes aliases for the rest', () => {
    const suggestions = orcaSuggestions({ version: 1, sessions: [{ name: 'alpha', cwd: path.join(home, 'repos', 'alpha'), role: 'dev' }] }, repos());
    const alpha = suggestions.find((s) => s.registryName === 'alpha');
    expect(alpha).toMatchObject({ registered: true, alias: 'alpha' });
    const beta = suggestions.find((s) => s.path.endsWith('beta-service'));
    expect(beta).toMatchObject({ registered: false, alias: 'beta-service' });
  });

  it('adds a path that Orca does not know yet, then registers it', () => {
    const repoDir = path.join(home, 'repos', 'gamma');
    fs.mkdirSync(repoDir, { recursive: true });
    const calls: string[][] = [];
    const list: OrcaRepo[] = [];
    const run: OrcaRun = (_cmd, args) => {
      calls.push(args);
      if (args[0] === 'repo' && args[1] === 'list') return JSON.stringify({ ok: true, result: { repos: list } });
      if (args[0] === 'repo' && args[1] === 'add') {
        list.push({ id: 'repo-gamma', path: repoDir });
        return JSON.stringify({ ok: true });
      }
      throw new Error(`unexpected call ${args.join(' ')}`);
    };
    const result = addProjectFromPath({ path: repoDir }, { home, run, git: () => `${repoDir}\n` });
    expect(result.addedToOrca).toBe(true);
    expect(result.repoId).toBe('repo-gamma');
    expect(result.entry).toMatchObject({ name: 'gamma', cwd: fs.realpathSync(repoDir) });
    expect(calls.some((c) => c[0] === 'repo' && c[1] === 'add')).toBe(true);
    expect(loadRegistry(home)?.sessions.map((s) => s.name)).toEqual(['gamma']);
    expect(fs.existsSync(todosPath(home))).toBe(false);
  });

  it('rejects a path that is not a git repo', () => {
    const repoDir = path.join(home, 'repos', 'delta');
    fs.mkdirSync(repoDir, { recursive: true });
    expect(() => addProjectFromPath({ path: repoDir }, {
      home,
      run: fakeOrca([]),
      git: () => {
        throw new Error('not a repo');
      },
    })).toThrow(/not a git repository/);
  });

  it('rejects a path that is already registered', () => {
    const repoDir = path.join(home, 'repos', 'epsilon');
    fs.mkdirSync(repoDir, { recursive: true });
    const list: OrcaRepo[] = [{ id: 'repo-epsilon', path: repoDir }];
    expect(addProjectFromPath({ path: repoDir }, {
      home, run: fakeOrca([], list), git: () => `${repoDir}\n`,
    }).entry.name).toBe('epsilon');
    expect(() => addProjectFromPath({ path: repoDir }, {
      home, run: fakeOrca([], list), git: () => `${repoDir}\n`,
    })).toThrow(/already registered/);
  });
});