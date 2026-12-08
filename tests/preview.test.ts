import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registryPath } from '../src/projects.js';
import {
  loadTodos, requireTodo, runPreviewPass, saveTodos, testTodo,
  type TodoItem, type TodoQueue,
} from '../src/todos.js';
import {
  DATA_PREFIX, acceptanceCriteriaOf, assertCleanupAllowed, buildTesterPrompt, cleanupPreview,
  enforceEvidence, parseVerdict, previewLabel, worktreeDirty,
  type EvidenceContext, type GhRun, type GitResult, type GitRun, type HealthProbe, type PreviewOptions,
  type TesterSpawn,
} from '../src/preview.js';
import { httpCoolifyAdapter, saveCoolifyConnection, type CoolifyProjectConfig } from '../src/coolify.js';
import { startFakeCoolify, type FakeCoolify } from './helpers/fake-coolify.js';

const BRIEF = [
  'Làm màn hình quản lý đơn hàng.',
  '',
  '## Acceptance criteria',
  '1. Đăng nhập bằng tài khoản test và thấy tên tenant.',
  '2. Tạo đơn hàng mã ik<id>r<round>-1 và thấy nó trong danh sách.',
].join('\n');

let home: string;
let worktree: string;
let server: FakeCoolify;
let clock: number;
let logs: string[];
let sha: string;

const gitCalls: string[][] = [];
const ghCalls: string[][] = [];
let prState: 'OPEN' | 'CLOSED' | 'MERGED' = 'OPEN';
const prNumbers = new Map<string, number>();
let pushedCount = 0;
let spawned: { id: number; round: number; logPath: string }[] = [];
let healthStatus = 200;
let loginStatus = 200;

function writeRegistry(maxTestRounds = 3, fallbackPollMin = 1, loginPath: string | null = null): void {
  fs.mkdirSync(path.dirname(registryPath(home)), { recursive: true });
  fs.writeFileSync(registryPath(home), `version: 1
sessions:
  - name: tms-web
    cwd: ${worktree}
    role: dev
    coolify:
      appUuid: ${server.appUuid}
      maxTestRounds: ${maxTestRounds}
      previewTimeoutMin: 40
      fallbackPollMin: ${fallbackPollMin}
      previewHostTemplate: intectest.pr{{pr_id}}.tms-web.example.test
      httpsPort: 9443
      basePath: /tms
      healthPath: /tms
      testAccountFile: ${path.join(home, 'account.json')}
      testBackend: tms
      ${loginPath ? `loginPath: ${loginPath}` : ''}
      forbiddenAreas:
        - thanh toán thật
`);
}

function item(overrides: Partial<TodoItem> = {}): TodoItem {
  return {
    id: 1,
    projects: ['tms-web'],
    agent: 'pi',
    model: 'fake/model',
    effort: null,
    name: 'ik-demo',
    brief: BRIEF,
    after: [],
    state: 'work-done',
    createdAt: '2026-12-08T00:00:00Z',
    worktreePath: worktree,
    branch: 'feat/ik-demo',
    orcaSessionId: null,
    operationId: null,
    error: null,
    ...overrides,
  };
}

function writeQueue(items: TodoItem[]): void {
  const queue: TodoQueue = { version: 1, maxParallel: 2, items };
  const file = path.join(home, '.config', 'intec', 'todos.yaml');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  saveTodos(home, queue);
}

const fakeGit: GitRun = (_cwd, args) => {
  gitCalls.push(args);
  if (args[0] === 'rev-parse' && args[1] === 'HEAD') return ok(`${sha}\n`);
  if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return ok('feat/ik-demo\n');
  if (args[0] === 'push') {
    pushedCount++;
    return ok('');
  }
  if (args[0] === 'status') return ok('');
  return ok('');
};

function ok(stdout: string): GitResult {
  return { status: 0, stdout, stderr: '' };
}

const fakeGh: GhRun = (_cwd, args) => {
  ghCalls.push(args);
  if (args[0] === 'pr' && args[1] === 'view') {
    const number = prNumbers.get(String(args[2]));
    if (!number) return { status: 1, stdout: '', stderr: 'no pull requests found' };
    return ok(JSON.stringify({
      number, url: `https://github.test/o/r/pull/${number}`, state: prState,
      headRefOid: sha, isDraft: false,
    }));
  }
  if (args[0] === 'pr' && args[1] === 'create') {
    const head = String(args[args.indexOf('--head') + 1]);
    const number = head === 'feat/ik-demo' ? 210 : 230 + prNumbers.size * 10;
    prNumbers.set(head, number);
    return ok(`https://github.test/o/r/pull/${number}\n`);
  }
  if (args[0] === 'pr' && args[1] === 'ready') return ok('');
  return { status: 1, stdout: '', stderr: 'unexpected gh call' };
};

const fakeHealth: HealthProbe = async (url, opts) => {
  logs.push(`health ${url} ${opts.method ?? 'GET'}`);
  if ((opts.method ?? 'GET') === 'POST') return { status: loginStatus };
  return { status: healthStatus, setCookie: ['session=1'] };
};

const fakeSpawn: TesterSpawn = (job) => {
  spawned.push({ id: job.id, round: job.round, logPath: job.logPath });
  return { pid: 4321 };
};

function previewOptions(extra: Partial<PreviewOptions> = {}): PreviewOptions {
  return {
    git: fakeGit,
    gh: fakeGh,
    health: fakeHealth,
    spawnTester: fakeSpawn,
    pidAlive: () => true,
    sendFix: () => {},
    ...extra,
  };
}

async function pass(extra: Partial<PreviewOptions> = {}): Promise<string[]> {
  const result = await runPreviewPass(home, {
    now: () => clock,
    log: (line) => logs.push(line),
    preview: previewOptions(extra),
  });
  return result.advanced;
}

function advance(minutes = 1): void {
  clock += minutes * 60_000;
}

function previewItem(id = 1): TodoItem {
  return requireTodo(loadTodos(home), id);
}

/** A full, valid verdict with evidence files whose mtime matches the synthetic clock. */
function writeRunFiles(input: {
  todoId: number;
  round: number;
  verdict: 'pass' | 'fail' | 'inconclusive';
  rows?: { id: string; result: 'PASS' | 'FAIL' | 'BLOCKED'; steps?: string; evidence?: string; expected?: string; actual?: string }[];
  header?: Record<string, string>;
}): string {
  const dir = path.join(worktree, 'plans', 'reports');
  fs.mkdirSync(path.join(dir, 'evidence'), { recursive: true });
  const current = previewItem(input.todoId);
  const rows = input.rows ?? [
    { id: 'AC-1', result: 'PASS', steps: 'login', evidence: 'evidence/login.png', expected: 'tenant', actual: 'tenant' },
    { id: 'AC-2', result: input.verdict === 'fail' ? 'FAIL' : 'PASS', steps: 'create order', evidence: 'evidence/ac2.txt', expected: 'order', actual: 'order' },
  ];
  const header: Record<string, string> = {
    todo: String(input.todoId),
    project: 'tms-web',
    branch: 'feat/ik-demo',
    tested_sha: current.preview?.headSha ?? sha,
    preview_host: current.preview?.previewHost ?? 'intectest.pr210.tms-web.example.test',
    deployment_uuid: current.preview?.deploymentUuid ?? 'dep-1',
    round: `${input.round}/${current.preview?.maxRounds ?? 3}`,
    tester_model: 'fake/model',
    test_account: 'qa-user',
    time: new Date(clock).toISOString(),
    be_sha: 'unknown',
    be_deployment_uuid: 'unknown',
    db_schema_version: 'unknown',
    submodules: 'off',
    tls: 'self-signed-ignored',
    env_fingerprint: '0123456789abcdef',
    data_prefix: DATA_PREFIX(input.todoId, input.round),
    db_state: 'shared',
    not_tested: 'none',
    overall: input.verdict,
    ...input.header,
  };
  const body = [
    ...Object.entries(header).map(([key, value]) => `${key}: ${value}`),
    ...rows.map((row) => `| ${row.id} | ${row.result} | ${row.steps ?? ''} | ${row.evidence ?? ''} | ${row.expected ?? ''} | ${row.actual ?? ''} |`),
  ].join('\n');
  const file = path.join(dir, 'verdict.md');
  fs.writeFileSync(file, body);
  for (const row of rows) {
    if (!row.evidence) continue;
    for (const ref of row.evidence.split(/[,\s]+/).filter(Boolean)) {
      const target = path.join(dir, ref);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, 'evidence');
      // The queue judges mtime, so a synthetic clock needs the file to match it.
      fs.utimesSync(target, new Date(clock), new Date(clock));
    }
  }
  return file;
}

function runTesterWith(files: Parameters<typeof writeRunFiles>[0]): void {
  testTodo(home, files.todoId, {
    round: files.round,
    now: () => clock,
    log: (line) => logs.push(line),
    preview: { git: fakeGit },
    runAgent: () => {
      writeRunFiles(files);
      return { status: 0 };
    },
  });
}

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-preview-'));
  worktree = path.join(home, 'work', 'web');
  fs.mkdirSync(worktree, { recursive: true });
  server = await startFakeCoolify();
  clock = Date.now();
  logs = [];
  sha = 'a'.repeat(40);
  gitCalls.length = 0;
  ghCalls.length = 0;
  spawned = [];
  prState = 'OPEN';
  prNumbers.clear();
  pushedCount = 0;
  healthStatus = 200;
  loginStatus = 200;
  writeRegistry();
  fs.writeFileSync(path.join(home, 'account.json'), JSON.stringify({ username: 'qa-user', password: 'fake-pass' }));
  saveCoolifyConnection(home, {
    url: server.url, apiToken: server.token, webhookToken: 'fake-hook',
  });
  writeQueue([item()]);
});

afterEach(async () => {
  await server.close();
  fs.rmSync(home, { recursive: true, force: true });
});


describe('coolify preview substate', () => {
  it('pushes once, opens a draft PR and asks Coolify to build the exact head SHA', async () => {
    await pass();
    expect(pushedCount).toBe(1);
    expect(ghCalls.some((args) => args[0] === 'pr' && args[1] === 'create' && args.includes('--draft'))).toBe(true);
    const create = server.requests.find((r) => r.method === 'POST' && r.path.endsWith('/previews'));
    expect(create?.body).toContain(`"commit":"${sha}"`);
    expect(JSON.parse(create?.body ?? '{}')).toMatchObject({ pull_request_id: 210, git_type: 'github' });
    const stored = previewItem();
    expect(stored.state).toBe('work-done');
    expect(stored.preview).toMatchObject({
      phase: 'preview-building', prNumber: 210, headSha: sha, deploymentUuid: 'dep-1',
      previewHost: 'fake-preview.pr210.test',
      previewUrl: 'https://fake-preview.pr210.test:9443/tms',
    });
  });

  it('starts one tester once the build is finished and the preview is healthy', async () => {
    await pass();
    server.setStatus('dep-1', 'finished');
    advance();
    await pass();
    expect(spawned).toHaveLength(1);
    expect(previewItem().preview).toMatchObject({ phase: 'ai-testing', round: 1 });
  });

  it('a PASS verdict moves to the existing review and then makes the PR ready', async () => {
    await pass();
    server.setStatus('dep-1', 'finished');
    advance();
    await pass();
    runTesterWith({ todoId: 1, round: 1, verdict: 'pass' });
    expect(previewItem().state).toBe('done');
    expect(previewItem().preview?.phase).toBe('reviewing');
    await pass();
    expect(previewItem().preview?.phase).toBe('pr-ready');
    expect(ghCalls.some((args) => args[0] === 'pr' && args[1] === 'ready' && args[2] === '210')).toBe(true);
  });

  it('a FAIL sends findings to the worker and a second PASS ends ready', async () => {
    await pass();
    server.setStatus('dep-1', 'finished');
    advance();
    await pass();
    testTodo(home, 1, {
      round: 1,
      now: () => clock,
      log: (line) => logs.push(line),
      preview: { git: fakeGit },
      runAgent: () => {
        writeRunFiles({ todoId: 1, round: 1, verdict: 'fail' });
        return { status: 0 };
      },
    });
    const afterFail = previewItem();
    expect(afterFail.preview?.phase).toBe('fixing');
    expect(afterFail.preview?.round).toBe(1);
    // The worker commits, so the branch moves and the queue rebuilds the new SHA.
    sha = 'b'.repeat(40);
    writeQueue([{ ...afterFail, state: 'work-done' }]);
    advance();
    await pass();
    expect(previewItem().preview?.headSha).toBe(sha);
    expect(previewItem().preview?.deploymentUuid).toBe('dep-2');
    server.setStatus('dep-2', 'finished');
    advance();
    await pass();
    expect(spawned.map((job) => job.round)).toEqual([1, 2]);
    runTesterWith({ todoId: 1, round: 2, verdict: 'pass' });
    expect(previewItem().preview?.phase).toBe('reviewing');
    await pass();
    expect(previewItem().preview?.phase).toBe('pr-ready');
  });

  it('blocks at once when the deployment fails', async () => {
    await pass();
    server.setStatus('dep-1', 'failed');
    advance();
    await pass();
    const stored = previewItem();
    expect(stored.state).toBe('blocked');
    expect(stored.preview?.blockedReason).toBe('infrastructure');
    expect(stored.error).toContain('failed');
  });

  it('blocks a FAIL on the last allowed round', async () => {
    fs.rmSync(path.join(home, '.config', 'intec', 'todos.yaml'));
    writeRegistry(1);
    writeQueue([item()]);
    await pass();
    server.setStatus('dep-1', 'finished');
    advance();
    await pass();
    runTesterWith({ todoId: 1, round: 1, verdict: 'fail' });
    const stored = previewItem();
    expect(stored.state).toBe('blocked');
    expect(stored.preview?.blockedReason).toBe('test fail');
    expect(stored.error).toBe('test fail 1/1');
  });

  it('times a build out, but never counts a slot wait after the build finished', async () => {
    await pass();
    advance(41);
    await pass();
    expect(previewItem().preview?.blockedReason).toBe('infrastructure');

    // A second todo waits for the shared tester backend after its own build already finished.
    fs.rmSync(path.join(home, '.config', 'intec', 'todos.yaml'));
    writeQueue([item(), item({ id: 2, name: 'ik-waiting', branch: 'feat/ik-waiting' })]);
    clock = Date.now();
    await pass();
    for (const deployment of server.deployments.values()) deployment.status = 'finished';
    advance();
    await pass();
    const waiting = previewItem(2);
    expect(waiting.preview?.buildFinishedAt).toBeTruthy();
    expect(waiting.preview?.phase).toBe('preview-building');
    // Three hours later the build clock is long stopped, so waiting for a slot never expires it.
    const queue = loadTodos(home);
    const busy = queue.items.find((entry) => entry.id === 1);
    if (busy?.preview?.testing) busy.preview.testing.startedAt = new Date(clock + 180 * 60_000).toISOString();
    saveTodos(home, queue);
    advance(180);
    await pass();
    expect(previewItem(2).preview?.blockedReason).toBeUndefined();
    expect(spawned).toHaveLength(1);
  });

  it('discards old-SHA results and rebuilds when the branch moved', async () => {
    await pass();
    server.setStatus('dep-1', 'finished');
    advance();
    await pass();
    expect(spawned).toHaveLength(1);

    sha = 'c'.repeat(40);
    advance();
    await pass();
    const stored = previewItem();
    expect(stored.preview?.headSha).toBe(sha);
    expect(stored.preview?.deploymentUuid).toBe('dep-2');
    expect(stored.preview?.phase).toBe('preview-building');
    // Make the fake report a finished deployment whose commit is the OLD sha, and prove it is ignored.
    const dep = server.deployments.get('dep-2');
    if (dep) dep.commit = 'a'.repeat(40);
    server.setStatus('dep-2', 'finished');
    advance();
    await pass();
    expect(spawned).toHaveLength(1);
    expect(previewItem().preview?.phase).toBe('preview-building');
  });

  it('stops, deletes the preview and blocks when the PR was closed outside the flow', async () => {
    await pass();
    server.setStatus('dep-1', 'finished');
    advance();
    prState = 'CLOSED';
    // The PR check runs after the deployment finishes, before the tester starts.
    await pass();
    const stored = previewItem();
    expect(stored.state).toBe('blocked');
    expect(stored.preview?.blockedReason).toBe('PR closed');
    expect(spawned).toHaveLength(0);
    await pass();
    expect(server.requests.some((r) => r.method === 'DELETE' && r.path.endsWith('/previews/210'))).toBe(true);
  });

  it('runs testers one at a time per test backend', async () => {
    writeQueue([item(), item({ id: 2, name: 'ik-other' })]);
    await pass();
    server.setStatus('dep-1', 'finished');
    advance();
    await pass();
    // Two todos share dep-1 in the fake server; only one tester may start.
    expect(spawned).toHaveLength(1);
    const testing = loadTodos(home).items.filter((entry) => entry.preview?.testing);
    expect(testing).toHaveLength(1);
  });

  it('leaves a queue without a coolify block exactly as it was', async () => {
    fs.rmSync(path.join(home, '.config', 'intec', 'todos.yaml'));
    writeRegistry();
    const plain = item({ state: 'done' });
    delete plain.preview;
    writeQueue([plain]);
    const before = fs.readFileSync(path.join(home, '.config', 'intec', 'todos.yaml'), 'utf-8');
    await pass();
    expect(fs.readFileSync(path.join(home, '.config', 'intec', 'todos.yaml'), 'utf-8')).toBe(before);
    expect(previewItem().preview).toBeUndefined();
    expect(previewLabel(undefined)).toBeNull();
  });

  it('blocks a configured project whose connection is missing', async () => {
    fs.rmSync(path.join(home, '.config', 'intec', 'coolify.json'));
    await pass();
    const stored = previewItem();
    expect(stored.state).toBe('blocked');
    expect(stored.preview?.blockedReason).toBe('coolify-config');
  });

  it('blocks a smoke-probe failure as a config problem and never counts it as a round', async () => {
    fs.rmSync(path.join(home, '.config', 'intec', 'todos.yaml'));
    writeRegistry(3, 1, '/api/login');
    writeQueue([item()]);
    await pass();
    server.setStatus('dep-1', 'finished');
    loginStatus = 500;
    advance();
    await pass();
    const stored = previewItem();
    expect(stored.state).toBe('blocked');
    expect(stored.preview?.blockedReason).toBe('coolify-config');
    expect(stored.preview?.round).toBe(0);
    expect(spawned).toHaveLength(0);
  });

  it('blocks a brief without a numbered acceptance criteria section before testing', async () => {
    writeQueue([item({ brief: 'no criteria here' })]);
    await pass();
    server.setStatus('dep-1', 'finished');
    advance();
    await pass();
    expect(previewItem().preview?.blockedReason).toBe('coolify-config');
    // The build is healthy, but the tester never starts without a numbered criteria section.
    expect(spawned).toHaveLength(0);
    expect(logs.join('\n')).toContain('Acceptance criteria');
  });
});

describe('cleanup allowlist', () => {
  it('refuses a foreign application uuid', () => {
    const config = {
      appUuid: 'app-ik25', maxTestRounds: 3, previewTimeoutMin: 40, fallbackPollMin: 5,
      basePath: '', healthPath: '/', httpsPort: 443, testAccountFile: 'x', testBackend: 't',
      forbiddenAreas: [], base: 'main',
    } satisfies CoolifyProjectConfig;
    expect(() => assertCleanupAllowed(config, 'app-foreign', 210)).toThrow(/refusing/);
    expect(() => assertCleanupAllowed(config, 'app-ik25', 210)).not.toThrow();
  });

  it('treats a second delete as success and never throws on a failure', async () => {
    const adapter = httpCoolifyAdapter({ version: 1, url: server.url, apiToken: server.token, updatedAt: '' });
    await adapter.createPreview(server.appUuid, { pullRequestId: 210, commit: sha });
    const config = {
      appUuid: server.appUuid, maxTestRounds: 3, previewTimeoutMin: 40, fallbackPollMin: 5,
      basePath: '', healthPath: '/', httpsPort: 443, testAccountFile: 'x', testBackend: 't',
      forbiddenAreas: [], base: 'main',
    } satisfies CoolifyProjectConfig;
    const quiet = { push: (line: string) => logs.push(line) };
    const lines = (line: string): void => quiet.push(line);
    expect(await cleanupPreview(adapter, config, 210, lines)).toBe('deleted');
    expect(await cleanupPreview(adapter, config, 210, lines)).toBe('missing');
    const broken = httpCoolifyAdapter({ version: 1, url: 'http://127.0.0.1:1', apiToken: 'x', updatedAt: '' });
    expect(await cleanupPreview(broken, config, 210, lines)).toBe('failed');
  });
});

describe('tester contract', () => {
  const baseCtx: EvidenceContext = {
    dir: '/tmp', startMs: 0, endMs: Number.MAX_SAFE_INTEGER, expectedSha: 'a'.repeat(40), todoId: 7, round: 2,
  };

  function verdictOf(rows: string, header: Record<string, string> = {}): string {
    const required: Record<string, string> = {
      todo: '7', project: 'p', branch: 'b', tested_sha: 'a'.repeat(40), preview_host: 'h',
      deployment_uuid: 'd', round: '2/3', tester_model: 'm', test_account: 'u', time: 't',
      be_sha: 'unknown', be_deployment_uuid: 'unknown', db_schema_version: 'unknown',
      submodules: 'off', tls: 'verified', env_fingerprint: 'f', data_prefix: DATA_PREFIX(7, 2),
      db_state: 'shared', not_tested: 'none', overall: 'pass', ...header,
    };
    return [...Object.entries(required).map(([k, v]) => `${k}: ${v}`), rows].join('\n');
  }

  it('extracts only a numbered acceptance criteria section', () => {
    expect(acceptanceCriteriaOf('x\n## Acceptance criteria\n1. a\n2. b\n')).toContain('1. a');
    expect(acceptanceCriteriaOf('## Acceptance criteria\nnothing numbered')).toBeNull();
    expect(acceptanceCriteriaOf('no section')).toBeNull();
  });

  it('marks a verdict with a missing header field inconclusive', () => {
    const parsed = parseVerdict(verdictOf('| AC-1 | PASS | s | e | x | y |', { tls: '' }));
    expect(parsed.missing).toContain('tls');
    expect(enforceEvidence(parsed, baseCtx).overall).toBe('inconclusive');
  });

  it('turns a PASS without fresh evidence into a FAIL', () => {
    const parsed = parseVerdict(verdictOf('| AC-1 | PASS | s | evidence/missing.png | x | y |'));
    const outcome = enforceEvidence(parsed, baseCtx);
    expect(outcome.overall).toBe('fail');
    expect(outcome.rows[0].result).toBe('FAIL');
  });

  it('requires a screenshot for a login AC', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-evidence-'));
    fs.writeFileSync(path.join(dir, 'login.txt'), 'text evidence');
    const parsed = parseVerdict(verdictOf('| AC-1 | PASS | login | login.txt | x | y |'));
    expect(enforceEvidence(parsed, { ...baseCtx, dir }).overall).toBe('fail');
    fs.writeFileSync(path.join(dir, 'login.png'), 'png');
    const withShot = parseVerdict(verdictOf('| AC-1 | PASS | login | login.png | x | y |'));
    expect(enforceEvidence(withShot, { ...baseCtx, dir }).overall).toBe('pass');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('treats a verdict for another SHA, another prefix or a redeploy as inconclusive', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-evidence-'));
    fs.writeFileSync(path.join(dir, 'e.txt'), 'x');
    const row = '| AC-1 | PASS | s | e.txt | x | y |';
    const wrongSha = parseVerdict(verdictOf(row, { tested_sha: 'b'.repeat(40) }));
    expect(enforceEvidence(wrongSha, { ...baseCtx, dir }).overall).toBe('inconclusive');
    const wrongPrefix = parseVerdict(verdictOf(row, { data_prefix: 'ik7r1-' }));
    expect(enforceEvidence(wrongPrefix, { ...baseCtx, dir }).overall).toBe('inconclusive');
    const redeployed = parseVerdict(verdictOf(row, { db_schema_version: '42' }));
    expect(enforceEvidence(redeployed, {
      ...baseCtx, dir, baseline: { beSha: null, beDeploymentUuid: null, dbSchemaVersion: '41' },
    }).overall).toBe('inconclusive');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('treats a FAIL based on another round prefix as not attributable', () => {
    const parsed = parseVerdict(verdictOf('| AC-2 | FAIL | đọc bản ghi ik7r1-3 | e | x | thiếu |'));
    const outcome = enforceEvidence(parsed, baseCtx);
    expect(outcome.overall).toBe('inconclusive');
  });

  it('points the tester at env names only and names every forbidden area', () => {
    const prompt = buildTesterPrompt({
      item: item(),
      config: {
        appUuid: 'a', maxTestRounds: 3, previewTimeoutMin: 40, fallbackPollMin: 5, basePath: '/tms',
        healthPath: '/tms', httpsPort: 9443, previewHostTemplate: 'x', testAccountFile: 'x', testBackend: 't',
        forbiddenAreas: ['thanh toán thật'], base: 'main',
      },
      preview: {
        phase: 'ai-testing', round: 1, maxRounds: 3, headSha: sha, previewHost: 'h', deploymentUuid: 'dep-1',
      },
      round: 1,
      dataPrefix: 'ik1r1-',
      acceptanceCriteria: '1. a',
      testerModel: 'm',
      reportDir: '/w/plans/reports',
    });
    expect(prompt).toContain('QA_BASE_URL');
    expect(prompt).toContain('thanh toán thật');
    expect(prompt).toContain('ik1r1-');
    expect(prompt).not.toContain('fake-pass');
    expect(prompt).not.toContain('account.json');
    expect(prompt).not.toContain(server.token);
  });

  it('detects a dirty worktree but allows untracked plans output', () => {
    const dirty = (porcelain: string): GitRun => () => ok(porcelain);
    expect(worktreeDirty(dirty('?? plans/reports/verdict.md\n'), '/w')).toBe(false);
    expect(worktreeDirty(dirty(' M src/app.ts\n'), '/w')).toBe(true);
  });
});
