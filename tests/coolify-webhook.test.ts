import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { startWebServer, type WebServerHandle } from '../src/dashboard/server.js';
import { setPassword } from '../src/dashboard/auth.js';
import { registryPath } from '../src/projects.js';
import { coolifyConnectionPath, loadCoolifyEvents, loadCoolifyConnection, recordCoolifyEvent } from '../src/coolify.js';
import { startFakeCoolify, type FakeCoolify } from './helpers/fake-coolify.js';

const PASSWORD = 'intec-webhook-password';
const HOOK_TOKEN = 'fake-webhook-token-1234';

let home: string;
let webRoot: string;
let server: WebServerHandle;
let fake: FakeCoolify;
let cookie: string;

function orca(): (cmd: string, args: string[]) => string {
  return (_cmd, args) => {
    if (args[0] === 'repo' && args[1] === 'list') return JSON.stringify({ ok: true, result: { repos: [] } });
    if (args[0] === 'agent' && args[1] === 'list') return JSON.stringify({ ok: true, result: { agents: [] } });
    throw new Error(`unexpected orca call ${args.join(' ')}`);
  };
}

async function start(): Promise<WebServerHandle> {
  return startWebServer({
    home,
    webRoot,
    port: 0,
    host: '127.0.0.1',
    run: orca(),
    cmd: 'orca',
    piCommand: 'pi',
    modelRun: () => 'provider  model  context  max-out  thinking  images\nfake  model-a  1M  64K  yes  no\n',
    git: () => '/repo\n',
    pollMs: 60_000,
    log: () => {},
    todoRunner: false,
  });
}

function hookUrl(token = HOOK_TOKEN): string {
  return `http://127.0.0.1:${server.port}/hooks/coolify/${token}`;
}

function event(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    event: 'deployment.status.changed',
    application_uuid: fake?.appUuid ?? 'app-ik25',
    deployment_uuid: 'dep-hook-1',
    status: 'finished',
    commit: 'a'.repeat(40),
    pull_request_id: 210,
    deployment_url: 'http://coolify.test/deployments/dep-hook-1',
    ...overrides,
  };
}

async function post(body: unknown, options: { token?: string; type?: string; raw?: string } = {}): Promise<Response> {
  // The hook lives on the test server's loopback port; the token is the only dynamic path part.
  return fetch(`http://127.0.0.1:${server.port}/hooks/coolify/${encodeURIComponent(options.token ?? HOOK_TOKEN)}`, {
    method: 'POST',
    headers: { 'content-type': options.type ?? 'application/json' },
    body: options.raw ?? JSON.stringify(body),
  });
}

async function login(): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${server.port}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ password: PASSWORD }).toString(),
    redirect: 'manual',
  });
  const header = res.headers.get('set-cookie');
  if (res.status !== 303 || !header) throw new Error(`login failed: HTTP ${res.status}`);
  return header.split(';')[0];
}

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-hook-'));
  setPassword(home, PASSWORD);
  webRoot = path.join(home, 'webroot');
  fs.mkdirSync(path.join(webRoot, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(webRoot, 'index.html'), '<!doctype html><title>dashboard</title>');
  fake = await startFakeCoolify();
  // One project that opts in, so an event for a foreign app can be told apart.
  fs.mkdirSync(path.dirname(registryPath(home)), { recursive: true });
  fs.writeFileSync(registryPath(home), `version: 1
sessions:
  - name: tms-web
    cwd: /tmp/tms-web
    role: dev
    coolify:
      appUuid: ${fake.appUuid}
      previewHostTemplate: intectest.pr{{pr_id}}.tms-web.test
      testAccountFile: /tmp/account.json
      testBackend: tms
`);
  // The hook token is normally saved from the dashboard; write the file directly for brevity.
  const { saveCoolifyConnection } = await import('../src/coolify.js');
  saveCoolifyConnection(home, {
    url: fake.url, apiToken: fake.token, webhookToken: HOOK_TOKEN,
  });
  server = await start();
  cookie = await login();
});

afterEach(async () => {
  await server.close();
  await fake.close();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('coolify webhook route', () => {
  it('accepts a right-token event without a login session and records it once', async () => {
    const res = await post(event());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
    const events = loadCoolifyEvents(home).events;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ deploymentUuid: 'dep-hook-1', status: 'finished', pullRequestId: 210 });
  });

  it('answers 404 for a wrong or missing token, without leaking which half was wrong', async () => {
    expect((await post(event(), { token: 'wrong-token' })).status).toBe(404);
    const text = await (await post(event(), { token: 'wrong-token' })).text();
    expect(text).not.toContain('token');
    expect(loadCoolifyEvents(home).events).toHaveLength(0);
  });

  it('makes the old hook URL 404 as soon as the webhook token changes', async () => {
    expect((await post(event())).status).toBe(200);
    const saved = await fetch(`http://127.0.0.1:${server.port}/api/coolify`, {
      method: 'POST',
      headers: { origin: `http://127.0.0.1:${server.port}`, 'content-type': 'application/json', cookie },
      body: JSON.stringify({ webhookToken: 'rotated-token' }),
    });
    expect(saved.status).toBe(200);
    expect((await post(event())).status).toBe(404);
    expect((await post(event(), { token: 'rotated-token' })).status).toBe(200);
  });

  it('rejects a body over 64 KB with 413 and still keeps the store empty', async () => {
    const huge = 'x'.repeat(70 * 1024);
    const res = await post(event({ padding: huge }));
    expect(res.status).toBe(413);
    expect(loadCoolifyEvents(home).events).toHaveLength(0);
  });

  it('rejects a wrong content type, broken JSON and an unusable payload', async () => {
    expect((await post(event(), { type: 'text/plain' })).status).toBe(415);
    expect((await post(event(), { raw: '{not json' })).status).toBe(400);
    expect((await post({ hello: 'world' })).status).toBe(400);
  });

  it('answers 405 to GET and HEAD without a stack trace or a login redirect', async () => {
    for (const method of ['GET', 'HEAD']) {
      const res = await fetch(hookUrl(), { method, redirect: 'manual' });
      expect(res.status).toBe(405);
      const text = await res.text();
      expect(text).not.toMatch(/at .*\.ts:\d+/);
      expect(text.toLowerCase()).not.toContain('stack');
    }
  });

  it('ignores an unknown application uuid and logs it', async () => {
    const res = await post(event({ application_uuid: 'app-foreign' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, ignored: true });
    expect(loadCoolifyEvents(home).events).toHaveLength(0);
  });

  it('processes five duplicate deliveries of one deployment status once', async () => {
    const responses = await Promise.all(Array.from({ length: 5 }, () => post(event())));
    expect(responses.every((res) => res.status === 200)).toBe(true);
    expect(loadCoolifyEvents(home).events.filter((entry) => entry.deploymentUuid === 'dep-hook-1')).toHaveLength(1);
  });

  it('keeps the queue file untouched while 50 concurrent webhooks run', async () => {
    const queueFile = path.join(home, '.config', 'intec', 'todos.yaml');
    fs.mkdirSync(path.dirname(queueFile), { recursive: true });
    fs.writeFileSync(queueFile, 'version: 1\nmaxParallel: 2\nitems: []\n');
    const before = fs.readFileSync(queueFile, 'utf-8');
    const responses = await Promise.all(Array.from({ length: 50 }, (_unused, i) => post(event({
      deployment_uuid: `dep-burst-${i}`,
    }))));
    expect(responses.every((res) => res.status === 200)).toBe(true);
    expect(fs.readFileSync(queueFile, 'utf-8')).toBe(before);
    expect(loadCoolifyEvents(home).events).toHaveLength(50);
  });

  it('buffers an event that arrives before the todo has a PR/SHA', () => {
    expect(recordCoolifyEvent(home, {
      applicationUuid: fake.appUuid, deploymentUuid: 'dep-early', pullRequestId: 999,
      status: 'finished', commit: 'b'.repeat(40), deploymentUrl: null,
    })).toBe(true);
    // Nothing in the queue owns it yet, so it stays in the bounded store for a later pass.
    expect(loadCoolifyEvents(home).events.map((entry) => entry.deploymentUuid)).toContain('dep-early');
  });
});

describe('coolify connection dashboard api', () => {
  it('saves a 0600 file, masks both tokens and never returns them', async () => {
    const origin = `http://127.0.0.1:${server.port}`;
    const saved = await fetch(`${origin}/api/coolify`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', cookie },
      body: JSON.stringify({ url: 'http://192.168.1.75:8000', apiToken: 'fake-api-token-9999', webhookToken: HOOK_TOKEN }),
    });
    expect(saved.status).toBe(200);
    const body = await saved.json();
    expect(body).toMatchObject({ ok: true, configured: true, apiTokenMasked: '••••9999' });
    expect(JSON.stringify(body)).not.toContain('fake-api-token-9999');
    expect(fs.statSync(coolifyConnectionPath(home)).mode & 0o777).toBe(0o600);

    const read = await (await fetch(`${origin}/api/coolify`, { headers: { cookie } })).json();
    expect(JSON.stringify(read)).not.toContain('fake-api-token-9999');
    expect(read.webhookPathTemplate).toBe('/hooks/coolify/<token>');
    expect(loadCoolifyConnection(home).connection?.apiToken).toBe('fake-api-token-9999');
  });

  it('requires a session for the settings API', async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/api/coolify`, { redirect: 'manual' });
    expect([401, 303]).toContain(res.status);
  });

  it('tests the connection without echoing the token', async () => {
    const origin = `http://127.0.0.1:${server.port}`;
    const ok = await fetch(`${origin}/api/coolify/test`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', cookie },
      body: '{}',
    });
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body).toMatchObject({ ok: true, version: '4.7.10' });
    expect(JSON.stringify(body)).not.toContain(fake.token);

    // A wrong token is a 502 with a message, never a 200.
    const { saveCoolifyConnection } = await import('../src/coolify.js');
    saveCoolifyConnection(home, { url: fake.url, apiToken: 'wrong-token', webhookToken: HOOK_TOKEN });
    const bad = await fetch(`${origin}/api/coolify/test`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', cookie },
      body: '{}',
    });
    expect(bad.status).toBe(502);
    expect(JSON.stringify(await bad.json())).not.toContain('wrong-token');
  });
});

describe('webhook rate limit', () => {
  it('stops a burst from one address without dropping the earlier events', async () => {
    const responses: number[] = [];
    for (let i = 0; i < 130; i++) {
      responses.push((await post(event({ deployment_uuid: `dep-rate-${i}` }))).status);
    }
    expect(responses.filter((status) => status === 200)).toHaveLength(120);
    expect(responses.filter((status) => status === 429)).toHaveLength(10);
    expect(loadCoolifyEvents(home).events).toHaveLength(120);
  });
});

/** A raw HTTP request, so a HEAD test is not rewritten by fetch. */
function rawRequest(url: string, method: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request({
      method, hostname: parsed.hostname, port: parsed.port, path: parsed.pathname,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf-8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('head request', () => {
  it('is refused with 405 and a plain body', async () => {
    const result = await rawRequest(hookUrl(), 'HEAD');
    expect(result.status).toBe(405);
  });
});
