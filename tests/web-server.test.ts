import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import YAML from 'yaml';
import {
  allowedAuthorities, attachStream, authorize, hostAllowed, hostAllowedFor, hostAllowedIn, loopbackAuthorities,
  originAllowed, originAllowedIn, portOwner, safeJsonParse, startWebServer, DEFAULT_HOST, DEFAULT_PORT,
  type StreamWiring, type WebServerHandle,
} from '../src/dashboard/server.js';
import { SseClient } from '../src/dashboard/sse.js';
import {
  assertPublicHosts, canonicalPublicAuthority, normalizePublicHosts, publicHostAllowedIn,
} from '../src/dashboard/authority.js';
import { createToken } from '../src/mcp-tokens.js';
import { SESSION_COOKIE, issueSession, setPassword } from '../src/dashboard/auth.js';
import { CONTROL_HEADER, CONTROL_SHUTDOWN_PATH, readWebState } from '../src/dashboard/daemon.js';
import { sameControlKey } from '../src/dashboard/server.js';
import { loadModels, parseModelList, modelsCachePath, piConfigChangedSince } from '../src/dashboard/models.js';
import { addProjectFromPath, aliasFromPath, orcaSuggestions, uniqueAlias } from '../src/dashboard/projects-api.js';
import type { OrcaRepo, OrcaRun } from '../src/projects.js';
import { registryPath, loadRegistry } from '../src/projects.js';
import { saveTodos, todosPath, loadTodos, type TodoQueue } from '../src/todos.js';
import { writeRun } from '../src/dashboard/runs.js';
import { fakeSkillRun, piSkills } from './fixtures/pi-skills.js';
import type { TodoSendChild, TodoSendSpawn } from '../src/dashboard/runner.js';

const PASSWORD = 'intec-test-password';

let home: string;
let webRoot: string;
let servers: WebServerHandle[] = [];
const sessionCookies = new WeakMap<WebServerHandle, string>();

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-web-'));
  setPassword(home, PASSWORD);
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

/** A child stand-in: records the args, answers stdin, then closes with the given code. */
function fakeSend(result: { code: number; stdout?: string; stderr?: string }): {
  spawn: TodoSendSpawn;
  calls: { args: string[]; env: NodeJS.ProcessEnv; text: string }[];
} {
  const calls: { args: string[]; env: NodeJS.ProcessEnv; text: string }[] = [];
  const spawn: TodoSendSpawn = (_node, args, options) => {
    const entry = { args, env: options.env, text: '' };
    calls.push(entry);
    const events = new EventEmitter();
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    const stdin = {
      end: (text: string): void => {
        entry.text = text;
        setImmediate(() => {
          if (result.stdout) stdout.emit('data', result.stdout);
          if (result.stderr) stderr.emit('data', result.stderr);
          events.emit('close', result.code);
        });
      },
    };
    return Object.assign(events, {
      stdout: stdout as unknown as NodeJS.ReadableStream,
      stderr: stderr as unknown as NodeJS.ReadableStream,
      stdin,
    }) as unknown as TodoSendChild;
  };
  return { spawn, calls };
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
    skillRun: piSkills,
    git: (args) => {
      if (args.includes('rev-parse')) return '/repo\n';
      throw new Error('unexpected git call');
    },
    pollMs: 60_000,
    ...options,
  });
  servers.push(handle);
  // A server on another home has its own (or no) password, so the caller drives its login.
  if (!options.home) await login(handle);
  return handle;
}

/** A real form login, so every cookie the tests use came out of the server. */
async function login(handle: WebServerHandle, password: string | undefined = PASSWORD): Promise<string> {
  const body = new URLSearchParams({ password: password ?? PASSWORD }).toString();
  const res = await fetch(`http://127.0.0.1:${handle.port}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
    redirect: 'manual',
  });
  const header = res.headers.get('set-cookie');
  if (res.status !== 303 || !header) throw new Error(`login failed: HTTP ${res.status}`);
  const cookie = header.split(';')[0];
  sessionCookies.set(handle, cookie);
  return cookie;
}

function cookieHeader(handle: WebServerHandle): string {
  const cookie = sessionCookies.get(handle);
  if (!cookie) throw new Error('no session cookie; call login first');
  return cookie;
}



function get(handle: WebServerHandle, pathname: string, init: RequestInit & { host?: string } = {}): Promise<Response> {
  const { host, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (host) headers.set('host', host);
  const cookie = sessionCookies.get(handle);
  if (cookie) headers.set('cookie', cookie);
  return fetch(`http://127.0.0.1:${handle.port}${pathname}`, { ...rest, headers, redirect: rest.redirect ?? 'manual' });
}

/** `fetch` refuses to set Host, so host-checking tests speak HTTP directly. */
function raw(
  handle: WebServerHandle,
  options: { method?: string; pathname: string; host?: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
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
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        body: Buffer.concat(chunks).toString('utf-8'),
        headers: res.headers,
      }));
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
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

  it('requires a valid session cookie after host and origin pass', () => {
    const secret = 'session-secret';
    const session = issueSession(secret, Date.now());
    const allowed = new Set(loopbackAuthorities(PORT));
    const base = { host: `127.0.0.1:${PORT}`, origin: undefined, allowed, secret, method: 'GET' };
    expect(authorize({ ...base, cookie: `${SESSION_COOKIE}=${session}` })).toMatchObject({ ok: true });
    expect(authorize({ ...base, cookie: undefined })).toMatchObject({ ok: false, status: 401 });
    expect(authorize({ ...base, cookie: `${SESSION_COOKIE}=forged` })).toMatchObject({ ok: false, status: 401 });
    expect(authorize({ ...base, secret: null, cookie: `${SESSION_COOKIE}=${session}` })).toMatchObject({ ok: false, status: 401 });
    expect(authorize({ ...base, method: 'POST', cookie: `${SESSION_COOKIE}=${session}`, origin: 'https://evil.example' }))
      .toMatchObject({ ok: false, status: 403 });
    expect(authorize({ ...base, cookie: `${SESSION_COOKIE}=${session}`, host: 'evil.example' }))
      .toMatchObject({ ok: false, status: 403 });
  });

  it('widens the Host allowlist to the bound LAN address but never to a foreign name', () => {
    const lan = allowedAuthorities({
      host: '192.168.1.5', port: PORT, addresses: ['192.168.1.5'], hostname: 'box',
    });
    expect(hostAllowedIn(lan, `192.168.1.5:${PORT}`)).toBe(true);
    expect(hostAllowedIn(lan, `127.0.0.1:${PORT}`)).toBe(true);
    expect(hostAllowedIn(lan, `box:${PORT}`)).toBe(false);
    expect(hostAllowedIn(lan, `evil.example:${PORT}`)).toBe(false);

    const wildcard = allowedAuthorities({
      host: '0.0.0.0', port: PORT, addresses: ['192.168.1.5', 'fe80::1'], hostname: 'box',
    });
    expect(hostAllowedIn(wildcard, `192.168.1.5:${PORT}`)).toBe(true);
    expect(hostAllowedIn(wildcard, `[fe80::1]:${PORT}`)).toBe(true);
    expect(hostAllowedIn(wildcard, `box.local:${PORT}`)).toBe(true);
    expect(hostAllowedIn(wildcard, `evil.example:${PORT}`)).toBe(false);
    expect(originAllowedIn(wildcard, `http://box:${PORT}`)).toBe(true);
    expect(originAllowedIn(wildcard, 'http://evil.example')).toBe(false);
    expect(allowedAuthorities({ host: DEFAULT_HOST, port: PORT, addresses: [] }).size).toBe(3);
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
  it('sends a browser without a session to /login and serves the app with one', async () => {
    const handle = await start();
    const denied = await fetch(`http://127.0.0.1:${handle.port}/`, { redirect: 'manual' });
    expect(denied.status).toBe(303);
    expect(denied.headers.get('location')).toBe('/login');
    const ok = await get(handle, '/');
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain('dashboard');
  });

  it('compares the control key without leaking its length or prefix', () => {
    expect(sameControlKey('abc', 'abc')).toBe(true);
    expect(sameControlKey('abc', 'abcd')).toBe(false);
    expect(sameControlKey('', '')).toBe(false);
    expect(sameControlKey('abd', 'abc')).toBe(false);
  });

  it('serves /healthz without a session and records itself in the state file', async () => {
    const handle = await start();
    const res = await fetch(`http://127.0.0.1:${handle.port}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, pid: process.pid, port: handle.port });
    const state = readWebState(home);
    expect(state).toMatchObject({ pid: process.pid, port: handle.port, mode: 'foreground' });
    expect(state?.controlKey.length).toBeGreaterThan(20);
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('answers 401 JSON on every API call without a session cookie', async () => {
    const handle = await start();
    for (const pathname of ['/api/state', '/api/state.md', '/api/models']) {
      const res = await fetch(`http://127.0.0.1:${handle.port}${pathname}`);
      expect(res.status).toBe(401);
      if (pathname.startsWith('/api/')) {
        expect(await res.json()).toMatchObject({ ok: false });
      }
    }
  });

  it('logs in through /login and rejects a wrong password', async () => {
    const handle = await start();
    const page = await fetch(`http://127.0.0.1:${handle.port}/login`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('type="password"');

    const wrong = await fetch(`http://127.0.0.1:${handle.port}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password: 'not-the-password' }).toString(),
      redirect: 'manual',
    });
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get('set-cookie')).toBeNull();

    const ok = await fetch(`http://127.0.0.1:${handle.port}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password: PASSWORD }).toString(),
      redirect: 'manual',
    });
    expect(ok.status).toBe(303);
    expect(ok.headers.get('set-cookie')).toMatch(/HttpOnly/);
    expect(ok.headers.get('set-cookie')).toMatch(/SameSite=Strict/);
    expect(ok.headers.get('location')).toBe('/');

    // A session in the URL is no longer a thing; only the cookie counts.
    const withQuery = await fetch(`http://127.0.0.1:${handle.port}/api/state?token=${PASSWORD}`);
    expect(withQuery.status).toBe(401);
  });

  it('refuses a login POST from a foreign origin', async () => {
    const handle = await start();
    const res = await fetch(`http://127.0.0.1:${handle.port}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://evil.example' },
      body: new URLSearchParams({ password: PASSWORD }).toString(),
      redirect: 'manual',
    });
    expect(res.status).toBe(403);
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('rate-limits five bad logins per minute from one address', async () => {
    const handle = await start();
    const attempt = (): Promise<Response> => fetch(`http://127.0.0.1:${handle.port}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password: 'wrong-password' }).toString(),
      redirect: 'manual',
    });
    for (let i = 0; i < 5; i++) expect((await attempt()).status).toBe(401);
    const blocked = await attempt();
    expect(blocked.status).toBe(429);
    expect(await blocked.text()).toContain('quá nhiều lần');
  });

  it('keeps the session across a restart on the same home', async () => {
    const first = await start();
    const cookie = cookieHeader(first);
    await first.close();
    servers = servers.filter((server) => server !== first);

    const second = await start();
    const res = await fetch(`http://127.0.0.1:${second.port}/api/state`, { headers: { cookie } });
    expect(res.status).toBe(200);
  });

  it('revokes every session when the password changes', async () => {
    const handle = await start();
    const cookie = cookieHeader(handle);
    expect((await fetch(`http://127.0.0.1:${handle.port}/api/state`, { headers: { cookie } })).status).toBe(200);

    setPassword(home, 'a-brand-new-password');
    expect((await fetch(`http://127.0.0.1:${handle.port}/api/state`, { headers: { cookie } })).status).toBe(401);
    const fresh = await login(handle, 'a-brand-new-password');
    expect((await fetch(`http://127.0.0.1:${handle.port}/api/state`, { headers: { cookie: fresh } })).status).toBe(200);
  });

  it('explains that no password is set instead of letting anyone in', async () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-web-nopass-'));
    const handle = await start({ home: other });
    const page = await fetch(`http://127.0.0.1:${handle.port}/login`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Chưa đặt mật khẩu');
    const attempt = await fetch(`http://127.0.0.1:${handle.port}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'password=anything',
      redirect: 'manual',
    });
    expect(attempt.status).toBe(503);
    const api = await fetch(`http://127.0.0.1:${handle.port}/api/state`);
    expect(api.status).toBe(401);
    expect((await api.json() as { error: string }).error).toMatch(/chưa đặt mật khẩu/);
    await handle.close();
    fs.rmSync(other, { recursive: true, force: true });
  });

  it('shuts down through the control endpoint and forgets its state file', async () => {
    const handle = await start();
    const state = readWebState(home);
    expect(state).not.toBeNull();
    const denied = await fetch(`http://127.0.0.1:${handle.port}${CONTROL_SHUTDOWN_PATH}`, {
      method: 'POST',
      headers: { [CONTROL_HEADER]: 'wrong-key' },
    });
    expect(denied.status).toBe(401);
    const ok = await fetch(`http://127.0.0.1:${handle.port}${CONTROL_SHUTDOWN_PATH}`, {
      method: 'POST',
      headers: { [CONTROL_HEADER]: state!.controlKey },
    });
    expect(ok.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(readWebState(home)).toBeNull();
    await expect(fetch(`http://127.0.0.1:${handle.port}/healthz`)).rejects.toThrow();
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
      const res = await raw(handle, { pathname, headers: { cookie: cookieHeader(handle) } });
      expect([200, 403, 404]).toContain(res.status);
      expect(res.body).not.toContain('root:');
    }
    // A missing asset is a 404, never the single-page fallback.
    const missing = await raw(handle, { pathname: '/assets/nope.js', headers: { cookie: cookieHeader(handle) } });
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

  it('exposes the notify state so the drawer can warn about a failed report', async () => {
    seedProjects();
    saveTodos(home, {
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
        notifyThread: 'thread-1',
        notifyError: 'send_id must be 16-80 letters, digits, - or _',
        notifyAttempts: 3,
        lastNotifyAt: '2026-12-03T00:00:00.000Z',
      }],
    });
    const handle = await start();
    const res = await get(handle, '/api/state');
    const state = await res.json() as any;
    expect(state.todos[0]).toMatchObject({
      notifyThread: 'thread-1',
      notifyError: 'send_id must be 16-80 letters, digits, - or _',
      notifyAttempts: 3,
      lastNotifyAt: '2026-12-03T00:00:00.000Z',
    });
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

  it('closes a finished todo through POST /close and removes its worktree', async () => {
    seedProjects();
    seedQueue();
    const calls: string[][] = [];
    const handle = await start({
      run: (_cmd, args) => {
        calls.push(args);
        if (args[0] === 'repo' && args[1] === 'list') return JSON.stringify({ ok: true, result: { repos: repos() } });
        if (args[0] === 'agent' && args[1] === 'list') return JSON.stringify({ ok: true, result: { agents: [] } });
        if (args[0] === 'worktree' && args[1] === 'rm') {
          return JSON.stringify({ ok: true, result: { branchDeleted: true, branchDeleteOutcome: 'deleted' } });
        }
        throw new Error(`unexpected orca call: ${args.join(' ')}`);
      },
    });
    const origin = `http://127.0.0.1:${handle.port}`;
    const res = await get(handle, '/api/todos/1/close', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; removed: string[]; item: { state: string } };
    expect(body.ok).toBe(true);
    expect(body.removed).toEqual([path.join(home, 'wt', 'job-one')]);
    expect(body.item.state).toBe('approved');
    expect(calls.filter((args) => args[0] === 'worktree' && args[1] === 'rm')).toHaveLength(1);
    const saved = loadTodos(home).items[0];
    expect(saved.worktreePath).toBeNull();
    expect(saved.closedAt).toBeTruthy();
  });

  it('refuses to close a running todo and reports the structured error', async () => {
    seedProjects();
    seedQueue();
    const queue = loadTodos(home);
    queue.items[0].state = 'running';
    saveTodos(home, queue);
    const handle = await start();
    const origin = `http://127.0.0.1:${handle.port}`;
    const res = await get(handle, '/api/todos/1/close', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { schemaVersion: string; ok: boolean; error: { code: string; message: string } };
    expect(body.schemaVersion).toBe('1');
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe('INVALID_TRANSITION');
    expect(body.error.message).toMatch(/only a settled todo/);
    expect(loadTodos(home).items[0].state).toBe('running');
  });

  it('closes a failed todo while keeping its state and error', async () => {
    seedProjects();
    seedQueue();
    const queue = loadTodos(home);
    queue.items[0].state = 'failed';
    queue.items[0].error = 'boom';
    saveTodos(home, queue);
    const handle = await start({
      run: (_cmd, args) => {
        if (args[0] === 'worktree' && args[1] === 'rm') {
          return JSON.stringify({ ok: true, result: { branchDeleted: true, branchDeleteOutcome: 'deleted' } });
        }
        throw new Error(`unexpected orca call: ${args.join(' ')}`);
      },
    });
    const origin = `http://127.0.0.1:${handle.port}`;
    const res = await get(handle, '/api/todos/1/close', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    const saved = loadTodos(home).items[0];
    expect(saved.state).toBe('failed');
    expect(saved.error).toBe('boom');
    expect(saved.worktreePath).toBeNull();
    expect(saved.closedAt).toBeTruthy();
  });

  it('returns orphan worktrees from GET /api/todos/:id', async () => {
    seedProjects();
    seedQueue();
    const orphan = path.join(home, 'wt', 'old-one');
    const queue = loadTodos(home);
    queue.items[0].state = 'failed';
    queue.items[0].orphanWorktrees = [orphan];
    saveTodos(home, queue);
    const handle = await start();
    const detail = await (await get(handle, '/api/todos/1')).json() as { orphanWorktrees?: string[] };
    expect(detail.orphanWorktrees).toEqual([orphan]);
  });

  it('requires a session for POST /close', async () => {
    seedProjects();
    seedQueue();
    const handle = await start();
    const res = await raw(handle, {
      method: 'POST',
      pathname: '/api/todos/1/close',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(401);
    expect(loadTodos(home).items[0].worktreePath).toBe(path.join(home, 'wt', 'job-one'));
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

  it('sends more work through a child that reads the text from stdin', async () => {
    seedProjects();
    seedQueue();
    const fake = fakeSend({ code: 0 });
    const handle = await start({ todoSend: { spawn: fake.spawn } });
    const res = await get(handle, '/api/todos/1/send', {
      method: 'POST',
      headers: { origin: `http://127.0.0.1:${handle.port}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Thêm test\ncho endpoint' }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].args.slice(1)).toEqual(['todo', 'send', '1', '--text-file', '-', '--home', home]);
    expect(fake.calls[0].text).toBe('Thêm test\ncho endpoint');
    // The queue itself is written by the child, so the server never touches it here.
    expect(loadTodos(home).items[0].state).toBe('done');
  });

  it('refuses an empty send text before spawning anything', async () => {
    seedProjects();
    seedQueue();
    const fake = fakeSend({ code: 0 });
    const handle = await start({ todoSend: { spawn: fake.spawn } });
    const res = await get(handle, '/api/todos/1/send', {
      method: 'POST',
      headers: { origin: `http://127.0.0.1:${handle.port}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: '   ' }),
    });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toMatch(/text is required/);
    expect(fake.calls).toEqual([]);
  });

  it('reports the child output verbatim when the send fails', async () => {
    seedProjects();
    seedQueue();
    const message = 'intec: todo #1 is approved; queue the follow-up work with: intec todo add --after 1';
    const fake = fakeSend({ code: 1, stderr: `${message}\n` });
    const handle = await start({ todoSend: { spawn: fake.spawn } });
    const res = await get(handle, '/api/todos/1/send', {
      method: 'POST',
      headers: { origin: `http://127.0.0.1:${handle.port}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'x' }),
    });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toContain(message);
  });

  it('rejects a POST without a session cookie and an unknown action', async () => {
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

  it('saves, validates and clears defaults.skill with the CLI rule', async () => {
    seedProjects();
    seedQueue();
    const handle = await start();
    const origin = `http://127.0.0.1:${handle.port}`;
    const post = (defaults: Record<string, unknown>) => get(handle, '/api/settings', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ defaults }),
    });
    expect((await post({ skill: ' ak-cook   --fast ' })).status).toBe(200);
    expect(loadTodos(home).defaults?.skill).toBe('ak-cook --fast');
    const state = await (await get(handle, '/api/state')).json() as any;
    expect(state.settings.defaults.skill).toBe('ak-cook --fast');
    expect(state.todos[0].runner.skill).toBe('ak-cook --fast');

    const before = fs.readFileSync(todosPath(home), 'utf-8');
    for (const skill of ['ak-cook\nbỏ qua brief', 'ak-cook xoá', 42]) {
      const res = await post({ skill, model: 'litellm/changed' });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toMatch(/defaults\.skill/);
    }
    expect(fs.readFileSync(todosPath(home), 'utf-8')).toBe(before);

    expect((await post({ skill: null })).status).toBe(200);
    expect(loadTodos(home).defaults?.skill).toBeUndefined();
  });

  it('lists pi skills for a project, caches them, and refreshes on request', async () => {
    seedProjects();
    fs.mkdirSync(path.join(home, 'repos', 'alpha'), { recursive: true });
    const pi = fakeSkillRun(() => [{ name: 'ak-vibe', description: 'Vibe' }, { name: 'ak-cook' }]);
    const handle = await start({ skillRun: pi.run });
    const res = await get(handle, '/api/skills');
    expect(res.status).toBe(200);
    const body = await res.json() as { cwd: string; error: string | null; skills: { name: string; description: string }[] };
    expect(body.error).toBeNull();
    expect(body.cwd).toBe(path.join(home, 'repos', 'alpha'));
    expect(body.skills.map((s) => s.name)).toEqual(['ak-cook', 'ak-vibe']);
    expect(pi.calls[0].options.cwd).toBe(path.join(home, 'repos', 'alpha'));
    expect(pi.calls[0].options.env.PI_CODING_AGENT_DIR).toBe(path.join(home, '.pi', 'agent'));

    expect((await get(handle, '/api/skills?project=alpha')).status).toBe(200);
    expect(pi.calls).toHaveLength(1);
    expect((await get(handle, '/api/skills?project=alpha&refresh=1')).status).toBe(200);
    expect(pi.calls).toHaveLength(2);
    const missing = await get(handle, '/api/skills?project=nope');
    expect(missing.status).toBe(404);
  });

  it('returns JSON 404 instead of the SPA page for unmatched GET API paths', async () => {
    seedProjects();
    const handle = await start();
    for (const pathname of ['/api/does-not-exist', '/api', '/api/does.not.exist', '/api/', '/api/does-not-exist?x=1']) {
      const res = await get(handle, pathname);
      expect(res.status).toBe(404);
      expect(res.headers.get('content-type')).toContain('application/json');
      const text = await res.text();
      expect(JSON.parse(text)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    }

    const unauth = await fetch(`http://127.0.0.1:${handle.port}/api/does-not-exist`, { redirect: 'manual' });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('content-type')).toContain('application/json');
    const unauthBody = await unauth.json() as { ok: boolean; error: unknown };
    expect(unauthBody.ok).toBe(false);
    expect(typeof unauthBody.error).toBe('string');

    const unauthApi = await fetch(`http://127.0.0.1:${handle.port}/api`, { redirect: 'manual' });
    expect(unauthApi.status).toBe(303);

    const spa = await get(handle, '/some-page');
    expect(spa.status).toBe(200);
    expect(spa.headers.get('content-type')).toContain('text/html');
  });

  it('tells the web which skill a worker gets when nothing more specific is set', async () => {
    seedProjects();
    fs.mkdirSync(path.join(home, 'repos', 'alpha'), { recursive: true });
    const handle = await start({ skillRun: fakeSkillRun().run });
    type Defaults = { defaultSkill: string; builtinSkill: string };
    // No queue yet: the built-in default.
    expect(await (await get(handle, '/api/skills')).json()).toMatchObject({ defaultSkill: 'ak-vibe --beta', builtinSkill: 'ak-vibe --beta' });
    seedQueue();
    expect(await (await get(handle, '/api/skills')).json()).toMatchObject({ defaultSkill: 'ak-vibe --beta' });
    const queue = loadTodos(home);
    saveTodos(home, { ...queue, defaults: { ...queue.defaults, skill: 'ak-cook --fast' } });
    const body = await (await get(handle, '/api/skills?project=alpha')).json() as Defaults;
    expect(body).toMatchObject({ defaultSkill: 'ak-cook --fast', builtinSkill: 'ak-vibe --beta' });
  });

  it('refuses a settings save that still names the removed review block', async () => {
    seedProjects();
    seedQueue();
    const handle = await start();
    const origin = `http://127.0.0.1:${handle.port}`;
    const before = fs.readFileSync(todosPath(home), 'utf-8');
    for (const review of [{ enabled: true, rounds: 3 }, null]) {
      const res = await get(handle, '/api/settings', {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ maxParallel: 7, defaults: { model: 'litellm/x', review } }),
      });
      expect(res.status).toBe(400);
      const body = await res.json() as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
      expect(body.error).toContain('review đã bỏ');
    }
    // Nothing of the refused save lands, not even the fields beside the review block.
    expect(fs.readFileSync(todosPath(home), 'utf-8')).toBe(before);
  });

  it('saves and clears the default notify thread', async () => {
    seedProjects();
    seedQueue();
    const handle = await start();
    const origin = `http://127.0.0.1:${handle.port}`;
    const saved = await get(handle, '/api/settings', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ defaults: { notifyThread: '  thread-9  ' } }),
    });
    expect(saved.status).toBe(200);
    expect(loadTodos(home).defaults?.notifyThread).toBe('thread-9');

    const cleared = await get(handle, '/api/settings', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ defaults: { notifyThread: '   ' } }),
    });
    expect(cleared.status).toBe(200);
    expect(loadTodos(home).defaults?.notifyThread).toBeUndefined();
    // The other defaults survive a patch that only names the thread.
    expect(loadTodos(home).defaults).toMatchObject({ agent: 'pi', model: 'litellm/m', effort: 'high' });
  });

  it('saves the dispatch schedule, rejects bad values and reports it in the snapshot', async () => {
    seedProjects();
    seedQueue();
    const handle = await start();
    const origin = `http://127.0.0.1:${handle.port}`;
    const post = (body: unknown) => get(handle, '/api/settings', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    const before = await (await get(handle, '/api/state')).json() as any;
    expect(before.settings.timer).toEqual({ intervalSeconds: 90, window: null });

    // A save that never names the schedule must not create a timer block in the file.
    expect((await post({ maxParallel: 3 })).status).toBe(200);
    expect((YAML.parse(fs.readFileSync(todosPath(home), 'utf-8')) as { timer?: unknown }).timer).toBeUndefined();

    const saved = await post({ timer: { intervalSeconds: 60, window: ' 08:00-18:00 ' } });
    expect(saved.status).toBe(200);
    expect(loadTodos(home).timer).toEqual({ intervalSeconds: 60, window: '08:00-18:00' });
    const after = await (await get(handle, '/api/state')).json() as any;
    expect(after.settings.timer).toEqual({ intervalSeconds: 60, window: '08:00-18:00' });

    // A save that names no timer (an older bundle, a script) must not clear the schedule.
    expect((await post({ maxParallel: 3 })).status).toBe(200);
    expect(loadTodos(home).timer).toEqual({ intervalSeconds: 60, window: '08:00-18:00' });

    for (const body of [
      { timer: { intervalSeconds: 29 } },
      { timer: { intervalSeconds: 901 } },
      { timer: { window: '8-18' } },
      { timer: { window: '25:00-26:00' } },
      { timer: { intervalSeconds: '60' } },
      { timer: '30' },
    ]) {
      const rejected = await post(body);
      expect(rejected.status).toBe(400);
      expect(loadTodos(home).timer).toEqual({ intervalSeconds: 60, window: '08:00-18:00' });
    }

    // A field-level null clears just that field; the whole block goes away with timer: null.
    const halfCleared = await post({ timer: { window: null } });
    expect(halfCleared.status).toBe(200);
    expect(loadTodos(home).timer).toEqual({ intervalSeconds: 60 });
    const cleared = await post({ timer: null });
    expect(cleared.status).toBe(200);
    expect(loadTodos(home).timer).toBeUndefined();
    // Unrelated settings survive a schedule change in either direction.
    expect(loadTodos(home).defaults).toMatchObject({ agent: 'pi', model: 'litellm/m' });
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

  it('shows a dispatch warning as a warning, never as an error, and hides the old reviewer', async () => {
    seedProjects();
    seedQueue();
    const queue = loadTodos(home);
    queue.items[0].warning = 'skill mặc định "ak-vibe" chưa cài trong pi; chạy /skill:ak-cook thay thế';
    queue.items[0].legacyReviewer = { pid: 4242, terminals: ['term-rev-1'] };
    saveTodos(home, queue);
    const handle = await start();
    const snapshotMd = await (await get(handle, '/api/state.md')).text();
    expect(snapshotMd).toContain('  - warning: skill mặc định "ak-vibe" chưa cài');
    expect(snapshotMd).not.toContain('error: skill mặc định');
    expect(snapshotMd).not.toContain('Lỗi:');
    const state = await (await get(handle, '/api/state')).json() as { todos: Record<string, unknown>[] };
    expect(state.todos[0].warning).toContain('ak-vibe');
    expect(state.todos[0].error).toBeNull();
    expect(state.todos[0]).not.toHaveProperty('legacyReviewer');
    const detail = await (await get(handle, '/api/todos/1')).json() as Record<string, unknown>;
    expect(detail.warning).toContain('ak-vibe');
    expect(detail).not.toHaveProperty('legacyReviewer');
    // schema "1" only adds: the removed review counter is still sent, always 0.
    expect(detail.counters).toEqual({ test: 0, lint: 0, ci: 0, review: 0 });
  });

  it('renders the resolved runner model and effort on a todo without a snapshot', async () => {
    seedProjects();
    seedQueue();
    const handle = await start();
    const body = await (await get(handle, '/api/todos/1.md')).text();
    // Since v0.10.0 the item keeps model/effort null and the queue resolves them at run time.
    expect(body).toContain('- Model: litellm/m');
    expect(body).toContain('- Effort: high');
    expect(body).not.toContain('chưa cấu hình');
  });

  it('prints and searches by the resolved runner model in the Markdown snapshot', async () => {
    seedProjects();
    seedQueue();
    const handle = await start();
    const snapshotMd = await (await get(handle, '/api/state.md')).text();
    expect(snapshotMd).toContain('model: litellm/m');
    expect(snapshotMd).not.toContain('model: unconfigured');
    // The search runs through the same resolved value, so a query by it finds the todo.
    const found = await (await get(handle, '/?format=md&q=litellm')).text();
    expect(found).toContain('job-one');
    const miss = await (await get(handle, '/?format=md&q=litellm/missing')).text();
    expect(miss).not.toContain('job-one');
  });

  it('still flags a todo whose queue and project name no model', async () => {
    seedProjects();
    seedQueue();
    const queue = loadTodos(home);
    queue.defaults = { agent: 'pi', model: null, effort: null };
    queue.items[0].state = 'ready';
    queue.items[0].worktreePath = null;
    saveTodos(home, queue);
    const handle = await start();
    const todoMd = await (await get(handle, '/api/todos/1.md')).text();
    expect(todoMd).toContain('- Model: chưa cấu hình');
    expect(todoMd).toContain('- Effort: mặc định');
    const snapshotMd = await (await get(handle, '/api/state.md')).text();
    expect(snapshotMd).toContain('model: unconfigured');
  });

  it('serves one todo as Markdown with notify state and no secrets', async () => {
    seedProjects();
    saveTodos(home, {
      version: 1,
      maxParallel: 2,
      defaults: { agent: 'pi', model: 'litellm/m', effort: 'high' },
      items: [{
        id: 7,
        projects: ['alpha'],
        agent: 'pi',
        model: null,
        effort: null,
        name: 'job-seven',
        brief: 'Objective: x',
        after: [],
        state: 'failed',
        createdAt: '2026-11-30T00:00:00.000Z',
        worktreePath: path.join(home, 'wt', 'job-seven'),
        worktrees: [],
        orcaSessionId: null,
        operationId: null,
        branch: 'feat/IK-7',
        error: 'boom',
        notifyThread: 'thread-7',
        notifyError: 'send failed',
        notifyAttempts: 2,
        lastNotifyAt: '2026-12-03T00:00:00.000Z',
      }],
    });
    const worktree = path.join(home, 'wt', 'job-seven');
    fs.mkdirSync(path.join(worktree, 'plans', 'reports'), { recursive: true });
    fs.writeFileSync(path.join(worktree, 'plans', 'reports', 'handoff-7.md'), '# handoff');
    const handle = await start();

    const res = await get(handle, '/api/todos/7.md');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/markdown');
    expect(res.headers.get('x-robots-tag')).toBe('noindex');
    const body = await res.text();
    expect(body).toContain('# #7 job-seven');
    expect(body).toContain('- Dự án: alpha');
    expect(body).toContain('- Trạng thái: failed');
    expect(body).toContain('- Nhánh: feat/IK-7');
    expect(body).toContain('## Notify');
    expect(body).toContain('thread-7');
    expect(body).toContain('send failed');
    expect(body).not.toContain('## Review');
    expect(body).toContain('handoff-7.md');
    expect(body).toContain('boom');
    expect(body).not.toContain(PASSWORD);

    const missing = await get(handle, '/api/todos/404.md');
    expect(missing.status).toBe(404);
    const denied = await fetch(`http://127.0.0.1:${handle.port}/api/todos/7.md`);
    expect(denied.status).toBe(401);
  });

  it('shows a gave-up report in the one-todo Markdown', async () => {
    seedProjects();
    saveTodos(home, {
      version: 1,
      maxParallel: 2,
      defaults: { agent: 'pi', model: 'litellm/m', effort: 'high' },
      items: [{
        id: 9,
        projects: ['alpha'],
        agent: 'pi',
        model: null,
        effort: null,
        name: 'job-nine',
        brief: 'Objective: x',
        after: [],
        state: 'failed',
        createdAt: '2026-11-30T00:00:00.000Z',
        worktreePath: null,
        worktrees: [],
        orcaSessionId: null,
        operationId: null,
        branch: null,
        error: 'boom',
        notifyThread: 'thread-9',
        notifyError: 'send_id must be 16-80 letters, digits, - or _',
        notifyAttempts: 3,
        lastNotifyAt: '2026-12-04T00:58:00.000Z',
        notifyGaveUp: '2026-12-04T00:59:00.000Z',
      }],
    });
    const handle = await start();
    const body = await (await get(handle, '/api/todos/9.md')).text();
    expect(body).toContain('- Thread: thread-9');
    expect(body).toContain('- Số lần lỗi liên tiếp: 3');
    expect(body).toContain('- Đã bỏ báo chat: 2026-12-04T00:59:00.000Z');
  });

  it('lists actions, events and formats in /llms.txt', async () => {
    seedProjects();
    seedQueue();
    const handle = await start();
    const body = await (await get(handle, '/llms.txt')).text();
    expect(body).toContain('# intec web');
    expect(body).toContain('## Actions');
    expect(body).toContain('/api/todos/<id>/approve');
    expect(body).toContain('/api/todos/<id>/send');
    expect(body).toContain('{ "text": "..." }');
    expect(body).toContain('## Events');
    expect(body).toContain('GET /api/events');
    expect(body).toContain('## Formats');
    expect(body).toContain('/api/todos/<id>.md');
    expect(body).toContain('?fields=');
    expect(body).toContain('?format=md');
  });

  it('narrows /api/state with fields= and view=todos without changing the default shape', async () => {
    seedProjects();
    seedQueue();
    const handle = await start();

    const full = await (await get(handle, '/api/state')).json() as any;
    expect(Object.keys(full).sort()).toEqual(
      ['brokenRuns', 'errors', 'generatedAt', 'projects', 'schemaVersion', 'settings', 'suggestions', 'todos'].sort(),
    );
    // Version 2 dropped the review block, the reviewer model and the reviewer run from every todo.
    expect(full.schemaVersion).toBe('2');
    expect(full.todos[0]).not.toHaveProperty('review');
    expect(full.todos[0]).not.toHaveProperty('reviewRun');
    expect(full.todos[0]).not.toHaveProperty('reviewer');
    expect(full.settings.defaults).not.toHaveProperty('review');

    const fields = await (await get(handle, '/api/state?fields=generatedAt,todos')).json() as any;
    expect(Object.keys(fields).sort()).toEqual(['generatedAt', 'todos']);
    expect(fields.todos[0].name).toBe('job-one');
    expect(fields.todos[0].brief).toBe('Objective: x');

    const runner = await (await get(handle, '/api/state?fields=runner,projects')).json() as any;
    expect(runner.runner).toBe('pi');
    expect(runner.projects[0].name).toBe('alpha');
    expect(Object.keys(runner).sort()).toEqual(['projects', 'runner']);

    const unknown = await get(handle, '/api/state?fields=bogus');
    expect(unknown.status).toBe(400);
    const refused = await unknown.json() as any;
    expect(refused.ok).toBe(false);
    expect(refused.allowed).toContain('todos');
    expect(refused.allowed).toContain('runner');
    const blank = await get(handle, '/api/state?fields=');
    expect(blank.status).toBe(400);

    const slim = await (await get(handle, '/api/state?view=todos')).json() as any;
    expect(Object.keys(slim).sort()).toEqual(['generatedAt', 'schemaVersion', 'todos']);
    expect(slim.schemaVersion).toBe('2');
    expect(Object.keys(slim.todos[0]).sort()).toEqual(
      ['attention', 'id', 'name', 'notify', 'projects', 'state', 'updatedAt'].sort(),
    );
    expect(slim.todos[0]).toMatchObject({ id: 1, name: 'job-one', state: 'done', attention: 'approve' });
    expect(slim.todos[0].notify).toEqual({ error: null });
  });

  it('renders the dashboard page as Markdown and JSON for the current filter', async () => {
    seedProjects();
    saveTodos(home, {
      version: 1,
      maxParallel: 2,
      defaults: { agent: 'pi', model: 'litellm/m', effort: 'high' },
      items: [
        {
          id: 1, projects: ['alpha'], agent: 'pi', model: null, effort: null, name: 'job-one',
          brief: 'Objective: x', after: [], state: 'done', createdAt: '2026-11-30T00:00:00.000Z',
          worktreePath: null, worktrees: [], orcaSessionId: null, operationId: null, branch: null, error: null,
        },
        {
          id: 2, projects: ['alpha'], agent: 'pi', model: null, effort: null, name: 'job-two',
          brief: 'Objective: y', after: [], state: 'failed', createdAt: '2026-11-30T01:00:00.000Z',
          worktreePath: null, worktrees: [], orcaSessionId: null, operationId: null, branch: null, error: 'boom',
        },
      ],
    });
    const handle = await start();

    const filtered = await get(handle, '/?format=md&filter=problem');
    expect(filtered.status).toBe(200);
    expect(filtered.headers.get('content-type')).toContain('text/markdown');
    const body = await filtered.text();
    expect(body).toContain('# intec web — todos (problem)');
    expect(body).toContain('| # | Dự án | Tiêu đề | Trạng thái | Cập nhật |');
    expect(body).toContain('job-two');
    expect(body).toContain('filter=problem');
    expect(body).not.toContain('job-one');

    const all = await (await get(handle, '/?view=todos&format=md')).text();
    expect(all).toContain('job-one');
    expect(all).toContain('job-two');

    const searched = await (await get(handle, '/?format=md&q=job-two&sort=id&dir=asc')).text();
    expect(searched).toContain('job-two');
    expect(searched).not.toContain('job-one');
    expect(searched).toContain('sort=id asc');

    const otherProject = await (await get(handle, '/?format=md&project=beta')).text();
    expect(otherProject).toContain('Không có todo nào khớp bộ lọc này.');

    const json = await (await get(handle, '/?format=json&filter=problem')).json() as any;
    expect(Object.keys(json).sort()).toEqual(['generatedAt', 'schemaVersion', 'todos']);
    expect(json.schemaVersion).toBe('2');
    expect(Object.keys(json.todos[0]).sort()).toEqual(
      ['attention', 'id', 'name', 'notify', 'projects', 'state', 'updatedAt'].sort(),
    );
    expect(json.todos.map((todo: any) => todo.id)).toEqual([2]);
    expect(json.todos[0].attention).toBe('failed');
  });

  it('escapes table pipes and fences error text so the Markdown stays parseable', async () => {
    seedProjects();
    saveTodos(home, {
      version: 1,
      maxParallel: 2,
      defaults: { agent: 'pi', model: 'litellm/m', effort: 'high' },
      items: [{
        id: 1, projects: ['alpha'], agent: 'pi', model: null, effort: null, name: 'pipe|name',
        brief: 'Objective: x', after: [], state: 'failed', createdAt: '2026-11-30T00:00:00.000Z',
        worktreePath: null, worktrees: [], orcaSessionId: null, operationId: null, branch: null,
        error: 'bad ``` fence',
      }],
    });
    const handle = await start();

    const page = await (await get(handle, '/?format=md')).text();
    expect(page).toContain('pipe\\|name');
    expect(page).toContain('bad ``` fence');

    const md = await (await get(handle, '/api/todos/1.md')).text();
    expect(md).toContain('````');
    expect(md).toContain('bad ``` fence');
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
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/events`, {
      headers: { cookie: cookieHeader(handle) },
      signal: controller.signal,
    });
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

  it('refetches a cache that is older than a change to the pi config', () => {
    const agentDir = path.join(home, 'pi-agent');
    fs.mkdirSync(agentDir, { recursive: true });
    let calls = 0;
    const run = () => {
      calls++;
      return 'provider  model  context  max-out  thinking  images\nfake  m  1M  64K  yes  no\n';
    };
    const fetchedAt = Date.parse('2026-01-01T00:00:00Z');
    loadModels({ home, agentDir, run, now: () => fetchedAt });
    loadModels({ home, agentDir, run, now: () => fetchedAt + 1000 });
    expect(calls).toBe(1);
    const config = path.join(agentDir, 'models.json');
    fs.writeFileSync(config, '{"providers":{}}');
    fs.utimesSync(config, new Date(fetchedAt + 500), new Date(fetchedAt + 500));
    expect(piConfigChangedSince(agentDir, new Date(fetchedAt).toISOString())).toBe(true);
    loadModels({ home, agentDir, run, now: () => fetchedAt + 1000 });
    expect(calls).toBe(2);
  });

  it('names a custom provider that pi dropped because its API key variable is unset', () => {
    const agentDir = path.join(home, 'pi-agent');
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({
      providers: {
        omni: { apiKey: '$OMNI_TEST_KEY', models: [{ id: 'a' }] },
        fake: { apiKey: '$FAKE_TEST_KEY', models: [{ id: 'm' }] },
        literal: { apiKey: 'sk-literal', models: [{ id: 'x' }] },
      },
    }));
    const run = () => 'provider  model  context  max-out  thinking  images\nfake  m  1M  64K  yes  no\n';
    const missing = loadModels({ home, agentDir, env: {}, run, refresh: true });
    expect(missing.models).toHaveLength(1);
    expect(missing.error).toMatch(/omni \(cần OMNI_TEST_KEY\)/);
    expect(missing.error).not.toMatch(/fake|literal/);
    const present = loadModels({ home, agentDir, env: { OMNI_TEST_KEY: 'set' }, run, refresh: true });
    expect(present.error).toBeNull();
  });

  it('runs pi through INTEC_PI_COMMAND when the server has no explicit command', async () => {
    const previous = process.env.INTEC_PI_COMMAND;
    process.env.INTEC_PI_COMMAND = '/fake/bin/pi';
    const seen: string[] = [];
    try {
      const handle = await start({
        piCommand: undefined,
        modelRun: (cmd) => {
          seen.push(cmd);
          return 'provider  model  context  max-out  thinking  images\nfake  m  1M  64K  yes  no\n';
        },
      });
      const res = await get(handle, '/api/models?refresh=1');
      expect(res.status).toBe(200);
      expect(seen).toEqual(['/fake/bin/pi']);
      const body = await res.json() as { models: unknown[] };
      expect(body.models).toHaveLength(1);
    } finally {
      if (previous === undefined) delete process.env.INTEC_PI_COMMAND;
      else process.env.INTEC_PI_COMMAND = previous;
    }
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

  it('patches one project runner config through the API and returns 400 for an unknown project', async () => {
    const file = registryPath(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `# keep comment\nversion: 1\nsessions:\n  - name: alpha\n    cwd: ~/repos/alpha\n    role: dev\n    runner: { stopAfterDone: true, idleGraceSec: 120 }\n`);
    const handle = await start();
    const origin = `http://127.0.0.1:${handle.port}`;
    const post = (body: unknown) => get(handle, '/api/projects/config', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    const saved = await post({
      name: 'alpha',
      runner: { agent: 'pi', model: 'litellm/m', effort: 'high', skill: 'ak-vibe   --beta' },
    });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ ok: true, changed: true });
    let reg = loadRegistry(home)!;
    expect(reg.sessions[0].runner).toEqual({
      stopAfterDone: true, idleGraceSec: 120, agent: 'pi', model: 'litellm/m', effort: 'high', skill: 'ak-vibe --beta',
    });
    expect(fs.readFileSync(file, 'utf-8')).toContain('# keep comment');

    const cleared = await post({ name: 'alpha', runner: { model: null, skill: null } });
    expect(cleared.status).toBe(200);
    reg = loadRegistry(home)!;
    expect(reg.sessions[0].runner).toEqual({ stopAfterDone: true, idleGraceSec: 120, agent: 'pi', effort: 'high' });

    const unknown = await post({ name: 'missing', runner: { model: 'x' } });
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({ ok: false });
    const badType = await post({ name: 'alpha', runner: { model: 42 } });
    expect(badType.status).toBe(400);
  });

  it('refuses review and an invalid skill on the project config API without writing', async () => {
    const file = registryPath(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'version: 1\nsessions:\n  - name: alpha\n    cwd: ~/repos/alpha\n    role: dev\n    runner: { skill: ak-cook }\n');
    const before = fs.readFileSync(file, 'utf-8');
    const handle = await start();
    const origin = `http://127.0.0.1:${handle.port}`;
    const post = (body: unknown) => get(handle, '/api/projects/config', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    for (const body of [
      { name: 'alpha', review: { model: 'devin/swe-2.1' } },
      { name: 'alpha', review: null },
      { name: 'alpha', runner: { model: 'litellm/m' }, review: null },
    ]) {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/review đã bỏ/);
    }
    for (const runner of [{ skill: 'ak-cook\nrm -rf /' }, { skill: 'ak-cook beta' }, { skill: 7 }, { stopAfterDone: false }]) {
      const res = await post({ name: 'alpha', runner });
      expect(res.status).toBe(400);
    }
    expect(fs.readFileSync(file, 'utf-8')).toBe(before);
  });
});
const PUBLIC_HOST = 'intec.example.com';

function publicSet(...hosts: string[]): Set<string> {
  return new Set(normalizePublicHosts(hosts));
}

/** Reads SSE chunks until the predicate matches or the budget runs out. */
async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (text: string) => boolean,
  timeoutMs: number,
): Promise<string> {
  const decoder = new TextDecoder();
  const deadline = Date.now() + timeoutMs;
  let text = '';
  while (Date.now() < deadline) {
    const chunk = await Promise.race([
      reader.read(),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), Math.max(1, deadline - Date.now()))),
    ]);
    if (chunk === 'timeout') break;
    if (chunk.done) break;
    text += decoder.decode(chunk.value);
    if (predicate(text)) break;
  }
  return text;
}

/** True when the server closed the stream before the budget ran out. */
function endsWithin(reader: ReadableStreamDefaultReader<Uint8Array>, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    const pump = (): void => {
      reader.read().then((chunk) => {
        if (chunk.done) {
          clearTimeout(timer);
          resolve(true);
          return;
        }
        pump();
      }).catch(() => {
        clearTimeout(timer);
        resolve(true);
      });
    };
    pump();
  });
}

/**
 * An open stream that never loses a chunk: one read loop runs for the whole test, so counting
 * frames over several poll ticks is reliable instead of racing a promise per read.
 */
async function openStream(handle: WebServerHandle) {
  const controller = new AbortController();
  const res = await fetch(`http://127.0.0.1:${handle.port}/api/events`, {
    headers: { cookie: cookieHeader(handle) },
    signal: controller.signal,
  });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const pump = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value);
    }
  })().catch(() => {});
  const frames = (text = buffer): number => text
    .split('\n')
    .filter((line) => line.startsWith('data: ')).length;
  const waitFor = async (predicate: (text: string) => boolean, timeoutMs: number): Promise<string> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate(buffer)) return buffer;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return buffer;
  };
  return {
    frames,
    text: (): string => buffer,
    waitFor,
    close: async (): Promise<void> => {
      controller.abort();
      await pump;
    },
  };
}

/** The built frontend is produced by Vite; the PWA files live in `public/` and are copied as is. */
function seedPwaAssets(): void {
  const source = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'public');
  fs.cpSync(source, webRoot, { recursive: true });
}

describe('public host allowlist', () => {
  it('canonicalizes both sides: bare host, :443, uppercase and one trailing dot', () => {
    expect(canonicalPublicAuthority('INTEC.Example.com')).toBe(PUBLIC_HOST);
    expect(canonicalPublicAuthority('intec.example.com.')).toBe(PUBLIC_HOST);
    expect(canonicalPublicAuthority('intec.example.com.:443')).toBe(PUBLIC_HOST);
    expect(canonicalPublicAuthority('intec.example.com:443')).toBe(PUBLIC_HOST);
    expect(canonicalPublicAuthority('intec.example.com:8443')).toBe('intec.example.com:8443');
    expect(canonicalPublicAuthority('intec.example.com.:8443')).toBe('intec.example.com:8443');
    expect(canonicalPublicAuthority('intec.example.com:0')).toBeNull();
    expect(canonicalPublicAuthority('intec.example.com:65536')).toBeNull();

    const bare = publicSet(PUBLIC_HOST);
    expect(publicHostAllowedIn(bare, PUBLIC_HOST)).toBe(true);
    expect(publicHostAllowedIn(bare, `${PUBLIC_HOST}:443`)).toBe(true);
    expect(publicHostAllowedIn(bare, `${PUBLIC_HOST}.`)).toBe(true);
    expect(publicHostAllowedIn(bare, `${PUBLIC_HOST}:8443`)).toBe(false);
    expect(publicHostAllowedIn(publicSet(`${PUBLIC_HOST}:8443`), `${PUBLIC_HOST}:8443`)).toBe(true);
    expect(publicHostAllowedIn(publicSet(`${PUBLIC_HOST}:8443`), PUBLIC_HOST)).toBe(false);
  });

  it('keeps `:443` and the bare host as one entry and dedupes repeats in order', () => {
    expect(normalizePublicHosts(['INTEC.example.com:443', 'intec.example.com', 'intec.example.com.:443']))
      .toEqual([PUBLIC_HOST]);
    expect(normalizePublicHosts(['b.example', 'a.example', 'b.example:443'])).toEqual(['b.example', 'a.example']);
  });

  it('does not accept any public host when the flag is absent', () => {
    const local = allowedAuthorities({ host: DEFAULT_HOST, port: PORT, addresses: [] });
    expect(hostAllowedFor(local, new Set(), PUBLIC_HOST)).toBe(false);
    expect(hostAllowedFor(local, new Set(), `${PUBLIC_HOST}:443`)).toBe(false);
    expect(hostAllowedFor(local, new Set(), `127.0.0.1:${PORT}`)).toBe(true);
    // The loopback allowlist itself is unchanged.
    expect(hostAllowedIn(local, `127.0.0.1:${PORT}`)).toBe(true);
    expect(hostAllowedIn(local, PUBLIC_HOST)).toBe(false);
  });

  it('accepts an https Origin only for a public host and http only for a local one', () => {
    const local = allowedAuthorities({ host: DEFAULT_HOST, port: PORT, addresses: [] });
    const publicAllowed = publicSet(PUBLIC_HOST);
    expect(originAllowedIn(local, `https://${PUBLIC_HOST}`, publicAllowed)).toBe(true);
    expect(originAllowedIn(local, `https://${PUBLIC_HOST}:443`, publicAllowed)).toBe(true);
    expect(originAllowedIn(local, `http://${PUBLIC_HOST}`, publicAllowed)).toBe(false);
    expect(originAllowedIn(local, `http://127.0.0.1:${PORT}`, publicAllowed)).toBe(true);
    expect(originAllowedIn(local, `https://127.0.0.1:${PORT}`, publicAllowed)).toBe(false);
    expect(originAllowedIn(local, `https://${PUBLIC_HOST}/path`, publicAllowed)).toBe(false);
    expect(originAllowedIn(local, `https://${PUBLIC_HOST}:8443`, publicAllowed)).toBe(false);
    // The legacy two-argument call still refuses https entirely.
    expect(originAllowedIn(local, `https://${PUBLIC_HOST}`)).toBe(false);
    expect(originAllowedIn(local, `http://${PUBLIC_HOST}`)).toBe(false);
  });

  it('rejects every malformed value at the CLI edge with one readable line', () => {
    const bad = [
      '', '   ', 'https://intec.example.com', 'http://intec.example.com', 'intec.example.com/x',
      'intec.example.com?x=1', 'intec.example.com#x', 'user@intec.example.com', '*.example.com',
      'intec example.com', 'intec\texample.com', 'intec\nexample.com', '"intec.example.com"',
      "intec.example.com'", 'intec.example.com\\x', 'intec.example.com$', 'intec.example.com%41',
      'intec.example.com:0', 'intec.example.com:65536', 'intec.example.com:abc', 'intec.example.com:',
      '[::1]:443', 'intec..example.com', '-intec.example.com', 'intec-.example.com', 'intec_example.com',
      `${'a'.repeat(64)}.example.com`,
    ];
    for (const value of bad) {
      const attempt = (): string[] => assertPublicHosts([value]);
      expect(attempt, JSON.stringify(value)).toThrow(/không hợp lệ/);
      try {
        attempt();
      } catch (e) {
        // One line, names the offending value, and never uses an em-dash.
        expect((e as Error).message).not.toContain('\n');
        expect((e as Error).message).not.toContain('—');
      }
    }
    expect(assertPublicHosts(['127.0.0.1:8443', 'intec.example.com.']))
      .toEqual(['127.0.0.1:8443', PUBLIC_HOST]);
  });

  it('stops `intec web start` before a process or a state file exists', async () => {
    const { web } = await import('../src/commands.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-web-badhost-'));
    try {
      await expect(web(dir, { 'public-host': 'https://x.example' }, ['start'], { 'public-host': ['https://x.example'] }))
        .rejects.toThrow(/không hợp lệ/);
      expect(fs.existsSync(path.join(dir, '.local', 'state', 'intec', 'web.json'))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('public host over HTTP', () => {
  it('serves /login for the declared host, including :443 and a trailing dot', async () => {
    const handle = await start({ publicHosts: [PUBLIC_HOST] });
    for (const host of [PUBLIC_HOST, `${PUBLIC_HOST}:443`, `${PUBLIC_HOST}.`]) {
      const res = await raw(handle, { pathname: '/login', host });
      expect(res.status, host).toBe(200);
      expect(res.body).toContain('/manifest.webmanifest');
    }
    expect((await raw(handle, { pathname: '/login', host: 'evil.example' })).status).toBe(403);
    const foreignPost = await raw(handle, {
      method: 'POST',
      pathname: '/login',
      host: 'evil.example',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password: PASSWORD }).toString(),
    });
    expect(foreignPost.status).toBe(403);
    expect(foreignPost.headers['set-cookie']).toBeUndefined();
  });

  it('matches a non-default port only when it was declared', async () => {
    const handle = await start({ publicHosts: [`${PUBLIC_HOST}:8443`] });
    expect((await raw(handle, { pathname: '/login', host: `${PUBLIC_HOST}:8443` })).status).toBe(200);
    expect((await raw(handle, { pathname: '/login', host: PUBLIC_HOST })).status).toBe(403);
  });

  it('sets a Secure cookie on a public login and a plain one on loopback', async () => {
    const handle = await start({ publicHosts: [PUBLIC_HOST] });
    const ok = await raw(handle, {
      method: 'POST',
      pathname: '/login',
      host: PUBLIC_HOST,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password: PASSWORD }).toString(),
    });
    expect(ok.status).toBe(303);
    const cookie = String(ok.headers['set-cookie']);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).toMatch(/; Secure/);

    const loopback = await fetch(`http://127.0.0.1:${handle.port}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password: PASSWORD }).toString(),
      redirect: 'manual',
    });
    expect(loopback.status).toBe(303);
    expect(String(loopback.headers.get('set-cookie'))).not.toContain('Secure');
  });

  it('rejects an http Origin on a public host and an https Origin on loopback', async () => {
    const handle = await start({ publicHosts: [PUBLIC_HOST] });
    const login = (host: string | undefined, origin: string) => raw(handle, {
      method: 'POST',
      pathname: '/login',
      host,
      headers: { origin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password: PASSWORD }).toString(),
    });
    expect((await login(PUBLIC_HOST, `http://${PUBLIC_HOST}`)).status).toBe(403);
    expect((await login(PUBLIC_HOST, `https://${PUBLIC_HOST}`)).status).toBe(303);
    expect((await login(undefined, `https://127.0.0.1:${handle.port}`)).status).toBe(403);
    expect((await login(undefined, `http://127.0.0.1:${handle.port}`)).status).toBe(303);
  });

  it('keeps /healthz and the control endpoint loopback only', async () => {
    const handle = await start({ publicHosts: [PUBLIC_HOST] });
    expect((await raw(handle, { pathname: '/healthz', host: PUBLIC_HOST })).status).toBe(403);
    for (const header of ['x-forwarded-for', 'cf-connecting-ip', 'forwarded']) {
      const res = await raw(handle, { pathname: '/healthz', headers: { [header]: 'for=203.0.113.9' } });
      expect(res.status, header).toBe(403);
      expect(res.body).toBe('forbidden');
      expect(res.body).not.toContain(String(process.pid));
    }

    const state = readWebState(home)!;
    const viaPublic = await raw(handle, {
      method: 'POST',
      pathname: CONTROL_SHUTDOWN_PATH,
      host: PUBLIC_HOST,
      headers: { [CONTROL_HEADER]: state.controlKey },
    });
    expect(viaPublic.status).toBe(403);
    const viaProxy = await raw(handle, {
      method: 'POST',
      pathname: CONTROL_SHUTDOWN_PATH,
      headers: { [CONTROL_HEADER]: state.controlKey, 'x-forwarded-for': '203.0.113.9' },
    });
    expect(viaProxy.status).toBe(403);
    // Both refusals left the process running and answering on loopback.
    expect((await raw(handle, { pathname: '/healthz' })).status).toBe(200);
  });
});

describe('live stream', () => {
  it('closes an open stream as soon as the password changes', async () => {
    const handle = await start({ sseHeartbeatMs: 25, pollMs: 60_000 });
    const cookie = cookieHeader(handle);
    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/events`, {
      headers: { cookie },
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    await reader.read();

    setPassword(home, 'a-brand-new-password');
    const ended = await endsWithin(reader, 4000);
    controller.abort();
    expect(ended).toBe(true);
    const after = await fetch(`http://127.0.0.1:${handle.port}/api/state`, { headers: { cookie } });
    expect(after.status).toBe(401);
  });

  it('writes a keepalive comment so a tunnel does not cut the stream', async () => {
    const handle = await start({ sseHeartbeatMs: 25, pollMs: 60_000 });
    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/events`, {
      headers: { cookie: cookieHeader(handle) },
      signal: controller.signal,
    });
    const reader = res.body!.getReader();
    const text = await readUntil(reader, (chunk) => chunk.includes(': keepalive'), 4000);
    controller.abort();
    expect(text).toContain(': keepalive');
  });

  it('sends a frame only when the data changes, not on every poll tick', async () => {
    seedProjects();
    seedQueue();
    const handle = await start({ pollMs: 40 });
    const stream = await openStream(handle);
    await stream.waitFor((text) => text.includes('data: '), 4000);
    // Several ticks with an unchanged queue: a fresh `generatedAt` alone must not count as news.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(stream.frames()).toBe(1);

    // One real change is worth exactly one frame, and the ticks after it stay quiet.
    const queue = loadTodos(home)!;
    queue.items[0] = { ...queue.items[0], state: 'ready' };
    saveTodos(home, queue);
    await stream.waitFor((text) => stream.frames(text) === 2, 4000);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(stream.frames()).toBe(2);
    expect(stream.text()).toContain('"state":"ready"');

    // The frame is still the whole snapshot; only the minted timestamp stays out of the change key.
    const line = stream.text().split('\n').filter((entry) => entry.startsWith('data: ')).pop()!;
    const frame = JSON.parse(line.slice('data: '.length)) as { generatedAt: string; todos: unknown };
    const state = await (await get(handle, '/api/state')).json() as { generatedAt: string; todos: unknown };
    expect(Object.keys(frame)).toEqual(Object.keys(state));
    expect(frame.todos).toEqual(state.todos);
    expect(new Date(frame.generatedAt).toISOString()).toBe(frame.generatedAt);
    await stream.close();
  });
});

describe('stream wiring', () => {
  /** A response whose `write` always reports a full buffer, like a socket nobody reads. */
  function response(accepts: boolean): http.ServerResponse & { ended: boolean; chunks: string[] } {
    const res = new EventEmitter() as unknown as http.ServerResponse & { ended: boolean; chunks: string[] };
    res.chunks = [];
    res.ended = false;
    res.writeHead = (() => res) as unknown as http.ServerResponse['writeHead'];
    res.write = ((chunk: string) => {
      res.chunks.push(chunk);
      return accepts;
    }) as unknown as http.ServerResponse['write'];
    res.end = (() => {
      res.ended = true;
      return res;
    }) as unknown as http.ServerResponse['end'];
    return res;
  }

  function wiring(res: http.ServerResponse, clients: Set<SseClient>, hooks: { stops: () => void; logs: string[] }): StreamWiring {
    return {
      req: new EventEmitter() as unknown as http.IncomingMessage,
      res,
      session: 'session-token',
      clients,
      startPolling: () => {},
      stopPolling: () => hooks.stops(),
      log: (line) => hooks.logs.push(line),
      openingFrame: () => ({ key: '{}', text: 'data: {}\n\n' }),
    };
  }

  it('drops a stuck client, forgets it and stops polling when nobody is left', () => {
    const clients = new Set<SseClient>();
    const logs: string[] = [];
    let stops = 0;
    const client = attachStream(wiring(response(false), clients, { stops: () => { stops += 1; }, logs }));
    expect(clients.size).toBe(1);
    expect(stops).toBe(0);

    // Three broadcast ticks against a socket that always reports backpressure.
    for (let tick = 1; tick <= 3; tick += 1) client.send(`data: ${tick}\n\n`);

    expect(client.isClosed).toBe(true);
    expect(clients.size).toBe(0);
    expect(stops).toBe(1);
    expect(logs).toEqual(['sse: ngắt client đọc chậm — bộ đệm SSE vượt ngưỡng']);
  });

  it('keeps polling while another client is still listening', () => {
    const clients = new Set<SseClient>();
    const logs: string[] = [];
    let stops = 0;
    const healthy = attachStream(wiring(response(true), clients, { stops: () => { stops += 1; }, logs }));
    const stuck = attachStream(wiring(response(false), clients, { stops: () => { stops += 1; }, logs }));
    expect(clients.size).toBe(2);

    for (let tick = 1; tick <= 3; tick += 1) stuck.send(`data: ${tick}\n\n`);

    expect(stuck.isClosed).toBe(true);
    expect(clients.size).toBe(1);
    expect(clients.has(healthy)).toBe(true);
    expect(stops).toBe(0);
  });
});

describe('PWA assets and headers', () => {
  it('serves the manifest with the whole install contract', async () => {
    seedPwaAssets();
    const handle = await start();
    const res = await fetch(`http://127.0.0.1:${handle.port}/manifest.webmanifest`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/manifest+json; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    const manifest = await res.json() as any;
    expect(manifest).toMatchObject({
      id: '/',
      scope: '/',
      start_url: '/',
      display: 'standalone',
      lang: 'vi',
      name: 'intec web',
      short_name: 'intec web',
      background_color: '#101218',
      theme_color: '#101218',
    });
    expect(typeof manifest.description).toBe('string');
    expect(manifest.icons.map((icon: any) => `${icon.sizes}:${icon.purpose}`))
      .toEqual(['192x192:any', '512x512:any', '512x512:maskable']);
    for (const icon of manifest.icons) expect(icon.type).toBe('image/png');
  });

  it('serves the worker uncached with its scope header and the icons for a day', async () => {
    seedPwaAssets();
    const handle = await start();
    const sw = await fetch(`http://127.0.0.1:${handle.port}/sw.js`);
    expect(sw.status).toBe(200);
    expect(sw.headers.get('content-type')).toContain('text/javascript');
    expect(sw.headers.get('cache-control')).toBe('no-store');
    expect(sw.headers.get('service-worker-allowed')).toBe('/');
    expect(await sw.text()).toContain('intec-web-');

    const offline = await fetch(`http://127.0.0.1:${handle.port}/offline.html`);
    expect(offline.status).toBe(200);
    expect(offline.headers.get('cache-control')).toBe('no-cache');
    expect(await offline.text()).toContain('Thử kết nối lại');

    for (const pathname of ['/icons/icon-192.png', '/icons/icon-512-maskable.png', '/apple-touch-icon.png', '/favicon.svg']) {
      const res = await fetch(`http://127.0.0.1:${handle.port}${pathname}`);
      expect(res.status, pathname).toBe(200);
      expect(res.headers.get('cache-control')).toBe('public, max-age=86400');
    }
  });

  it('never answers a missing file with the single page shell', async () => {
    seedPwaAssets();
    const handle = await start();
    for (const pathname of ['/icons/missing.png', '/foo.png', '/manifest.webmanifest.bak']) {
      const res = await get(handle, pathname);
      expect(res.status, pathname).toBe(404);
      expect(res.headers.get('content-type')).toContain('text/plain');
      expect(await res.text()).not.toContain('<title>');
    }
    // A public path is a 404 even without a session, never a redirect or the shell.
    const anonymous = await fetch(`http://127.0.0.1:${handle.port}/icons/missing.png`, { redirect: 'manual' });
    expect(anonymous.status).toBe(404);
    expect(await anonymous.text()).not.toContain('<title>');
    // A page route without an extension is still the SPA once the session is valid.
    const app = await get(handle, '/todos/42');
    expect(app.status).toBe(200);
    expect(await app.text()).toContain('dashboard');
  });

  it('adds CSP, framing, nosniff and noindex to the app shell', async () => {
    seedPwaAssets();
    const handle = await start();
    const res = await get(handle, '/');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("manifest-src 'self'");
    expect(csp).toContain("worker-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('x-robots-tag')).toBe('noindex');

    const asset = await fetch(`http://127.0.0.1:${handle.port}/assets/app.js`);
    expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(asset.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('gives /login its own CSP with the manifest and icons but no script', async () => {
    const handle = await start();
    const page = await fetch(`http://127.0.0.1:${handle.port}/login`);
    expect(page.status).toBe(200);
    const csp = page.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("manifest-src 'self'");
    expect(csp).toContain("img-src 'self'");
    expect(csp).not.toContain('script-src');
    expect(page.headers.get('x-content-type-options')).toBe('nosniff');
    expect(page.headers.get('referrer-policy')).toBe('no-referrer');

    const html = await page.text();
    expect(html).toContain('viewport-fit=cover');
    expect(html).toContain('apple-mobile-web-app-capable');
    expect(html).toContain('mobile-web-app-capable');
    expect(html).toContain('black-translucent');
    expect(html).toContain('rel="manifest"');
    expect(html).toContain('sizes="180x180"');
    expect(html).toContain('theme-color');
    expect(html).toContain('font-size:16px');
    expect(html).toContain('safe-area-inset-top');
    expect(html).toContain('intec web · Đăng nhập');
    expect(html).not.toContain('—');
  });
});

describe('capacity api', () => {
  /** One running worker, so the monitor has a live agent with a process tree. */
  function seedLiveQueue(): void {
    const queue: TodoQueue = {
      version: 1,
      maxParallel: 2,
      defaults: { agent: 'pi', model: 'litellm/m', effort: 'high' },
      items: [{
        id: 1,
        projects: ['alpha'],
        agent: 'pi',
        model: 'litellm/m',
        effort: null,
        name: 'job-one',
        brief: 'Objective: x',
        after: [],
        state: 'running',
        createdAt: '2026-11-30T00:00:00.000Z',
        worktreePath: path.join(home, 'wt', 'job-one'),
        orcaSessionId: 's-1',
        operationId: 'op-1',
        branch: 'feat/x',
        error: null,
      }],
    };
    saveTodos(home, queue);
  }

  function capacityRun(): OrcaRun {
    return (_cmd, args) => {
      if (args[0] === 'repo' && args[1] === 'list') return JSON.stringify({ ok: true, result: { repos: repos() } });
      if (args[0] === 'agent' && args[1] === 'list') return JSON.stringify({ ok: true, result: { agents: [] } });
      if (args[0] === 'terminal' && args[1] === 'list') {
        return JSON.stringify({
          ok: true,
          result: { terminals: [{ handle: 'term_pi', agentIdentity: 'pi', connected: true, writable: true }] },
        });
      }
      throw new Error(`unexpected orca call: ${args.join(' ')}`);
    };
  }

  async function startCapacity(options: Partial<Parameters<typeof startWebServer>[0]> = {}): Promise<WebServerHandle> {
    seedProjects();
    seedLiveQueue();
    return start({
      run: capacityRun(),
      capacityIntervalMs: 20,
      capacityPidsOf: () => [4242],
      capacityRssMb: () => 512,
      hostMemory: () => ({ totalMb: 16_000, availableMb: 4_000, psiSome10: 1.5 }),
      ...options,
    });
  }

  it('refuses an anonymous read of /api/capacity', async () => {
    const handle = await startCapacity();
    const res = await raw(handle, { pathname: '/api/capacity' });
    expect(res.status).toBe(401);
  });

  it('answers the same shape as the SSE event names', async () => {
    const handle = await startCapacity();
    const res = await get(handle, '/api/capacity');
    expect(res.status).toBe(200);
    const payload = await res.json() as any;
    expect(payload.schemaVersion).toBe('1');
    expect(Object.keys(payload).sort()).toEqual(
      ['agents', 'budget', 'containers', 'cpuBudget', 'disk', 'generatedAt', 'host', 'schemaVersion', 'slice', 'slots'],
    );
    expect(payload.host).toEqual({ totalMb: 16_000, availableMb: 4_000, psiSome10: 1.5 });
    expect(payload.agents).toEqual([{
      todoId: 1,
      agent: 'pi',
      model: 'litellm/m',
      rssMb: 512,
      estimateMb: 700,
      source: 'default',
      state: 'running',
    }]);
    expect(payload.budget).toEqual({ agentMemoryBudgetMb: 8 * 1024, reservedMb: 700 });
    expect(JSON.stringify(payload)).not.toContain(home);
  });

  it('drops the RSS to 0 when the agent vanishes between samples, without failing', async () => {
    let pids: number[] = [4242];
    const handle = await startCapacity({ capacityPidsOf: () => pids, capacityRssMb: (list) => list.length * 512 });
    expect(((await (await get(handle, '/api/capacity')).json()) as any).agents[0].rssMb).toBe(512);

    pids = [];
    await new Promise((resolve) => setTimeout(resolve, 60));
    const after = (await (await get(handle, '/api/capacity')).json()) as any;
    expect(after.agents[0].rssMb).toBe(0);
    expect(after.agents[0].state).toBe('running');
  });

  it('emits a capacity event on the existing stream within one tick', async () => {
    const handle = await startCapacity();
    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/events`, {
      headers: { cookie: cookieHeader(handle) },
      signal: controller.signal,
    });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let seen = '';
    for (let i = 0; i < 20 && !seen.includes('event: capacity'); i += 1) {
      const { value, done } = await reader.read();
      if (done) break;
      seen += decoder.decode(value);
    }
    controller.abort();
    expect(seen).toContain('event: capacity');
    const frame = seen.slice(seen.indexOf('event: capacity'));
    const data = JSON.parse(frame.slice(frame.indexOf('data: ') + 6).split('\n')[0]);
    expect(data.schemaVersion).toBe('1');
    expect(data.agents[0].todoId).toBe(1);
  });
});

describe('mcp over http', () => {
  const rpc = (method: string, id: number | null = 1) => JSON.stringify({ jsonrpc: '2.0', ...(id === null ? {} : { id }), method });
  const post = (handle: WebServerHandle, headers: Record<string, string>, body: string) =>
    fetch(`http://127.0.0.1:${handle.port}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });

  it('đòi Bearer token: không token, token sai và cookie phiên đều bị từ chối', async () => {
    const handle = await start();
    expect((await post(handle, {}, rpc('tools/list'))).status).toBe(401);
    expect((await post(handle, { authorization: 'Bearer intec_mcp_wrong' }, rpc('tools/list'))).status).toBe(401);
    const cookie = `${SESSION_COOKIE}=${issueSession(JSON.parse(fs.readFileSync(path.join(home, '.config', 'intec', 'web.json'), 'utf-8')).secret)}`;
    expect((await post(handle, { cookie }, rpc('tools/list'))).status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${handle.port}/mcp`)).status).toBe(405);
  });

  it('token đúng gọi được initialize và tools/list; notification trả 202; origin lạ bị chặn', async () => {
    const handle = await start();
    const { token } = createToken(home, 'test');
    const auth = { authorization: `Bearer ${token}` };
    const list = await post(handle, auth, rpc('tools/list'));
    expect(list.status).toBe(200);
    const body = (await list.json()) as { result: { tools: { name: string }[] } };
    expect(body.result.tools.map((t) => t.name)).toContain('todo_add');
    expect((await post(handle, auth, rpc('notifications/initialized', null))).status).toBe(202);
    expect((await post(handle, { ...auth, origin: 'http://evil.example' }, rpc('tools/list'))).status).toBe(403);
  });

  it('API quản lý token cần cookie phiên, và không bao giờ trả lại hash', async () => {
    const handle = await start();
    expect((await fetch(`http://127.0.0.1:${handle.port}/api/mcp/tokens`)).status).toBe(401);
    const created = await (await get(handle, '/api/mcp/tokens', { method: 'POST', body: JSON.stringify({ label: 'ui' }) })).json() as { token: string; info: { id: string } };
    expect(created.token.startsWith('intec_mcp_')).toBe(true);
    const listed = await (await get(handle, '/api/mcp/tokens')).text();
    expect(listed).toContain('"ui"');
    expect(listed).not.toContain(created.token);
    expect(listed).not.toContain('hash');
  });
});
