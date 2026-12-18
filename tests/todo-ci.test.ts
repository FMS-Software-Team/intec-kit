import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { registryPath } from '../src/projects.js';
import { parseArgs } from '../src/args.js';
import { todo as todoCommand } from '../src/commands.js';
import {
  approveTodo, attachTodoPr, ciFixPrompt, closeTodo, evaluateCi, loadTodos, parsePrUrl, pendingNotifications,
  pollTodoCi, readGithubCi, readGitlabCi, runQueue, saveTodos, todosLockPath, waitForTodos,
  CI_MAX_PR_REQUESTS, type CiRunner, type TodoItem, type TodoQueue,
} from '../src/todos.js';
import { blankPreviewData } from '../src/preview-lifecycle.js';

// ---------------------------------------------------------------------------
// fixtures: the JSON `gh` and `glab` really return, trimmed to the fields intec reads

const GH_PENDING = JSON.stringify({
  number: 12, state: 'OPEN', isDraft: false, headRefOid: 'aaa1111',
  statusCheckRollup: [
    { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' },
    { __typename: 'CheckRun', name: 'test', status: 'IN_PROGRESS', conclusion: '' },
  ],
});

const GH_GREEN = JSON.stringify({
  number: 12, state: 'OPEN', isDraft: false, headRefOid: 'aaa1111',
  statusCheckRollup: [
    { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' },
    { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' },
  ],
});

const GH_RED = JSON.stringify({
  number: 12, state: 'OPEN', isDraft: false, headRefOid: 'aaa1111',
  statusCheckRollup: [
    { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' },
    { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' },
  ],
});

const GH_DRAFT = JSON.stringify({
  number: 12, state: 'OPEN', isDraft: true, headRefOid: 'aaa1111',
  statusCheckRollup: [{ __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' }],
});

const GH_CANCELLED = JSON.stringify({
  number: 12, state: 'OPEN', isDraft: false, headRefOid: 'aaa1111',
  statusCheckRollup: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'CANCELLED' }],
});

const GH_SKIPPED_ONLY = JSON.stringify({
  number: 12, state: 'OPEN', isDraft: false, headRefOid: 'aaa1111',
  statusCheckRollup: [
    { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SKIPPED' },
    { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'NEUTRAL' },
  ],
});

const GH_SKIPPED_WITH_PASS = JSON.stringify({
  number: 12, state: 'OPEN', isDraft: false, headRefOid: 'aaa1111',
  statusCheckRollup: [
    { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' },
    { __typename: 'CheckRun', name: 'docs', status: 'COMPLETED', conclusion: 'SKIPPED' },
  ],
});

const GH_EMPTY = JSON.stringify({ number: 12, state: 'OPEN', isDraft: false, headRefOid: 'aaa1111', statusCheckRollup: [] });

const GH_MERGED = JSON.stringify({ number: 12, state: 'MERGED', isDraft: false, headRefOid: 'aaa1111', statusCheckRollup: [] });

const GH_CLOSED = JSON.stringify({ number: 12, state: 'CLOSED', isDraft: false, headRefOid: 'aaa1111', statusCheckRollup: [] });

function glMr(sha: string, status: string): string {
  return JSON.stringify({
    state: 'opened', draft: false, sha,
    head_pipeline: { id: 77, sha, status },
  });
}

const GL_JOBS_PENDING = JSON.stringify([
  { name: 'build', status: 'success' },
  { name: 'test', status: 'running' },
]);
const GL_JOBS_GREEN = JSON.stringify([{ name: 'build', status: 'success' }, { name: 'test', status: 'success' }]);
const GL_JOBS_RED = JSON.stringify([{ name: 'build', status: 'success' }, { name: 'test', status: 'failed' }]);
/** GitLab calls this pipeline `success`; the PO rule makes an `allow_failure` failure count. */
const GL_JOBS_ALLOW_FAILURE = JSON.stringify([
  { name: 'build', status: 'success' },
  { name: 'lint', status: 'failed', allow_failure: true },
]);

// ---------------------------------------------------------------------------
// harness

let home: string;
let repoDir: string;
let logs: string[];

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-todo-ci-'));
  repoDir = path.join(home, 'work', 'be');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(path.dirname(registryPath(home)), { recursive: true });
  fs.writeFileSync(registryPath(home), `version: 1\nsessions:\n  - { name: be, cwd: ${JSON.stringify(repoDir)}, role: dev }\n`);
  logs = [];
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

const PR_URL = 'https://github.com/acme/app/pull/12';
const MR_URL = 'https://gitlab.example.com:8443/team/sub/app/-/merge_requests/7';

function baseItem(id: number, overrides: Partial<TodoItem> = {}): TodoItem {
  return {
    id,
    projects: ['be'],
    agent: 'pi',
    model: null,
    effort: null,
    name: `job-${id}`,
    brief: `Objective: job ${id}`,
    after: [],
    state: 'ready',
    createdAt: '2026-12-01T00:00:00.000Z',
    worktreePath: path.join(home, 'wt', `job-${id}`),
    orcaSessionId: null,
    operationId: null,
    branch: `todo/${id}`,
    error: null,
    notifyThread: 'thread-1',
    ...overrides,
  };
}

/** A finished todo with a PR attached and a thread: the shape every CI pass works on. */
function doneItem(overrides: Partial<TodoItem> = {}): TodoItem {
  return baseItem(1, {
    state: 'done',
    pr: { url: PR_URL, number: 12, provider: 'github', host: 'github.com', repo: 'acme/app' },
    ci: { state: 'pending', sha: null, failed: [], checkedAt: null },
    ...overrides,
  });
}

function seed(items: TodoItem[], defaults = { agent: 'pi', model: null, effort: null }): void {
  saveTodos(home, { version: 1, maxParallel: 2, defaults, items });
}

/**
 * A fake `gh`/`glab`: one response per call, in order. `!<exit>:<stderr>` answers a failing CLI,
 * `enoent` a missing binary — the two shapes the real runner returns.
 */
function fakeCli(responses: { gh?: string[]; glab?: string[] }, calls: string[][] = []): CiRunner {
  const gh = [...(responses.gh ?? [])];
  const glab = [...(responses.glab ?? [])];
  return (cmd, args) => {
    calls.push([cmd, ...args]);
    const next = (cmd === 'gh' ? gh : glab).shift();
    if (next === undefined) return { status: 1, stdout: '', stderr: `unexpected ${cmd} call` };
    if (next === 'enoent') return { status: 1, stdout: '', stderr: `spawnSync ${cmd} ENOENT` };
    const failure = /^!(\d+):(.*)$/.exec(next);
    if (failure) return { status: Number(failure[1]), stdout: '', stderr: failure[2] };
    return { status: 0, stdout: next };
  };
}

interface Sent {
  thread: string;
  text: string;
  sendId: string;
}

function recorder(fail = false): { sent: Sent[]; notify: (thread: string, text: string, sendId: string) => { ok: true } | { ok: false; error: string } } {
  const sent: Sent[] = [];
  return {
    sent,
    notify: (thread, text, sendId) => {
      sent.push({ thread, text, sendId });
      return fail ? { ok: false, error: 'boom' } : { ok: true };
    },
  };
}

/** No Orca call is expected in any of these passes; reaching one is a test bug. */
const noOrca = (): never => {
  throw new Error('unexpected Orca call');
};

function pass(options: Parameters<typeof runQueue>[1] = {}) {
  return runQueue(home, {
    run: noOrca,
    cmd: 'orca-ide',
    gitStatus: () => ' M src/x.ts',
    log: (line) => logs.push(line),
    ...options,
  });
}

// ---------------------------------------------------------------------------

describe('parsePrUrl', () => {
  it('reads a GitHub pull request URL', () => {
    expect(parsePrUrl(PR_URL)).toEqual({
      url: PR_URL, number: 12, provider: 'github', host: 'github.com', repo: 'acme/app',
    });
    expect(parsePrUrl(`${PR_URL}/files?w=1`)?.number).toBe(12);
  });

  it('reads a GitLab merge request URL with a port and nested subgroups', () => {
    expect(parsePrUrl(MR_URL)).toEqual({
      url: MR_URL, number: 7, provider: 'gitlab', host: 'gitlab.example.com', repo: 'team/sub/app',
    });
  });

  it('refuses anything else', () => {
    expect(parsePrUrl('https://github.com/acme/app/issues/12')).toBeNull();
    expect(parsePrUrl('not a url')).toBeNull();
    // A GitHub host with a GitLab path is a paste mistake, not a merge request.
    expect(parsePrUrl('https://github.com/acme/app/-/merge_requests/12')).toBeNull();
  });
});

describe('provider reads', () => {
  const github = { url: PR_URL, number: 12, provider: 'github' as const, host: 'github.com', repo: 'acme/app' };
  const gitlab = { url: MR_URL, number: 7, provider: 'gitlab' as const, host: 'gitlab.example.com', repo: 'team/sub/app' };

  it('maps a running check run to pending and asks only for the fields it reads', () => {
    const calls: string[][] = [];
    const obs = readGithubCi(fakeCli({ gh: [GH_PENDING] }, calls), github);
    expect(obs.kind).toBe('ok');
    if (obs.kind !== 'ok') return;
    expect(obs.headSha).toBe('aaa1111');
    expect(obs.checks.map((c) => c.status)).toEqual(['passed', 'pending']);
    expect(calls[0].slice(0, 4)).toEqual(['gh', 'pr', 'view', '12']);
    expect(calls[0].join(' ')).toContain('statusCheckRollup');
  });

  it('reads per-job status for GitLab, so an allow_failure failure is a failure', () => {
    const calls: string[][] = [];
    const obs = readGitlabCi(fakeCli({ glab: [glMr('bbb2222', 'success'), GL_JOBS_ALLOW_FAILURE] }, calls), gitlab);
    expect(obs.kind).toBe('ok');
    if (obs.kind !== 'ok') return;
    expect(obs.checks).toEqual([
      { name: 'build', status: 'passed' },
      { name: 'lint', status: 'failed' },
    ]);
    expect(calls[1][1]).toBe('api');
    expect(calls[1][3]).toBe('gitlab.example.com');
    expect(calls[1].join(' ')).toContain('pipelines/77/jobs');
  });

  it('reports a provider failure instead of guessing', () => {
    expect(readGithubCi(fakeCli({ gh: ['enoent'] }), github)).toMatchObject({ kind: 'error' });
    expect(readGithubCi(fakeCli({ gh: ['!1:HTTP 404'] }), github)).toMatchObject({ kind: 'error' });
    expect(readGithubCi(fakeCli({ gh: ['not json'] }), github)).toMatchObject({ kind: 'error' });
    expect(readGitlabCi(fakeCli({ glab: ['!1:no auth'] }), gitlab)).toMatchObject({ kind: 'error' });
  });
});

describe('the CI state machine', () => {
  const now = Date.parse('2026-12-01T10:00:00.000Z');

  function read(fixture: string, sha: string | null = 'aaa1111') {
    const obs = readGithubCi(fakeCli({ gh: [fixture] }), {
      url: PR_URL, number: 12, provider: 'github', host: 'github.com', repo: 'acme/app',
    });
    if (obs.kind === 'ok') obs.headSha = sha;
    return obs;
  }

  it('pending → green on the same commit', () => {
    const item = doneItem();
    const first = evaluateCi(item, read(GH_PENDING), now);
    expect(first.outcome).toBe('pending');
    expect(first.ci.sha).toBe('aaa1111');
    const second = evaluateCi({ ...item, ci: first.ci }, read(GH_GREEN), now + 1000);
    expect(second.outcome).toBe('green');
    expect(second.ci.failed).toEqual([]);
  });

  it('pending → red names the failed job once', () => {
    const item = doneItem();
    const ev = evaluateCi(item, read(GH_RED), now);
    expect(ev.outcome).toBe('red');
    expect(ev.ci.failed).toEqual(['test']);
    expect(ev.ci.state).toBe('red');
  });

  it('a new head sha resets the conclusion but never the round budget', () => {
    const item = doneItem({
      ciFixRounds: 2,
      ci: { state: 'red', sha: 'aaa1111', failed: ['test'], checkedAt: '2026-12-01T09:00:00.000Z' },
      lastFixSha: 'aaa1111',
    });
    const ev = evaluateCi(item, read(GH_PENDING, 'ccc3333'), now);
    // The failed job of the old commit is not evidence about the new one.
    expect(ev.outcome).toBe('pending');
    expect(ev.ci).toMatchObject({ sha: 'ccc3333', state: 'pending', failed: [] });
    expect(item.ciFixRounds).toBe(2);
    expect(evaluateCi({ ...item, ci: ev.ci }, read(GH_GREEN, 'ccc3333'), now + 500).outcome).toBe('green');
  });

  it('0 checks become none after the grace window, never green', () => {
    const item = doneItem({
      ci: { state: 'pending', sha: 'aaa1111', failed: [], checkedAt: null, graceUntil: new Date(now + 90_000).toISOString() },
    });
    expect(evaluateCi(item, read(GH_EMPTY), now).outcome).toBe('pending');
    const late = evaluateCi(item, read(GH_EMPTY), now + 120_000);
    expect(late.outcome).toBe('none');
    expect(late.ci.state).toBe('none');
    expect(late.ci.reason).toContain('không có check');
  });

  it('skipped/neutral mixed with a pass is green; alone it never is', () => {
    const item = doneItem();
    expect(evaluateCi(item, read(GH_SKIPPED_WITH_PASS), now).outcome).toBe('green');
    const alone = evaluateCi(item, read(GH_SKIPPED_ONLY), now);
    expect(alone.outcome).not.toBe('green');
    expect(alone.outcome).toBe('pending');
  });

  it('maps an unknown or garbage answer to pending, and to none only after 3 read failures', () => {
    const item = doneItem();
    let ci = item.ci;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const ev = evaluateCi({ ...item, ci }, read('garbage'), now);
      ci = ev.ci;
      expect(ev.outcome).not.toBe('green');
      expect(ev.outcome).not.toBe('red');
      expect(ev.outcome).toBe(attempt < 3 ? 'pending' : 'none');
    }
    expect(ci?.state).toBe('none');
  });

  it('pending → red on GitLab too, naming the failed job', () => {
    const obs = readGitlabCi(fakeCli({ glab: [glMr('bbb2222', 'failed'), GL_JOBS_RED] }), {
      url: MR_URL, number: 7, provider: 'gitlab', host: 'gitlab.example.com', repo: 'team/sub/app',
    });
    const ev = evaluateCi(doneItem(), obs, now);
    expect(ev.outcome).toBe('red');
    // The job is named, and so is the summary GitLab itself called failed.
    expect(ev.ci.failed).toContain('test');
    expect(ev.ci.failed).toContain('pipeline');
    expect(ev.ci.infra).toBeUndefined();
  });

  it('keeps a cancelled run red but flags it as infrastructure', () => {
    const ev = evaluateCi(doneItem(), read(GH_CANCELLED), now);
    expect(ev.outcome).toBe('red');
    expect(ev.ci.infra).toBe(true);
    expect(ev.ci.reason).toContain('huỷ');
  });

  it('treats a draft PR as pending: no pass is claimed before the PR is ready', () => {
    expect(evaluateCi(doneItem(), read(GH_DRAFT), now).outcome).toBe('pending');
  });

  it('never greens a GitLab pipeline GitLab itself calls failed, even when every listed job passed', () => {
    const obs = readGitlabCi(fakeCli({ glab: [glMr('bbb2222', 'failed'), GL_JOBS_GREEN] }), {
      url: MR_URL, number: 7, provider: 'gitlab', host: 'gitlab.example.com', repo: 'team/sub/app',
    });
    const ev = evaluateCi(doneItem(), obs, now);
    expect(ev.outcome).toBe('red');
    expect(ev.ci.failed).toContain('pipeline');
  });

  it('reads a `locked` GitLab MR as open, not closed', () => {
    const obs = readGitlabCi(fakeCli({
      glab: [JSON.stringify({ state: 'locked', draft: false, sha: 'bbb2222', head_pipeline: null })],
    }), { url: MR_URL, number: 7, provider: 'gitlab', host: 'gitlab.example.com', repo: 'team/sub/app' });
    expect(obs.kind === 'ok' ? obs.prState : null).toBe('open');
  });

  it('accepts a merged PR and refuses nothing for a closed one', () => {
    expect(evaluateCi(doneItem(), read(GH_MERGED), now)).toMatchObject({ outcome: 'merged', ci: { merged: true } });
    expect(evaluateCi(doneItem(), read(GH_CLOSED), now).outcome).toBe('closed');
  });
});

describe('the poll pass inside todo run', () => {
  it('pass 1 stays pending with no done report; pass 2 green sends one done and approve unlocks', () => {
    seed([doneItem()]);
    const rec = recorder();
    pass({ ciRunner: fakeCli({ gh: [GH_PENDING] }), notify: rec.notify });
    expect(loadTodos(home).items[0].ci?.state).toBe('pending');
    // The bot still hears the code is done, but the line is not a CI pass.
    expect(rec.sent).toHaveLength(1);
    expect(rec.sent[0].text).toContain('code-done');
    expect(rec.sent[0].text).not.toContain('CI xanh');
    expect(() => approveTodo(home, 1)).toThrow(/CI pending/);

    pass({ ciRunner: fakeCli({ gh: [GH_GREEN] }), notify: rec.notify });
    expect(loadTodos(home).items[0].ci?.state).toBe('green');
    const doneMessages = rec.sent.filter((entry) => entry.text.includes('CI xanh'));
    expect(doneMessages).toHaveLength(1);
    expect(doneMessages[0].text).toContain('done');
    expect(doneMessages[0].text).toContain(`[PR #12](${PR_URL})`);
    expect(doneMessages[0].text).toContain('sha aaa1111');

    const approved = approveTodo(home, 1);
    expect(approved.item.state).toBe('approved');
  });

  it('never calls a provider while the queue lock is held, so another todo can mutate', () => {
    seed([doneItem()]);
    let added = 0;
    const runner: CiRunner = () => {
      expect(fs.existsSync(todosLockPath(home))).toBe(false);
      // A concurrent command writing the queue must not be blocked by the poll.
      if (added === 0) added = attachTodoPr(home, 1, MR_URL).id;
      return { status: 0, stdout: GH_GREEN };
    };
    pass({ ciRunner: runner, notify: recorder().notify });
    expect(added).toBe(1);
    expect(loadTodos(home).items[0].pr?.provider).toBe('gitlab');
  });

  it('reports a red run once per commit and hands the worker exactly one fix task', () => {
    seed([doneItem()]);
    const sent: string[] = [];
    const rec = recorder();
    const ciSend = (item: TodoItem, text: string): boolean => {
      sent.push(text);
      const queue = loadTodos(home);
      const fresh = queue.items.find((entry) => entry.id === item.id);
      if (fresh) {
        fresh.state = 'done';
        saveTodos(home, queue);
      }
      return true;
    };
    pass({ ciRunner: fakeCli({ gh: [GH_RED], glab: [GH_RED] }), notify: rec.notify, ciSend });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('CI is red');
    expect(sent[0]).toContain(PR_URL);
    expect(sent[0]).toContain('aaa1111');
    expect(sent[0]).toContain('test');
    const item = loadTodos(home).items[0];
    expect(item.ciFixRounds).toBe(1);
    expect(item.lastFixSha).toBe('aaa1111');
    expect(rec.sent.filter((entry) => entry.text.includes('vòng 1/4'))).toHaveLength(1);

    // The same sha coming back red does not buy a second round: the worker finished unchanged.
    pass({ ciRunner: fakeCli({ gh: [GH_RED] }), notify: rec.notify, ciSend });
    expect(sent).toHaveLength(1);
    expect(loadTodos(home).items[0].state).toBe('blocked');
    expect(loadTodos(home).items[0].error).toContain('chưa push commit mới');
  });

  it('stops after 4 red rounds with one blocked report and no 5th send', () => {
    seed([doneItem()]);
    const sent: string[] = [];
    const rec = recorder();
    const ciSend = (item: TodoItem): boolean => {
      sent.push(item.name);
      const queue = loadTodos(home);
      const fresh = queue.items.find((entry) => entry.id === item.id);
      if (fresh) {
        fresh.state = 'done';
        saveTodos(home, queue);
      }
      return true;
    };
    for (let round = 1; round <= 5; round += 1) {
      // Each round the worker pushed a new commit; the red comes back on the new sha.
      const sha = `sha${round}000`;
      const queue = loadTodos(home);
      const item = queue.items[0];
      item.state = 'done';
      item.ci = { state: 'pending', sha, failed: [], checkedAt: null };
      saveTodos(home, queue);
      const fixture = JSON.stringify({
        number: 12, state: 'OPEN', isDraft: false, headRefOid: sha,
        statusCheckRollup: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }],
      });
      pass({ ciRunner: fakeCli({ gh: [fixture] }), notify: rec.notify, ciSend });
    }
    expect(sent).toHaveLength(4);
    expect(rec.sent.filter((entry) => entry.text.includes('vòng 4/4'))).toHaveLength(1);
    expect(rec.sent.filter((entry) => entry.text.includes('blocked'))).toHaveLength(1);
    expect(rec.sent.filter((entry) => entry.text.includes('CI đỏ quá 4/4 vòng'))).toHaveLength(1);
    const item = loadTodos(home).items[0];
    expect(item.state).toBe('blocked');
    expect(item.ciFixRounds).toBe(4);
    expect(item.error).toContain('4/4');
  });

  it('counts no round when the fix task could not be delivered, and retries on the next pass', () => {
    seed([doneItem()]);
    const rec = recorder();
    pass({ ciRunner: fakeCli({ gh: [GH_RED] }), notify: rec.notify, ciSend: () => false });
    const undelivered = loadTodos(home).items[0];
    expect(undelivered.ciFixRounds ?? 0).toBe(0);
    expect(undelivered.lastFixSha).toBeUndefined();
    expect(undelivered.state).toBe('done');
    expect(rec.sent.some((entry) => entry.text.includes('vòng'))).toBe(false);

    pass({ ciRunner: fakeCli({ gh: [GH_RED] }), notify: rec.notify, ciSend: () => true });
    expect(loadTodos(home).items[0].ciFixRounds).toBe(1);
  });

  it('drops a green conclusion when the provider cannot be read any more', () => {
    seed([doneItem({ ci: { state: 'green', sha: 'aaa1111', failed: [], checkedAt: null } })]);
    pass({ ciRunner: fakeCli({ gh: ['enoent'] }), notify: recorder().notify });
    expect(loadTodos(home).items[0].ci?.state).toBe('pending');
    expect(() => approveTodo(home, 1)).toThrow(/CI pending/);
  });

  it('never hands a cancelled run to the worker', () => {
    seed([doneItem()]);
    const sent: string[] = [];
    const rec = recorder();
    pass({ ciRunner: fakeCli({ gh: [GH_CANCELLED] }), notify: rec.notify, ciSend: (item) => { sent.push(item.name); return true; } });
    expect(sent).toEqual([]);
    // code-done (the worker finished) plus the infrastructure red line, and no fix task.
    expect(rec.sent).toHaveLength(2);
    expect(rec.sent.map((entry) => entry.text).join('\n')).toContain('không giao worker');
    expect(loadTodos(home).items[0].state).toBe('done');
    expect(loadTodos(home).items[0].ci?.infra).toBe(true);
  });

  it('keeps pending and consumes no round when the CLI is missing, then degrades to none', () => {
    seed([doneItem()]);
    const sent: string[] = [];
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      pass({ ciRunner: fakeCli({ gh: ['enoent'] }), notify: recorder().notify, ciSend: (item) => { sent.push(item.name); return true; } });
    }
    const item = loadTodos(home).items[0];
    expect(sent).toEqual([]);
    expect(item.ci?.state).toBe('none');
    expect(item.ci?.reason).toContain('ENOENT');
    expect(item.ciFixRounds ?? 0).toBe(0);
  });

  it('re-sends a green report that crashed before it was recorded, with the same send id', () => {
    seed([doneItem()]);
    const failing = recorder(true);
    pass({ ciRunner: fakeCli({ gh: [GH_GREEN] }), notify: failing.notify });
    expect(loadTodos(home).items[0].ci?.state).toBe('green');
    expect(loadTodos(home).items[0].notified ?? []).toEqual([]);
    const crashed = failing.sent.find((entry) => entry.text.includes('CI xanh'));
    expect(crashed).toBeDefined();

    const rec = recorder();
    pass({ ciRunner: fakeCli({ gh: [GH_GREEN] }), notify: rec.notify });
    expect(rec.sent).toHaveLength(1);
    // The retry is the same message: the bot cannot post the crash and the retry twice.
    expect(rec.sent[0].sendId).toBe(crashed?.sendId);
    // The queue recorded it, so a third pass stays quiet (the same send id would also dedupe it).
    pass({ ciRunner: fakeCli({ gh: [GH_GREEN] }), notify: rec.notify });
    expect(rec.sent).toHaveLength(1);
  });

  it('blocks a todo whose PR was closed without a merge, and stops polling it', () => {
    seed([doneItem()]);
    const rec = recorder();
    pass({ ciRunner: fakeCli({ gh: [GH_CLOSED] }), notify: rec.notify });
    const item = loadTodos(home).items[0];
    expect(item.state).toBe('blocked');
    expect(item.error).toContain('đã đóng');

    // One failed report for the blocked todo, then silence: the PR is not read again.
    const second = recorder();
    pass({ ciRunner: fakeCli({ gh: [GH_GREEN] }), notify: second.notify });
    expect(second.sent).toHaveLength(1);
    expect(second.sent[0].text).toContain('blocked');
    const third = recorder();
    pass({ ciRunner: fakeCli({ gh: [GH_GREEN] }), notify: third.notify });
    expect(third.sent).toEqual([]);
  });

  it('polls GitLab with the stored host and reports an MR link', () => {
    seed([baseItem(1, {
      state: 'done',
      pr: { url: MR_URL, number: 7, provider: 'gitlab', host: 'gitlab.example.com', repo: 'team/sub/app' },
      ci: { state: 'pending', sha: null, failed: [], checkedAt: null },
    })]);
    const rec = recorder();
    const calls: string[][] = [];
    pass({ ciRunner: fakeCli({ glab: [glMr('bbb2222', 'running'), GL_JOBS_PENDING] }, calls), notify: rec.notify });
    expect(loadTodos(home).items[0].ci?.state).toBe('pending');

    pass({ ciRunner: fakeCli({ glab: [glMr('bbb2222', 'success'), GL_JOBS_GREEN] }, calls), notify: rec.notify });
    const greenMessage = rec.sent.find((entry) => entry.text.includes('CI xanh'));
    expect(greenMessage?.text).toContain(`[MR !7](${MR_URL})`);
    expect(calls[1][0]).toBe('glab');
    expect(calls[1].join(' ')).toContain('--hostname gitlab.example.com');
  });

  it('skips todos with no PR, with a preview stack, or already approved/cancelled', () => {
    seed([
      doneItem(),
      baseItem(2, { state: 'done' }),
      baseItem(3, { state: 'approved' }),
      baseItem(4, { state: 'cancelled' }),
    ]);
    const calls: string[][] = [];
    pollTodoCi(home, { ciRunner: fakeCli({ gh: [GH_GREEN] }, calls), notify: recorder().notify });
    expect(calls).toHaveLength(1);
  });
});

describe('attaching a PR', () => {
  it('stores provider, host, repo and a grace window, and refuses a second todo on the same URL', () => {
    seed([doneItem({ pr: undefined, ci: undefined }), baseItem(2)]);
    const attached = attachTodoPr(home, 1, `${PR_URL}/files`);
    expect(attached.pr).toMatchObject({ provider: 'github', host: 'github.com', repo: 'acme/app', number: 12 });
    expect(attached.ci?.state).toBe('pending');
    expect(attached.ci?.graceUntil).toBeTruthy();
    expect(() => attachTodoPr(home, 2, PR_URL)).toThrow(/đã gắn vào todo #1/);
  });

  it('refuses a malformed URL', () => {
    seed([baseItem(1)]);
    expect(() => attachTodoPr(home, 1, 'https://github.com/acme/app')).toThrow(/không đọc được PR\/MR/);
  });

  it('refuses a URL whose host is not the project remote', () => {
    execSync('git init -q', { cwd: repoDir });
    execSync('git remote add origin git@gitlab.example.com:acme/app.git', { cwd: repoDir });
    seed([baseItem(1)]);
    expect(() => attachTodoPr(home, 1, PR_URL)).toThrow(/không khớp remote/);
    expect(attachTodoPr(home, 1, 'https://gitlab.example.com/acme/app/-/merge_requests/3').pr?.provider).toBe('gitlab');
  });

  it('resets the CI state and the fix budget when a new URL replaces the old one', () => {
    seed([doneItem({ ciFixRounds: 3, lastFixSha: 'aaa1111', ci: { state: 'red', sha: 'aaa1111', failed: ['test'], checkedAt: null } })]);
    const item = attachTodoPr(home, 1, MR_URL);
    expect(item.ci).toMatchObject({ state: 'pending', sha: null, failed: [] });
    expect(item.ciFixRounds).toBe(0);
    expect(item.lastFixSha).toBeUndefined();
  });
});

describe('the gate on approve, close and wait', () => {
  it('refuses approve for pending, red and none, and allows green or ci.required: false', () => {
    const states = [
      { state: 'pending' as const },
      { state: 'red' as const, failed: ['test'] },
      { state: 'none' as const, reason: 'không có check' },
    ];
    for (const ci of states) {
      seed([doneItem({ ci: { sha: 'aaa1111', checkedAt: null, failed: [], ...ci } })]);
      expect(() => approveTodo(home, 1)).toThrow(/chỉ approve khi CI xanh/);
    }

    seed([doneItem({ ci: { state: 'green', sha: 'aaa1111', failed: [], checkedAt: null } })]);
    expect(approveTodo(home, 1).item.state).toBe('approved');

    // The project switches the gate off: a pending CI no longer blocks the decision.
    fs.writeFileSync(registryPath(home),
      `version: 1\nsessions:\n  - { name: be, cwd: ${JSON.stringify(repoDir)}, role: dev, ci: { required: false } }\n`);
    seed([doneItem()]);
    expect(approveTodo(home, 1).item.state).toBe('approved');
  });

  it('records who forced an approval past a red CI, and only with a reason', () => {
    seed([doneItem({ ci: { state: 'red', sha: 'aaa1111', failed: ['test'], checkedAt: null } })]);
    expect(() => approveTodo(home, 1, { force: true })).toThrow(/cần --reason/);
    const { item } = approveTodo(home, 1, { force: true, reason: 'CI infra hỏng' });
    expect(item.state).toBe('approved');
    expect(item.ciForceApprovedBy).toBe('cli');
    expect(item.ciForceReason).toBe('CI infra hỏng');
  });

  it('never upgrades done → approved on close while CI is not green', () => {
    seed([doneItem({ worktreePath: null, ci: { state: 'red', sha: 'aaa1111', failed: ['test'], checkedAt: null } })]);
    const closed = closeTodo(home, 1, { run: noOrca });
    expect(closed.item.state).toBe('done');

    seed([doneItem({ worktreePath: null, ci: { state: 'green', sha: 'aaa1111', failed: [], checkedAt: null } })]);
    expect(closeTodo(home, 1, { run: noOrca }).item.state).toBe('approved');
  });

  it('wait keeps waiting until CI is green, not merely until the worker is done', async () => {
    seed([doneItem()]);
    const pending = await waitForTodos(home, [1], {
      run: noOrca, cmd: 'orca-ide', timeoutMs: 1, intervalMs: 1, sleep: async () => {},
    });
    expect(pending.outcome).toBe('timeout');

    seed([doneItem({ ci: { state: 'green', sha: 'aaa1111', failed: [], checkedAt: null } })]);
    const green = await waitForTodos(home, [1], {
      run: noOrca, cmd: 'orca-ide', timeoutMs: 5_000, intervalMs: 1, sleep: async () => {},
    });
    expect(green.outcome).toBe('done');
  });
});

describe('the CLI surface', () => {
  function capture(run: () => void): string {
    const out: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => { out.push(args.join(' ')); };
    try {
      run();
    } finally {
      console.log = original;
    }
    return out.join('\n');
  }

  it('wait finishes for a todo a person force-approved past a red CI', async () => {
    seed([doneItem({ ci: { state: 'red', sha: 'aaa1111', failed: ['test'], checkedAt: null } })]);
    approveTodo(home, 1, { force: true, reason: 'CI hạ tầng hỏng' });
    const result = await waitForTodos(home, [1], {
      run: noOrca, cmd: 'orca-ide', timeoutMs: 5_000, intervalMs: 1, sleep: async () => {},
    });
    expect(result.outcome).toBe('done');
  });

  it('parses --url and --reason as value flags, so the documented forms reach the command', () => {
    const pr = parseArgs(['todo', 'pr', '1', '--url', PR_URL]);
    expect(pr.flags.url).toBe(PR_URL);
    expect(pr.positional).toEqual(['pr', '1']);

    const approve = parseArgs(['todo', 'approve', '1', '--force', '--reason', 'CI hạ tầng hỏng']);
    expect(approve.flags.force).toBe(true);
    expect(approve.flags.reason).toBe('CI hạ tầng hỏng');
  });

  it('todo pr attaches and prints the provider, todo ci prints the stored conclusion', () => {
    seed([doneItem({ pr: undefined, ci: undefined })]);
    const attached = capture(() => todoCommand(home, { url: PR_URL }, ['pr', '1']));
    expect(attached).toContain('PR #12');
    expect(attached).toContain('github.com');

    const json = JSON.parse(capture(() => todoCommand(home, { json: true }, ['ci', '1'])));
    expect(json).toEqual({
      state: 'pending', sha: null, failed: [], provider: 'github', reason: null, checkedAt: null,
    });
    expect(capture(() => todoCommand(home, {}, ['ci', '1']))).toContain('CI pending');
  });

  it('exits non-zero for an unknown todo and a bad url, and prints none for a todo without a PR', () => {
    seed([baseItem(1)]);
    expect(() => todoCommand(home, { url: PR_URL }, ['pr', '9'])).toThrow(/no todo #9/);
    expect(() => todoCommand(home, { url: 'nope' }, ['pr', '1'])).toThrow(/không đọc được PR\/MR/);
    const json = JSON.parse(capture(() => todoCommand(home, { json: true }, ['ci', '1'])));
    expect(json).toMatchObject({ state: 'none', provider: null, sha: null });
  });

  it('todo list --json exposes pr and ci on a todo that has them', () => {
    seed([doneItem()]);
    const listed = JSON.parse(capture(() => todoCommand(home, { json: true }, ['list', '--all'])));
    expect(listed.items[0].pr).toMatchObject({ provider: 'github', number: 12 });
    expect(listed.items[0].ci.state).toBe('pending');
  });
});

describe('what a fix task says', () => {
  it('names the PR, the short sha and the failed jobs, in English', () => {
    const prompt = ciFixPrompt(doneItem({
      ci: { state: 'red', sha: 'abcdef1234567', failed: ['test (18)', 'lint'], checkedAt: null },
    }));
    expect(prompt).toContain(PR_URL);
    expect(prompt).toContain('abcdef1');
    expect(prompt).toContain('test (18), lint');
    expect(prompt).toMatch(/CI is red/);
  });

  it('a todo without a PR never appears in the code-done path', () => {
    const queue: TodoQueue = {
      version: 1,
      maxParallel: 1,
      items: [baseItem(1, { state: 'done' })],
    };
    // No PR: the plain done line, exactly as before CI existed.
    expect(pendingNotifications(queue)).toHaveLength(1);
    expect(pendingNotifications(queue)[0].line).toContain('done');
  });
});

describe('a finished todo that owes a PR', () => {
  /** A worktree with an `origin` a PR could live on; discovery and the gate read it for real. */
  function worktreeWithRemote(id = 1, remote = 'https://github.com/acme/app.git'): string {
    const dir = path.join(home, 'wt', `job-${id}`);
    fs.mkdirSync(dir, { recursive: true });
    execSync('git init -q', { cwd: dir });
    execSync(`git remote add origin ${remote}`, { cwd: dir });
    return dir;
  }

  it('asks the worker to open one and keeps the todo unfinished', () => {
    const dir = worktreeWithRemote();
    seed([baseItem(1, { state: 'done', worktreePath: dir })]);
    const rec = recorder();
    const asked: string[] = [];
    pass({
      notify: rec.notify,
      ciRunner: fakeCli({}),
      ciSend: (_item, text) => { asked.push(text); return true; },
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('pull/merge request');
    expect(asked[0]).toContain('todo/1');
    expect(asked[0]).toContain('against dev');
    expect(asked[0]).toContain('intec todo pr 1 --url');
    // The bot hears the code is done, but never as a finished, CI-green line.
    expect(rec.sent.some((entry) => entry.text.includes('code-done'))).toBe(true);
    expect(rec.sent.some((entry) => entry.text.includes('CI xanh'))).toBe(false);
    const item = loadTodos(home).items[0];
    expect(item.state).toBe('done');
    expect(item.prRequests).toBe(1);
    expect(item.prRequestSending).toBeUndefined();
    // Not finished: approve and close-approval keep waiting for the PR.
    expect(() => approveTodo(home, 1)).toThrow(/CI/);
  });

  it('keeps asking nobody when the project opted out of the CI gate', () => {
    const dir = worktreeWithRemote();
    fs.writeFileSync(registryPath(home),
      `version: 1\nsessions:\n  - { name: be, cwd: ${JSON.stringify(repoDir)}, role: dev, ci: { required: false } }\n`);
    seed([baseItem(1, { state: 'done', worktreePath: dir })]);
    const rec = recorder();
    const asked: string[] = [];
    const calls: string[][] = [];
    pass({
      notify: rec.notify,
      // A PR exists for the branch, but the project opted out: it must not even be looked up.
      ciRunner: fakeCli({ gh: [JSON.stringify([{ url: PR_URL }])] }, calls),
      ciSend: (_item, text) => { asked.push(text); return true; },
    });
    expect(asked).toEqual([]);
    expect(calls).toEqual([]);
    expect(loadTodos(home).items[0].pr).toBeUndefined();
    expect(loadTodos(home).items[0].prRequests).toBeUndefined();
    // Old behaviour: the done line goes out immediately.
    expect(rec.sent.some((entry) => entry.text.includes('done'))).toBe(true);
  });

  it('never asks for a preview todo: the preview stack owns that PR', () => {
    const dir = worktreeWithRemote();
    seed([baseItem(1, { state: 'done', worktreePath: dir, preview: blankPreviewData(3) })]);
    expect(loadTodos(home).items[0].preview).toBeTruthy();
    const asked: string[] = [];
    const calls: string[][] = [];
    const result = pollTodoCi(home, {
      ciRunner: fakeCli({ gh: [JSON.stringify([{ url: PR_URL }])] }, calls),
      ciSend: (_item, text) => { asked.push(text); return true; },
    });
    expect(calls).toEqual([]);
    expect(asked).toEqual([]);
    expect(result.requested).toEqual([]);
    expect(loadTodos(home).items[0].pr).toBeUndefined();
  });

  it('counts a queued request only once the worker really received it', () => {
    const dir = worktreeWithRemote();
    const pending = { at: '2026-12-16T00:00:00.000Z', text: 'open a PR', via: 'launch' as const, reason: 'no slot' };
    seed([baseItem(1, {
      state: 'done', worktreePath: dir,
      pendingSend: pending, prRequestSending: 1,
    })]);
    const asked: string[] = [];
    const ciSend = (_item: TodoItem, text: string): boolean => { asked.push(text); return true; };

    // Still waiting for a slot: nothing new is sent and no budget is spent.
    pollTodoCi(home, { ciRunner: fakeCli({}), ciSend });
    expect(asked).toEqual([]);
    expect(loadTodos(home).items[0].prRequests).toBeUndefined();
    expect(loadTodos(home).items[0].prRequestSending).toBe(1);

    // The queue shipped it (follow-up recorded) and the worker finished again with no PR.
    const queue = loadTodos(home);
    const item = queue.items[0];
    item.pendingSend = undefined;
    item.followUps = [{ at: '2026-12-16T00:01:00.000Z', text: pending.text, via: 'launch' }];
    saveTodos(home, queue);
    pollTodoCi(home, { ciRunner: fakeCli({}), ciSend });
    expect(loadTodos(home).items[0].prRequests).toBe(2);
    expect(asked).toHaveLength(1);
  });

  it('releases a claim left by a crash instead of waiting forever', () => {
    const dir = worktreeWithRemote();
    seed([baseItem(1, { state: 'done', worktreePath: dir, prRequestSending: 1 })]);
    const asked: string[] = [];
    pollTodoCi(home, {
      ciRunner: fakeCli({}),
      ciSend: (_item, text) => { asked.push(text); return true; },
    });
    // Nothing was ever delivered, so the dead claim costs no budget and the request goes out.
    expect(asked).toHaveLength(1);
    expect(loadTodos(home).items[0].prRequests).toBe(1);
    expect(loadTodos(home).items[0].prRequestSending).toBeUndefined();
  });

  it('close never approves a todo that still owes its PR', () => {
    const dir = worktreeWithRemote();
    seed([baseItem(1, { state: 'done', worktreePath: dir })]);
    const clean = JSON.stringify({ ok: true, result: { branchDeleted: true, branchDeleteOutcome: 'deleted' } });
    const closed = closeTodo(home, 1, { run: () => clean });
    expect(closed.item.state).toBe('done');
    expect(closed.item.worktreePath).toBeNull();
  });

  it('spends no request budget when the send never landed', () => {
    const dir = worktreeWithRemote();
    seed([baseItem(1, { state: 'done', worktreePath: dir })]);
    pass({ notify: recorder().notify, ciRunner: fakeCli({}), ciSend: () => false });
    const item = loadTodos(home).items[0];
    expect(item.prRequests).toBeUndefined();
    expect(item.prRequestSending).toBeUndefined();
    expect(item.state).toBe('done');
  });

  it('blocks after the cap instead of asking forever', () => {
    const dir = worktreeWithRemote();
    seed([baseItem(1, { state: 'done', worktreePath: dir })]);
    const asked: string[] = [];
    const ciSend = (_item: TodoItem, text: string): boolean => { asked.push(text); return true; };
    pass({ notify: recorder().notify, ciRunner: fakeCli({}), ciSend });
    pass({ notify: recorder().notify, ciRunner: fakeCli({}), ciSend });
    expect(asked).toHaveLength(CI_MAX_PR_REQUESTS);
    expect(loadTodos(home).items[0].state).toBe('done');

    const rec = recorder();
    pass({ notify: rec.notify, ciRunner: fakeCli({}), ciSend });
    const item = loadTodos(home).items[0];
    expect(asked).toHaveLength(CI_MAX_PR_REQUESTS);
    expect(item.state).toBe('blocked');
    expect(item.error).toContain('chưa có PR/MR');
    expect(item.error).toContain('intec todo pr 1');

    // The blocked state is reported on the next pass, once, as a failed event.
    const after = recorder();
    pass({ notify: after.notify, ciRunner: fakeCli({}), ciSend });
    expect(after.sent.some((entry) => entry.text.includes('blocked'))).toBe(true);
  });

  it('attaches the PR it finds for the branch, then greens and reports done', () => {
    const dir = worktreeWithRemote();
    seed([baseItem(1, { state: 'done', worktreePath: dir })]);
    const rec = recorder();
    const asked: string[] = [];

    // Pass 1: the worker already opened the PR, so discovery attaches it and nothing is asked.
    pass({
      notify: rec.notify,
      ciRunner: fakeCli({ gh: [JSON.stringify([{ url: PR_URL }])] }),
      ciSend: (_item, text) => { asked.push(text); return true; },
    });
    expect(asked).toEqual([]);
    const discovered = loadTodos(home).items[0];
    expect(discovered.pr).toMatchObject({ provider: 'github', number: 12, url: PR_URL });
    expect(discovered.ci?.state).toBe('pending');
    expect(discovered.prRequests).toBeUndefined();

    // Pass 2: the attached PR's CI is read, and green sends the one done report.
    pass({ notify: rec.notify, ciRunner: fakeCli({ gh: [GH_GREEN] }) });
    expect(rec.sent.filter((entry) => entry.text.includes('CI xanh'))).toHaveLength(1);
    expect(approveTodo(home, 1).item.state).toBe('approved');
  });

  it('does not gate a worktree whose origin cannot be read', () => {
    // No git repo at this path: intec cannot name a PR, so the old behaviour stands.
    seed([baseItem(1, { state: 'done', worktreePath: path.join(home, 'wt', 'gone') })]);
    const asked: string[] = [];
    const result = pollTodoCi(home, { ciRunner: fakeCli({}), ciSend: (_item, text) => { asked.push(text); return true; } });
    expect(asked).toEqual([]);
    expect(result.requested).toEqual([]);
  });
});