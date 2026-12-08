import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registryPath } from '../src/projects.js';
import {
  buildNotificationText, loadTodos, pendingNotifications, runPreviewPass, saveTodos, testTodo,
  type TodoItem, type TodoQueue,
} from '../src/todos.js';
import {
  DATA_PREFIX, type GhRun, type GitResult, type GitRun, type HealthProbe, type PreviewOptions,
} from '../src/preview.js';
import {
  coolifyEventsPath, loadCoolifyEvents, recordCoolifyEvent, saveCoolifyConnection,
} from '../src/coolify.js';
import { startFakeCoolify, type FakeCoolify } from './helpers/fake-coolify.js';

const BRIEF = 'Demo.\n\n## Acceptance criteria\n1. Đăng nhập thấy tenant.\n2. Tạo bản ghi ik<id>r<round>-1.\n';
const SECRET_TOKEN = 'fake-api-token-flow-3141';
const SECRET_PASSWORD = 'fake-test-password-2718';

let home: string;
let worktree: string;
let server: FakeCoolify;
let clock: number;
let sha: string;
let logs: string[];
let session: { sha: string; pr: number; state: 'OPEN' | 'CLOSED'; exists: boolean };
let expiring: string[] = [];

function ok(stdout = ''): GitResult {
  return { status: 0, stdout, stderr: '' };
}

const git: GitRun = (_cwd, args) => {
  if (args[0] === 'rev-parse' && args[1] === 'HEAD') return ok(`${sha}\n`);
  if (args[0] === 'rev-parse') return ok('feat/flow\n');
  if (args[0] === 'push') return ok();
  if (args[0] === 'status') return ok();
  return ok();
};

const ghOverrides: { create?: () => GitResult; ready?: () => GitResult } = {};

const gh: GhRun = (_cwd, args) => {
  if (args[0] === 'pr' && args[1] === 'view') {
    if (!session.exists) return { status: 1, stdout: '', stderr: 'no pr' };
    return ok(JSON.stringify({
      number: session.pr, url: `https://github.test/o/r/pull/${session.pr}`,
      state: session.state, headRefOid: session.sha, isDraft: true,
    }));
  }
  if (args[0] === 'pr' && args[1] === 'create') {
    if (ghOverrides.create) return ghOverrides.create();
    session.exists = true;
    session.pr = 210;
    return ok('https://github.test/o/r/pull/210\n');
  }
  if (args[0] === 'pr' && args[1] === 'ready') {
    if (ghOverrides.ready) return ghOverrides.ready();
    session.state = 'OPEN';
    return ok();
  }
  return { status: 1, stdout: '', stderr: `unexpected gh ${args.join(' ')}` };
};

const health: HealthProbe = async () => ({ status: 200, setCookie: ['session=1'] });

function writeRegistry(options: { maxTestRounds?: number; fallbackPollMin?: number; loginPath?: string } = {}): void {
  fs.mkdirSync(path.dirname(registryPath(home)), { recursive: true });
  fs.writeFileSync(registryPath(home), `version: 1
sessions:
  - name: tms-web
    cwd: ${worktree}
    role: dev
    coolify:
      appUuid: ${server.appUuid}
      maxTestRounds: ${options.maxTestRounds ?? 3}
      previewTimeoutMin: 40
      fallbackPollMin: ${options.fallbackPollMin ?? 1}
      previewHostTemplate: intectest.pr{{pr_id}}.tms-web.example.test
      httpsPort: 9443
      basePath: /tms
      ${options.loginPath ? `loginPath: ${options.loginPath}` : ''}
      testAccountFile: ${path.join(home, 'account.json')}
      testBackend: tms
      forbiddenAreas:
        - thanh toán thật
`);
}

function item(overrides: Partial<TodoItem> = {}): TodoItem {
  return {
    id: 1, projects: ['tms-web'], agent: 'pi', model: 'fake/model', effort: null,
    name: 'ik-flow', brief: BRIEF, after: [], state: 'work-done',
    createdAt: '2026-12-08T00:00:00Z', worktreePath: worktree, branch: 'feat/flow',
    orcaSessionId: null, operationId: null, error: null, ...overrides,
  };
}

function writeQueue(items: TodoItem[], defaults: TodoQueue['defaults'] = undefined): void {
  saveTodos(home, { version: 1, maxParallel: 2, ...(defaults ? { defaults } : {}), items });
}

async function pass(extra: Partial<PreviewOptions> = {}): Promise<string[]> {
  const result = await runPreviewPass(home, {
    now: () => clock,
    log: (line) => logs.push(line),
    preview: {
      git, gh, health,
      spawnTester: (job) => {
        expiring.push(`${job.id}:${job.round}`);
        return { pid: 4321 };
      },
      pidAlive: () => true,
      sendFix: () => {},
      ...extra,
    },
  });
  return result.advanced;
}

function stored(id = 1): TodoItem {
  return loadTodos(home).items.find((entry) => entry.id === id) as TodoItem;
}

function advance(minutes = 1): void {
  clock += minutes * 60_000;
}

function writeVerdict(id: number, round: number, verdict: 'pass' | 'fail', options: {
  evidence?: boolean; shaOverride?: string;
} = {}): void {
  const current = stored(id);
  const dir = path.join(worktree, 'plans', 'reports');
  fs.mkdirSync(path.join(dir, 'evidence'), { recursive: true });
  const evidence = options.evidence === false ? 'evidence/missing.txt' : 'evidence/ok.txt';
  if (options.evidence !== false) {
    const file = path.join(dir, evidence);
    fs.writeFileSync(file, 'ok');
    fs.utimesSync(file, new Date(clock), new Date(clock));
  }
  const header = [
    `todo: ${id}`,
    'project: tms-web',
    'branch: feat/flow',
    `tested_sha: ${options.shaOverride ?? current.preview?.headSha ?? sha}`,
    `preview_host: ${current.preview?.previewHost ?? 'h'}`,
    `deployment_uuid: ${current.preview?.deploymentUuid ?? 'dep'}`,
    `round: ${round}/${current.preview?.maxRounds ?? 3}`,
    'tester_model: fake/model',
    'test_account: qa-user',
    `time: ${new Date(clock).toISOString()}`,
    'be_sha: unknown',
    'be_deployment_uuid: unknown',
    'db_schema_version: unknown',
    'submodules: off',
    'tls: self-signed-ignored',
    'env_fingerprint: 0123456789abcdef',
    `data_prefix: ${DATA_PREFIX(id, round)}`,
    'db_state: shared',
    'not_tested: none',
    `overall: ${verdict}`,
  ].join('\n');
  const rows = [
    `| AC-1 | PASS | login | ${options.evidence === false ? 'evidence/missing.png' : 'evidence/login.png'} | tenant | tenant |`,
    `| AC-2 | ${verdict === 'pass' ? 'PASS' : 'FAIL'} | create | ${evidence} | order | ${verdict === 'pass' ? 'order' : 'missing'} |`,
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'verdict.md'), `${header}\n${rows}\n`);
  if (options.evidence !== false) {
    const login = path.join(dir, 'evidence', 'login.png');
    fs.writeFileSync(login, 'png');
    fs.utimesSync(login, new Date(clock), new Date(clock));
  }
}

function runTester(id: number, round: number, verdict: 'pass' | 'fail', options: Parameters<typeof writeVerdict>[3] = {}): void {
  testTodo(home, id, {
    round,
    now: () => clock,
    log: (line) => logs.push(line),
    preview: { git },
    runAgent: () => {
      writeVerdict(id, round, verdict, options);
      return { status: 0 };
    },
  });
}

/** After a worker commit: rebuild the new SHA and start its tester. */
async function rebuildAndStart(id = 1): Promise<string> {
  advance();
  await pass();
  const deployment = stored(id).preview?.deploymentUuid as string;
  server.setStatus(deployment, 'finished');
  advance();
  await pass();
  return deployment;
}

/** One full cycle up to the tester spawn. */
async function buildAndStart(id = 1): Promise<string> {
  await pass();
  const deployment = stored(id).preview?.deploymentUuid as string;
  server.setStatus(deployment, 'finished');
  advance();
  await pass();
  return deployment;
}

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-flow-'));
  worktree = path.join(home, 'work', 'web');
  fs.mkdirSync(worktree, { recursive: true });
  server = await startFakeCoolify({ token: SECRET_TOKEN });
  clock = Date.now();
  sha = 'a'.repeat(40);
  logs = [];
  session = { sha: '', pr: 0, state: 'OPEN', exists: false };
  expiring = [];
  delete ghOverrides.create;
  delete ghOverrides.ready;
  writeRegistry();
  fs.writeFileSync(path.join(home, 'account.json'), JSON.stringify({ username: 'qa-user', password: SECRET_PASSWORD }));
  saveCoolifyConnection(home, { url: server.url, apiToken: SECRET_TOKEN, webhookToken: 'fake-hook' });
  writeQueue([item()]);
});

afterEach(async () => {
  await server.close();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('preview flow end to end (polling only, no webhook)', () => {
  it('goes pass, ready, then deletes the preview on approval', async () => {
    await buildAndStart();
    expect(expiring).toEqual(['1:1']);
    runTester(1, 1, 'pass');
    await pass();
    expect(stored().preview?.phase).toBe('pr-ready');
    expect(stored().state).toBe('done');

    const queue = loadTodos(home);
    queue.items[0].state = 'approved';
    saveTodos(home, queue);
    advance();
    await pass();
    expect(server.requests.some((request) => request.method === 'DELETE' && request.path.endsWith('/previews/210'))).toBe(true);
    expect(stored().preview?.cleanedAt).toBeTruthy();
  });

  it('blocks after the configured number of failed tester rounds', async () => {
    await buildAndStart();
    runTester(1, 1, 'fail');
    expect(stored().preview?.phase).toBe('fixing');

    // Round 2: worker committed, queue rebuilds, tester fails again.
    sha = 'b'.repeat(40);
    await rebuildAndStart();
    runTester(1, 2, 'fail');

    sha = 'c'.repeat(40);
    await rebuildAndStart();
    runTester(1, 3, 'fail');

    expect(stored().state).toBe('blocked');
    expect(stored().preview?.blockedReason).toBe('test fail');
    expect(stored().error).toBe('test fail 3/3');
  });

  it('keeps the draft PR when the todo is cancelled while building', async () => {
    await pass();
    const deployment = stored().preview?.deploymentUuid as string;
    const queue = loadTodos(home);
    queue.items[0].state = 'cancelled';
    saveTodos(home, queue);
    advance();
    await pass();
    // Cancelling a live build asks Coolify to stop it before the preview is deleted.
    expect(server.requests.some((request) => request.method === 'POST' && request.path === `/api/v1/deployments/${deployment}/cancel`)).toBe(true);
    expect(server.requests.some((request) => request.method === 'DELETE' && request.path.endsWith('/previews/210'))).toBe(true);
    // The draft PR is still there; nothing ever closes it from the queue.
    expect(server.requests.some((request) => request.method === 'DELETE' && request.path.includes('/pulls'))).toBe(false);
  });

  it('refuses a branch whose PR already belongs to another todo', async () => {
    writeQueue([item(), item({ id: 2, name: 'ik-two' })]);
    await pass();
    const second = stored(2);
    expect(second.state).toBe('blocked');
    expect(second.preview?.blockedReason).toBe('pr-in-use');
  });
});

describe('failures never hang or retry forever', () => {
  it('blocks with auth when Coolify rejects the token', async () => {
    saveCoolifyConnection(home, { url: server.url, apiToken: 'wrong-token', webhookToken: 'fake-hook' });
    await pass();
    expect(stored().state).toBe('blocked');
    expect(stored().preview?.blockedReason).toBe('auth');
  });

  it('blocks after three consecutive deployment read failures and stops asking', async () => {
    await pass();
    server.deploymentsGetFailures.push(500, 429, 500);
    for (let i = 0; i < 4; i++) {
      advance();
      await pass();
    }
    expect(stored().state).toBe('blocked');
    expect(stored().preview?.blockedReason).toBe('infrastructure');
    const before = server.requests.filter((request) => request.method === 'GET' && request.path.includes('/deployments/')).length;
    advance();
    await pass();
    const after = server.requests.filter((request) => request.method === 'GET' && request.path.includes('/deployments/')).length;
    expect(after).toBe(before);
  });

  it('blocks when git push fails and when gh cannot create the PR', async () => {
    const failingGit: GitRun = (cwd, args) => {
      if (args[0] === 'push') return { status: 128, stdout: '', stderr: 'remote rejected' };
      return git(cwd, args);
    };
    await pass({ git: failingGit });
    expect(stored().preview?.blockedReason).toBe('infrastructure');
    expect(logs.join('\n')).toContain('git push failed');

    fs.rmSync(path.join(home, '.config', 'intec', 'todos.yaml'));
    writeQueue([item()]);
    ghOverrides.create = () => ({ status: 1, stdout: '', stderr: 'gh: not authenticated' });
    await pass();
    expect(stored().preview?.blockedReason).toBe('infrastructure');
    expect(stored().error).toContain('gh pr create failed');
  });

  it('blocks when gh pr ready fails after a pass', async () => {
    await buildAndStart();
    runTester(1, 1, 'pass');
    ghOverrides.ready = () => ({ status: 1, stdout: '', stderr: 'protected branch' });
    await pass();
    expect(stored().state).toBe('blocked');
    expect(stored().preview?.blockedReason).toBe('infrastructure');
    expect(stored().error).toContain('gh pr ready failed');
  });

  it('warns at 75% of the build timeout before blocking', async () => {
    await pass();
    advance(31); // 31 of 40 minutes
    await pass();
    expect(stored().preview?.warned75).toBe(true);
    expect(stored().state).toBe('work-done');
    advance(10);
    await pass();
    expect(stored().preview?.blockedReason).toBe('infrastructure');
  });
});

describe('replay and buffering', () => {
  it('polls immediately for a buffered webhook and consumes it once', async () => {
    fs.rmSync(path.join(home, '.config', 'intec', 'todos.yaml'));
    writeRegistry({ fallbackPollMin: 60 });
    writeQueue([item()]);
    await pass();
    const deployment = stored().preview?.deploymentUuid as string;
    server.setStatus(deployment, 'finished');
    recordCoolifyEvent(home, {
      applicationUuid: server.appUuid, deploymentUuid: deployment, pullRequestId: 210,
      status: 'finished', commit: sha, deploymentUrl: null,
    });
    // The fallback poll is 60 minutes away; only the event can wake this pass.
    await pass();
    expect(expiring).toEqual(['1:1']);
    expect(loadCoolifyEvents(home).events.some((event) => event.deploymentUuid === deployment)).toBe(false);
  });
});

describe('review after a test pass', () => {
  it('sends a blocked review back to the fix loop and retests', async () => {
    fs.rmSync(path.join(home, '.config', 'intec', 'todos.yaml'));
    writeQueue([item()], { agent: 'pi', model: 'fake/model', effort: null, review: { enabled: true } });
    await buildAndStart();
    runTester(1, 1, 'pass');
    expect(stored().preview?.phase).toBe('reviewing');

    const queue = loadTodos(home);
    queue.items[0].review = {
      state: 'blocked', round: 2, attempt: 1,
      messages: [{ at: new Date(clock).toISOString(), from: 'reviewer', kind: 'findings', text: 'AC-2 thiếu unit test' }],
      error: 'review blocked',
    };
    saveTodos(home, queue);
    const fixes: string[] = [];
    await pass({ sendFix: (_entry, text) => { fixes.push(text); } });
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toContain('AC-2 thiếu unit test');
    expect(stored().preview?.phase).toBe('fixing');
  });
});

describe('secrets and backward compatibility', () => {
  it('never writes a token or a password into the queue, the logs or the tester prompt', async () => {
    await buildAndStart();
    let prompt = '';
    testTodo(home, 1, {
      round: 1,
      now: () => clock,
      log: (line) => logs.push(line),
      preview: { git },
      runAgent: (input) => {
        prompt = input.prompt;
        expect(JSON.stringify(input.env)).toContain(SECRET_PASSWORD);
        expect(JSON.stringify(input.env)).not.toContain(SECRET_TOKEN);
        writeVerdict(1, 1, 'pass');
        return { status: 0 };
      },
    });
    await pass();
    const yaml = fs.readFileSync(path.join(home, '.config', 'intec', 'todos.yaml'), 'utf-8');
    const registry = fs.readFileSync(registryPath(home), 'utf-8');
    expect(yaml).not.toContain(SECRET_TOKEN);
    expect(yaml).not.toContain(SECRET_PASSWORD);
    expect(registry).not.toContain(SECRET_TOKEN);
    expect(registry).not.toContain(SECRET_PASSWORD);
    expect(logs.join('\n')).not.toContain(SECRET_TOKEN);
    expect(logs.join('\n')).not.toContain(SECRET_PASSWORD);
    expect(prompt).not.toContain(SECRET_TOKEN);
    expect(prompt).not.toContain(SECRET_PASSWORD);
    expect(prompt).toContain('QA_BASE_URL');
  });

  it('loads an old todos.yaml and leaves a non-Coolify queue byte-identical', async () => {
    const file = path.join(home, '.config', 'intec', 'todos.yaml');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // A queue written before the preview field existed.
    fs.writeFileSync(file, `version: 1
maxParallel: 2
items:
  - id: 3
    projects:
      - tms-web
    agent: pi
    model: fake/model
    effort: null
    name: legacy
    brief: "# Legacy\\nLàm gì đó."
    after: []
    state: done
    createdAt: 2026-01-01T00:00:00.000Z
    worktreePath: null
    worktrees: []
    orcaSessionId: null
    operationId: null
    branch: null
    error: null
`);
    const before = fs.readFileSync(file, 'utf-8');
    expect(loadTodos(home).items[0].preview).toBeUndefined();
    // Drop the coolify block so nothing on this project opts in.
    fs.writeFileSync(registryPath(home), 'version: 1\nsessions:\n  - { name: tms-web, cwd: /tmp/tms-web, role: dev }\n');
    await pass();
    expect(fs.readFileSync(file, 'utf-8')).toBe(before);
  });

  it('keeps the event store bounded on disk and readable after a rewrite', () => {
    for (let i = 0; i < 5; i++) {
      recordCoolifyEvent(home, {
        applicationUuid: server.appUuid, deploymentUuid: `dep-${i}`, pullRequestId: 1,
        status: 'finished', commit: sha, deploymentUrl: null,
      });
    }
    expect(fs.existsSync(coolifyEventsPath(home))).toBe(true);
    expect(loadCoolifyEvents(home).events).toHaveLength(5);
  });
});

describe('notify labels for the preview substate', () => {
  function lineFor(preview: TodoItem['preview'], overrides: Partial<TodoItem> = {}): string {
    const queue: TodoQueue = {
      version: 1, maxParallel: 2,
      items: [item({ state: 'work-done', notifyThread: 'thread-1', preview, ...overrides })],
    };
    const events = pendingNotifications(queue);
    expect(events).toHaveLength(1);
    return buildNotificationText(events);
  }

  it('uses the Vietnamese labels the PO asked for', () => {
    expect(lineFor({ phase: 'preview-building', round: 0, maxRounds: 3, prNumber: 210, deploymentUuid: 'dep-1' }))
      .toContain('Đang build preview');
    expect(lineFor({ phase: 'ai-testing', round: 1, maxRounds: 3, prNumber: 210 }))
      .toContain('AI đang test (1/3)');
    expect(lineFor({ phase: 'fixing', round: 1, maxRounds: 3, prNumber: 210 }))
      .toContain('Worker đang sửa (1/3)');
    expect(lineFor({ phase: 'pr-ready', round: 1, maxRounds: 3, prNumber: 210, previewUrl: 'https://p/tms' }, { state: 'done' }))
      .toContain('PR sẵn sàng');
    const blocked = lineFor({ phase: 'preview-building', round: 0, maxRounds: 3, blockedReason: 'infrastructure' }, {
      state: 'blocked', error: 'deployment failed',
    });
    expect(blocked).toContain('Bị chặn: infrastructure');
  });

  it('never sends a duplicate generic done line for a preview todo', () => {
    const queue: TodoQueue = {
      version: 1, maxParallel: 2,
      items: [item({ state: 'done', notifyThread: 'thread-1', preview: { phase: 'pr-ready', round: 1, maxRounds: 3, prNumber: 210 } })],
    };
    const events = pendingNotifications(queue);
    expect(events).toHaveLength(1);
    expect(events[0].line).toContain('PR sẵn sàng');
    expect(events[0].line).not.toContain('done ·');
  });
});
