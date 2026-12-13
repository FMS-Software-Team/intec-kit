import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import YAML from 'yaml';
import { registryPath, type OrcaRun } from '../src/projects.js';
import { parseArgs } from '../src/args.js';
import {
  acquireLock, addTodo, approveTodo, assertDependencies, buildStartPrompt, cancelTodo, dispatchNow,
  defaultName,
  buildNotificationText, DEFAULT_NOTIFY_PROMPT, NOTIFY_PROMPT_MAX_CHARS,
  findAgent, isEligible, isWithinWindow, listAgents, loadTodos, MISSING_MODEL_ERROR, notificationSendId,
  parseWorktreeCreate, pendingNotifications, resolveNotifyPrompt, resolveTimer, SEND_ID_PATTERN, todosPath, closeTodo,
  parseWorktreeRemoval, removeWorktree, isDirtyWorktreeRefusal,
  reconcileQueue, reconcileReviewChildren, retryLaunchId, retryTodo, reviewsToStart, reviewLockPath,
  runQueue, saveTodos, unblockTodo, resolveNotifyMaxAttempts,
  resolveRunner, resolveReviewer, maxParallelReviews, reviewLogPath, warnLegacyModelFields,
  settleDisabledReviews,
  type ReviewSpawn,
  findAgentTerminal, replyTodo, sendTodo, todosNeedingInput, UNATTENDED_NOTE, failReview,
  updateQueueSettings, waitForTodos, SEND_GRACE_MS, parseMailBlocks, buildReviewPrompt, resolveReview, resolveTurnTimeoutSeconds, reviewTodo, todoShowLines,
  startReviewAttempt, reviewChildArgs,
  reviewLivenessProbe,
  REVIEW_HISTORY_BUDGET, REVIEW_HARD_CAP_MS,
  type AgentRow, type ReviewConfig, type TodoDefaults, type TodoItem, type TodoMail, type TodoQueue,
} from '../src/todos.js';
import { todo as todoCommand } from '../src/commands.js';
import { piSessionDirName } from '../src/pi-session.js';
import { readRun, writeRun, type RunState } from '../src/dashboard/runs.js';

let home: string;
let repoDir: string;
let logs: string[];

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-todos-'));
  repoDir = path.join(home, 'work', 'be');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(path.dirname(registryPath(home)), { recursive: true });
  fs.writeFileSync(
    registryPath(home),
    `version: 1\nsessions:\n  - { name: be, cwd: ${JSON.stringify(repoDir)}, role: dev }\n`,
  );
  logs = [];
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  delete process.env.ORCA_CLI_COMMAND;
  delete process.env.OPENMAUSBOT_CLI_COMMAND;
});

/**
 * Scripted review replies are written without a nonce; a fake terminal stamps the nonce intec asked
 * for into every block it renders, the way a compliant agent would.
 */
function withNonce(text: string, nonce: string): string {
  if (!nonce || !text) return text;
  return text.replace(/<intec-mail(?![^>]*\bnonce=)/g, `<intec-mail nonce="${nonce}"`);
}

function askedNonce(text: string | undefined): string {
  return /nonce ([0-9a-f]{16})/.exec(text ?? '')?.[1] ?? '';
}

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
    createdAt: '2026-11-30T00:00:00.000Z',
    worktreePath: null,
    orcaSessionId: null,
    operationId: null,
    branch: null,
    error: null,
    ...overrides,
  };
}

function seed(
  items: TodoItem[],
  maxParallel = 2,
  defaults: TodoDefaults = { agent: 'pi', model: 'litellm/default', effort: null },
): void {
  saveTodos(home, { version: 1, maxParallel, defaults, items });
}

const worktreeFor = (name: string): string => path.join(home, 'wt', name);

function created(args: string[]): string {
  return args[args.indexOf('--name') + 1];
}

interface FakeOrca {
  run: OrcaRun;
  calls: string[][];
  creates: () => string[][];
}

function fakeOrca(options: { agents?: AgentRow[]; failCreate?: (args: string[]) => string | null } = {}): FakeOrca {
  const calls: string[][] = [];
  const failCreate = options.failCreate;
  const run: OrcaRun = (_cmd, args) => {
    calls.push(args);
    if (args[0] === 'repo' && args[1] === 'list') {
      return JSON.stringify({ ok: true, result: { repos: [{ id: 'repo-be', path: repoDir }] } });
    }
    if (args[0] === 'agent' && args[1] === 'list') {
      return JSON.stringify({ ok: true, result: { agents: options.agents ?? [] } });
    }
    if (args[0] === 'worktree' && args[1] === 'create') {
      const failure = failCreate?.(args) ?? null;
      if (failure) throw new Error(failure);
      const name = created(args);
      const worktreePath = worktreeFor(name);
      return JSON.stringify({
        id: 'req-1',
        ok: true,
        result: {
          worktree: { id: `repo-be::${worktreePath}`, path: worktreePath, branch: `refs/heads/${name}` },
          launch: {
            outcome: { kind: 'terminal', handle: `term-${name}` },
            worktreeId: `repo-be::${worktreePath}`,
            prompt: { delivery: 'submit', outcome: 'handed-to-terminal' },
            receipt: { mode: 'terminal', preferred: 'terminal', reason: 'user-setting', detail: 'started in a terminal' },
            operationId: `op-${name}`,
          },
        },
      });
    }
    throw new Error(`unexpected Orca call: ${args.join(' ')}`);
  };
  return {
    run,
    calls,
    creates: () => calls.filter((c) => c[0] === 'worktree' && c[1] === 'create'),
  };
}

function run(items: TodoItem[] | null, orca: FakeOrca, maxParallel = 2) {
  if (items) seed(items, maxParallel);
  return runQueue(home, { run: orca.run, cmd: 'orca-ide', log: (line) => logs.push(line) });
}

const stateOf = (id: number): string => loadTodos(home).items.find((i) => i.id === id)!.state;

describe('queue file', () => {
  it('starts empty with the default slot count', () => {
    const queue = loadTodos(home);
    expect(queue.items).toEqual([]);
    expect(queue.maxParallel).toBe(2);
  });

  it('round-trips a multiline brief and keeps items ordered by id', () => {
    seed([baseItem(2, { brief: 'Objective: second\nline two' }), baseItem(1)]);
    const text = fs.readFileSync(todosPath(home), 'utf-8');
    expect(text).toContain('brief: |');
    const queue = loadTodos(home);
    expect(queue.items.map((i) => i.id)).toEqual([1, 2]);
    expect(queue.items[1].brief).toBe('Objective: second\nline two');
  });

  it('rejects duplicate ids and an unknown state', () => {
    seed([baseItem(1), baseItem(1)]);
    expect(() => loadTodos(home)).toThrow(/duplicate todo id/);
    saveTodos(home, { version: 1, maxParallel: 2, items: [baseItem(1, { state: 'weird' as TodoItem['state'] })] });
    expect(() => loadTodos(home)).toThrow(/state/);
  });
});

describe('dependencies', () => {
  it('rejects unknown ids, self-dependency and cycles', () => {
    expect(() => assertDependencies([baseItem(1, { after: [99] })])).toThrow(/unknown todo #99/);
    expect(() => assertDependencies([baseItem(1, { after: [1] })])).toThrow(/depend on itself/);
    expect(() => assertDependencies([baseItem(1, { after: [2] }), baseItem(2, { after: [1] })])).toThrow(/cycle/);
    seed([baseItem(1, { after: [2] }), baseItem(2, { after: [1] })]);
    expect(() => loadTodos(home)).toThrow(/cycle/);
  });

  it('add refuses an unknown dependency id and leaves the queue untouched', () => {
    expect(() => addTodo(home, { projects: ['be'], brief: 'Objective: x', after: [42] })).toThrow(/unknown todo #42/);
    expect(loadTodos(home).items).toEqual([]);
  });

  it('is eligible only when every dependency is approved', () => {
    const items = [baseItem(1, { state: 'done' }), baseItem(2, { after: [1] })];
    expect(isEligible(items[1], items)).toBe(false);
    items[0].state = 'approved';
    expect(isEligible(items[1], items)).toBe(true);
  });
});

describe('add', () => {
  it('derives the worktree name from the objective when --name is absent', () => {
    const item = addTodo(home, { projects: ['be'], brief: 'Workspace: x\nObjective: Thêm hàng đợi todo per-máy\n' });
    expect(item.name).toBe('them-hang-doi-todo-per-may');
    expect(item.state).toBe('ready');
    expect(item.after).toEqual([]);
    expect(item.model).toBeNull();
  });

  it('rejects an unknown project alias', () => {
    expect(() => addTodo(home, { projects: ['nope'], brief: 'Objective: x' })).toThrow(/unknown project alias/);
  });

  it('dedupes project aliases and keeps explicit fields', () => {
    const item = addTodo(home, {
      projects: ['be', 'be'],
      brief: 'Objective: x',
      agent: 'pi',
      model: 'litellm/x',
      effort: 'high',
      name: 'custom',
      after: [],
    });
    expect(item.projects).toEqual(['be']);
    expect(item.agent).toBe('pi');
    expect(item.name).toBe('custom');
    // A per-todo model is no longer frozen onto the todo; the run resolves it from config.
    expect(item.model).toBeNull();
    expect(item.effort).toBeNull();
  });

  it('rejects a runner other than pi', () => {
    expect(() => addTodo(home, { projects: ['be'], brief: 'Objective: x', agent: 'codex' }))
      .toThrow(/not supported/);
  });

  it('falls back to the queue defaults when a flag is absent', () => {
    saveTodos(home, {
      version: 1,
      maxParallel: 2,
      defaults: { agent: 'pi', model: 'litellm/default', effort: 'medium' },
      items: [],
    });
    const item = addTodo(home, { projects: ['be'], brief: 'Objective: x' });
    // Nothing is snapshotted; the effective model is resolved when the todo is dispatched.
    expect(item.model).toBeNull();
    expect(item.effort).toBeNull();
    const queue = loadTodos(home);
    expect(resolveRunner(null, item, queue)).toEqual({ agent: 'pi', model: 'litellm/default', effort: 'medium' });
  });

  it('refuses --model, --effort, --review-model and --review-effort on todo add', () => {
    const briefFile = path.join(home, 'brief.md');
    fs.writeFileSync(briefFile, 'Objective: reject ad-hoc model\n');
    const cases: [string, string][] = [
      ['model', 'litellm/x'],
      ['effort', 'high'],
      ['review-model', 'litellm/reviewer'],
      ['review-effort', 'low'],
    ];
    for (const [flag, value] of cases) {
      const parsed = parseArgs(['todo', 'add', '--brief-file', briefFile, '--project', 'be', `--${flag}`, value]);
      expect(() => todoCommand(home, parsed.flags, ['add']), flag).toThrow(/không nhận --/);
      expect(loadTodos(home).items).toHaveLength(0);
    }
  });

  it('reads a queue with legacy item.model and reviewConfig.model, ignores them and warns once', () => {
    fs.mkdirSync(path.dirname(todosPath(home)), { recursive: true });
    fs.writeFileSync(todosPath(home), YAML.stringify({
      version: 1,
      maxParallel: 2,
      defaults: { agent: 'pi', model: 'litellm/default', effort: 'high' },
      items: [{
        id: 1, projects: ['be'], agent: 'pi', model: 'litellm/legacy', effort: 'low', name: 'job-1',
        brief: 'Objective: job 1', after: [], state: 'ready', createdAt: '2026-11-30T00:00:00.000Z',
        worktreePath: null, orcaSessionId: null, operationId: null, branch: null, error: null,
        reviewConfig: { enabled: true, model: 'litellm/legacy-review', effort: 'max' },
      }],
    }));
    const queue = loadTodos(home);
    const item = queue.items[0];
    // The values still load, so an old queue never crashes; they are simply not used any more.
    expect(item.model).toBe('litellm/legacy');
    expect(item.reviewConfig?.model).toBe('litellm/legacy-review');
    expect(resolveRunner(null, item, queue).model).toBe('litellm/default');
    expect(resolveReview(item, queue).model).toBe('litellm/default');
    expect(resolveReview(item, queue).effort).toBe('high');

    const lines: string[] = [];
    warnLegacyModelFields(home, item, (line) => lines.push(line));
    warnLegacyModelFields(home, item, (line) => lines.push(line));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('legacy');
    expect(lines[0]).toContain('reviewConfig.model');

    saveTodos(home, queue);
    expect(loadTodos(home).items[0].model).toBe('litellm/legacy');
    expect(loadTodos(home).items[0].reviewConfig?.model).toBe('litellm/legacy-review');
  });

  it('uses the default notify thread unless the todo names its own', () => {
    saveTodos(home, {
      version: 1,
      maxParallel: 2,
      defaults: { agent: 'pi', model: 'litellm/default', effort: null, notifyThread: 'thread-default' },
      items: [],
    });
    expect(loadTodos(home).defaults?.notifyThread).toBe('thread-default');
    const inherited = addTodo(home, { projects: ['be'], brief: 'Objective: x' });
    expect(inherited.notifyThread).toBe('thread-default');
    const explicit = addTodo(home, { projects: ['be'], brief: 'Objective: y', notifyThread: 'thread-own' });
    expect(explicit.notifyThread).toBe('thread-own');
    expect(() => addTodo(home, { projects: ['be'], brief: 'Objective: z', notifyThread: '  ' }))
      .toThrow(/--notify-thread needs a chat thread id/);
    expect(loadTodos(home).defaults?.notifyThread).toBe('thread-default');
  });

  it('round-trips defaults and extra worktrees through todos.yaml', () => {
    saveTodos(home, {
      version: 1,
      maxParallel: 2,
      defaults: { agent: 'pi', model: 'litellm/m', effort: 'high' },
      items: [baseItem(1, { worktrees: ['/tmp/extra'] })],
    });
    const queue = loadTodos(home);
    expect(queue.defaults).toEqual({ agent: 'pi', model: 'litellm/m', effort: 'high' });
    expect(queue.items[0].worktrees).toEqual(['/tmp/extra']);
  });

  it('defaults a queue written before defaults existed', () => {
    fs.mkdirSync(path.dirname(todosPath(home)), { recursive: true });
    fs.writeFileSync(todosPath(home), YAML.stringify({ version: 1, maxParallel: 2, items: [] }));
    expect(loadTodos(home).defaults).toEqual({ agent: 'pi', model: null, effort: null });
    expect(loadTodos(home).items).toEqual([]);
  });

  it('rejects an unsupported runner in todos.yaml defaults', () => {
    fs.mkdirSync(path.dirname(todosPath(home)), { recursive: true });
    fs.writeFileSync(todosPath(home), YAML.stringify({
      version: 1, maxParallel: 2, defaults: { agent: 'codex' }, items: [],
    }));
    expect(() => loadTodos(home)).toThrow(/not supported/);
  });

  it('updates settings without dropping items', () => {
    seed([baseItem(1)]);
    const queue = updateQueueSettings(home, { maxParallel: 4, defaults: { model: 'litellm/m' } });
    expect(queue.maxParallel).toBe(4);
    expect(queue.items).toHaveLength(1);
    const reloaded = loadTodos(home);
    expect(reloaded.maxParallel).toBe(4);
    expect(reloaded.defaults?.model).toBe('litellm/m');
    expect(reloaded.defaults?.agent).toBe('pi');
    expect(() => updateQueueSettings(home, { maxParallel: 0 })).toThrow(/positive integer/);
  });

  it('numbers ids monotonically', () => {
    addTodo(home, { projects: ['be'], brief: 'Objective: one' });
    const second = addTodo(home, { projects: ['be'], brief: 'Objective: two' });
    expect(second.id).toBe(2);
  });

  it('CLI todo add inherits queue defaults when --model and --effort are omitted', () => {
    updateQueueSettings(home, { defaults: { model: 'litellm/default-cli', effort: 'high' } });
    const briefFile = path.join(home, 'brief.md');
    fs.writeFileSync(briefFile, 'Objective: test cli inheritance\n');
    todoCommand(home, { 'brief-file': briefFile, project: 'be' }, ['add']);
    const queue = loadTodos(home);
    const item = queue.items[0];
    expect(item.model).toBeNull();
    expect(item.effort).toBeNull();
    expect(resolveRunner(null, item, queue)).toMatchObject({ model: 'litellm/default-cli', effort: 'high' });
  });
});

describe('defaultName', () => {
  it('takes the slug from the heading when the brief opens with a bare URL', () => {
    const brief = 'https://vtxsolution.atlassian.net/browse/CB-46\n\n# Fix todo slug (IK-22)\n\nBody text.\n';
    expect(defaultName(brief, 7)).toBe('fix-todo-slug-ik-22');
  });

  it('takes the slug from the heading when the brief opens with a markdown link', () => {
    const brief = '[CB-46](https://vtxsolution.atlassian.net/browse/CB-46)\n\n## Derive slug from heading\n';
    expect(defaultName(brief, 7)).toBe('derive-slug-from-heading');
  });

  it('keeps the objective line first even when a heading exists', () => {
    const brief = '# Some heading\n\nObjective: Keep objective priority\n';
    expect(defaultName(brief, 7)).toBe('keep-objective-priority');
    expect(defaultName('Objective: Thêm hàng đợi todo per-máy\n', 7)).toBe('them-hang-doi-todo-per-may');
  });

  it('falls back to todo-<id> when every line is junk or the brief is empty', () => {
    const junk = [
      'https://vtxsolution.atlassian.net/browse/CB-46',
      '[CB-46](https://vtxsolution.atlassian.net/browse/CB-46)',
      '![screenshot](https://example.test/shot.png)',
      'Jira: https://vtxsolution.atlassian.net/browse/CB-46',
      '- https://vtxsolution.atlassian.net/browse/CB-46',
    ].join('\n');
    expect(defaultName(junk, 9)).toBe('todo-9');
    expect(defaultName('', 9)).toBe('todo-9');
  });

  it('strips heading decoration such as a leading skill name or a trailing colon', () => {
    expect(defaultName('# /ak-cook — Fix todo slug\n', 7)).toBe('fix-todo-slug');
    expect(defaultName('### Fix todo slug:\n', 7)).toBe('fix-todo-slug');
  });

  it('uses the first non-junk line when the brief has no heading', () => {
    const brief = 'https://vtxsolution.atlassian.net/browse/CB-46\n\nFix the slug from the body\n';
    expect(defaultName(brief, 7)).toBe('fix-the-slug-from-the-body');
  });

  it('lets an explicit --name win over the heuristic', () => {
    const item = addTodo(home, {
      projects: ['be'],
      brief: 'https://vtxsolution.atlassian.net/browse/CB-46\n\n# Fix todo slug (IK-22)\n',
      name: 'custom',
    });
    expect(item.name).toBe('custom');
  });

  it('CLI todo add names a URL-first brief from its heading', () => {
    const briefFile = path.join(home, 'brief.md');
    fs.writeFileSync(briefFile, 'https://vtxsolution.atlassian.net/browse/CB-46\n\n# Fix todo slug (IK-22)\n');
    todoCommand(home, { 'brief-file': briefFile, project: 'be' }, ['add']);
    const item = loadTodos(home).items[0];
    expect(item.name).toBe('fix-todo-slug-ik-22');
    expect(item.name).not.toContain('https');
  });
});

describe('state changes', () => {
  it('approve refuses a todo that is not done, then unlocks its dependent', () => {
    seed([baseItem(1), baseItem(2, { after: [1] })]);
    expect(() => approveTodo(home, 1)).toThrow(/only a done todo/);
    const queue = loadTodos(home);
    queue.items[0].state = 'done';
    saveTodos(home, queue);
    const result = approveTodo(home, 1);
    expect(result.item.state).toBe('approved');
    expect(result.unlocked.map((i) => i.id)).toEqual([2]);
    expect(stateOf(2)).toBe('ready');
  });

  it('cancel refuses a running todo and accepts a done one', () => {
    seed([baseItem(1, { state: 'running', worktreePath: worktreeFor('a') }), baseItem(2, { state: 'done' })]);
    expect(() => cancelTodo(home, 1)).toThrow(/running/);
    expect(cancelTodo(home, 2).state).toBe('cancelled');
  });

  it('retry only accepts failed, clears the old worktree, and unblock only accepts blocked', () => {
    seed([
      baseItem(1, { state: 'failed', error: 'boom', worktreePath: '/w/old', branch: 'old', operationId: 'op' }),
      baseItem(2, { state: 'blocked', error: 'dep' }),
    ]);
    const retried = retryTodo(home, 1);
    expect(retried.state).toBe('ready');
    expect(retried.worktreePath).toBeNull();
    expect(retried.branch).toBeNull();
    expect(retried.operationId).toBeNull();
    expect(() => retryTodo(home, 2)).toThrow(/only a failed todo/);
    expect(unblockTodo(home, 2).state).toBe('ready');
  });

  it('retry gives a gave-up report a fresh notify budget', () => {
    seed([baseItem(1, {
      state: 'failed', error: 'boom', notifyThread: 'thread-1',
      notifyError: 'send_id must be 16-80 letters, digits, - or _',
      notifyAttempts: 3,
      notifyGaveUp: '2026-12-04T00:59:00.000Z',
    })]);
    expect(pendingNotifications(loadTodos(home))).toEqual([]);
    const retried = retryTodo(home, 1);
    expect(retried.notifyGaveUp).toBeUndefined();
    expect(retried.notifyAttempts).toBeUndefined();
    expect(retried.notifyError).toBeUndefined();
    // The next ending is reportable again.
    const queue = loadTodos(home);
    queue.items[0].state = 'done';
    saveTodos(home, queue);
    expect(pendingNotifications(loadTodos(home)).map((e) => e.key)).toEqual(['done#0']);
  });
});

describe('close a finished todo', () => {
  const wt = (name: string): string => path.join(home, 'wt', name);
  const CLEAN = JSON.stringify({ ok: true, result: { branchDeleted: true, branchDeleteOutcome: 'deleted' } });

  /** A stand-in for `orca worktree rm`: records argv, and can refuse one path. */
  function fakeRemove(calls: string[][], refuse: (worktreePath: string) => string | null = () => null): OrcaRun {
    return (_cmd, args) => {
      calls.push(args);
      if (args[0] !== 'worktree' || args[1] !== 'rm') throw new Error(`unexpected Orca call: ${args.join(' ')}`);
      const worktreePath = String(args[args.indexOf('--worktree') + 1]).replace(/^path:/, '');
      const refusal = refuse(worktreePath);
      if (refusal) throw Object.assign(new Error(refusal), { stdout: '' });
      return CLEAN;
    };
  }

  it('removes every worktree, approves a done todo and unlocks its dependants', () => {
    seed([
      baseItem(1, { state: 'done', worktreePath: wt('a'), branch: 'feat/a' }),
      baseItem(2, { after: [1] }),
    ]);
    const calls: string[][] = [];
    const result = closeTodo(home, 1, { run: fakeRemove(calls) });
    expect(calls).toEqual([
      ['worktree', 'rm', '--worktree', `path:${wt('a')}`, '--delete-branch', '--json'],
    ]);
    expect(result.removed).toEqual([wt('a')]);
    expect(result.failed).toEqual([]);
    expect(result.item.state).toBe('approved');
    expect(result.item.worktreePath).toBeNull();
    expect(result.item.worktrees).toEqual([]);
    expect(result.item.closedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(result.item.closed).toEqual([{ path: wt('a'), branchDeleteOutcome: 'deleted' }]);
    expect(result.unlocked.map((i) => i.id)).toEqual([2]);
    const saved = loadTodos(home).items[0];
    expect(saved.state).toBe('approved');
    expect(saved.worktreePath).toBeNull();
    expect(saved.closedAt).toBe(result.item.closedAt);
  });

  it('keeps the branch with keepBranch and passes force only when asked', () => {
    seed([
      baseItem(1, { state: 'approved', worktreePath: wt('a') }),
      baseItem(2, { state: 'approved', worktreePath: wt('b') }),
    ]);
    const calls: string[][] = [];
    closeTodo(home, 1, { run: fakeRemove(calls), keepBranch: true });
    expect(calls[0]).toEqual(['worktree', 'rm', '--worktree', `path:${wt('a')}`, '--json']);
    closeTodo(home, 2, { run: fakeRemove(calls), force: true });
    expect(calls[1]).toContain('--force');
    expect(calls[1]).toContain('--delete-branch');
  });

  it('keeps only the worktree Orca refused, and a second close retries just that path', () => {
    seed([baseItem(1, { state: 'done', worktreePath: wt('main'), worktrees: [wt('extra')] })]);
    const calls: string[][] = [];
    const dirty = fakeRemove(calls, (p) => (p === wt('extra') ? 'Worktree has uncommitted or untracked changes.' : null));
    const result = closeTodo(home, 1, { run: dirty });
    expect(result.removed).toEqual([wt('main')]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]).toMatchObject({ path: wt('extra'), uncommitted: true });
    expect(result.failed[0]?.error).toMatch(/uncommitted/);
    // Not closed yet: the state and closedAt only change once every worktree is gone.
    expect(result.item.state).toBe('done');
    expect(result.item.worktreePath).toBeNull();
    expect(result.item.worktrees).toEqual([wt('extra')]);
    expect(result.item.closedAt).toBeUndefined();
    expect(result.item.error).toMatch(/1\/2 worktree/);
    expect(loadTodos(home).items[0].worktrees).toEqual([wt('extra')]);

    const retry: string[][] = [];
    const second = closeTodo(home, 1, { run: fakeRemove(retry), force: true });
    expect(retry.map((args) => args[args.indexOf('--worktree') + 1])).toEqual([`path:${wt('extra')}`]);
    expect(second.item.state).toBe('approved');
    expect(second.item.error).toBeNull();
    expect(second.item.worktrees).toEqual([]);
    expect(second.item.closedAt).toBeTruthy();
    // Both verdicts survive, so `show` still explains the first pass.
    expect(second.item.closed?.map((entry) => entry.path).sort()).toEqual([wt('extra'), wt('main')].sort());
  });

  it('refuses a todo whose work is not settled', () => {
    seed([
      baseItem(1, { state: 'running', worktreePath: wt('a') }),
      baseItem(2, { state: 'ready' }),
      baseItem(3, { state: 'dispatching', worktreePath: wt('c') }),
    ]);
    for (const id of [1, 2, 3]) {
      expect(() => closeTodo(home, id, { run: fakeRemove([]) })).toThrow(/only a finished todo/);
    }
    expect(loadTodos(home).items.map((i) => i.worktreePath)).toEqual([wt('a'), null, wt('c')]);
  });

  it('prints the plan and saves nothing on a dry run', () => {
    seed([baseItem(1, { state: 'done', worktreePath: wt('a'), worktrees: [wt('b')] })]);
    const before = fs.readFileSync(todosPath(home), 'utf-8');
    const calls: string[][] = [];
    const result = closeTodo(home, 1, { run: fakeRemove(calls), dryRun: true });
    expect(calls).toEqual([]);
    expect(result.dryRun).toBe(true);
    expect(result.commands).toEqual([
      ['worktree', 'rm', '--worktree', `path:${wt('a')}`, '--delete-branch', '--json'],
      ['worktree', 'rm', '--worktree', `path:${wt('b')}`, '--delete-branch', '--json'],
    ]);
    expect(fs.readFileSync(todosPath(home), 'utf-8')).toBe(before);
    expect(loadTodos(home).items[0].state).toBe('done');
  });

  it('reads a reworded dirty refusal as local work', () => {
    expect(isDirtyWorktreeRefusal('fatal: cannot remove: untracked files present')).toBe(true);
    expect(isDirtyWorktreeRefusal('Worktree has uncommitted changes.')).toBe(true);
    expect(isDirtyWorktreeRefusal('worktrees containing submodules cannot be moved or removed')).toBe(true);
    expect(isDirtyWorktreeRefusal('worktree not found')).toBe(false);
  });

  it('keeps the first closedAt when an already clean todo is closed again', () => {
    seed([baseItem(1, { state: 'approved', worktreePath: wt('a') })]);
    const first = closeTodo(home, 1, { run: fakeRemove([]) });
    expect(first.item.closedAt).toBeTruthy();
    const second = closeTodo(home, 1, { run: fakeRemove([]) });
    expect(second.removed).toEqual([]);
    expect(second.item.state).toBe('approved');
    expect(second.item.closedAt).toBe(first.item.closedAt);
  });

  it('loads an old queue that has neither closedAt nor closed', () => {
    fs.mkdirSync(path.dirname(todosPath(home)), { recursive: true });
    fs.writeFileSync(todosPath(home), YAML.stringify({
      version: 1,
      maxParallel: 2,
      items: [{
        id: 1, projects: ['be'], agent: 'pi', name: 'old', brief: 'Objective: old', after: [],
        state: 'approved', createdAt: '2026-11-01T00:00:00.000Z',
      }],
    }));
    const item = loadTodos(home).items[0];
    expect(item.state).toBe('approved');
    expect(item.closedAt).toBeUndefined();
    expect(item.closed).toBeUndefined();
  });

  it('reads Orca branch verdicts and a dirty refusal from the JSON reply', () => {
    expect(parseWorktreeRemoval(CLEAN).branchDeleteOutcome).toBe('deleted');
    expect(parseWorktreeRemoval(JSON.stringify({ ok: true, result: { branchDeleteOutcome: 'preserved' } })).branchDeleteOutcome)
      .toBe('preserved');
    expect(parseWorktreeRemoval(JSON.stringify({ ok: true, result: {} })).branchDeleteOutcome).toBeNull();
    // An older host prints no JSON at all; finishing without one is still a successful removal.
    expect(parseWorktreeRemoval('').ok).toBe(true);
    const dirty = parseWorktreeRemoval(JSON.stringify({
      ok: false,
      error: { code: 'runtime_error', message: 'Worktree has uncommitted or untracked changes.' },
    }));
    expect(dirty).toMatchObject({ ok: false, uncommitted: true });
    const other = parseWorktreeRemoval(JSON.stringify({ ok: false, error: { code: 'worktree_not_found', message: 'no such worktree' } }));
    expect(other).toMatchObject({ ok: false, uncommitted: false });
    // A thrown command keeps only the reason, never the `Command failed: …` line execFileSync adds.
    const thrown = Object.assign(
      new Error('Command failed: fake-orca worktree rm\nWorktree has uncommitted or untracked changes.'),
      { stderr: 'Worktree has uncommitted or untracked changes.\n' },
    );
    expect(removeWorktree('fake-orca', () => { throw thrown; }, wt('x'))).toEqual({
      ok: false,
      branchDeleteOutcome: null,
      uncommitted: true,
      error: 'Worktree has uncommitted or untracked changes.',
    });
  });

  it('the CLI close --dry-run prints the plan; a settled-state refusal throws', () => {
    seed([baseItem(1, { state: 'done', worktreePath: wt('a') }), baseItem(2, { state: 'running', worktreePath: wt('b') })]);
    const logs: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line: unknown) => { logs.push(String(line)); });
    try {
      todoCommand(home, { 'dry-run': true }, ['close', '1']);
      expect(() => todoCommand(home, {}, ['close', '2'])).toThrow(/only a finished todo/);
    } finally {
      log.mockRestore();
    }
    expect(logs.join('\n')).toContain('dry run');
    expect(logs.join('\n')).toContain(`path:${wt('a')}`);
    expect(loadTodos(home).items[0].state).toBe('done');
  });

  it('the CLI close exits non-zero when one worktree cannot be removed', () => {
    seed([baseItem(1, { state: 'done', worktreePath: wt('main'), worktrees: [wt('extra')] })]);
    // A fake Orca binary at the process boundary, so the CLI's own runner is what runs.
    const script = path.join(home, 'fake-orca');
    fs.writeFileSync(script, [
      '#!/usr/bin/env node',
      'const args = process.argv.slice(2);',
      'const target = String(args[args.indexOf("--worktree") + 1]).replace(/^path:/, "");',
      'if (target.includes("extra")) {',
      '  process.stderr.write("Worktree has uncommitted or untracked changes.\\n");',
      '  process.exit(1);',
      '}',
      `process.stdout.write(${JSON.stringify(CLEAN)});`,
    ].join('\n'));
    fs.chmodSync(script, 0o755);
    process.env.ORCA_CLI_COMMAND = script;
    const logs: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line: unknown) => { logs.push(String(line)); });
    try {
      todoCommand(home, {}, ['close', '1']);
    } finally {
      log.mockRestore();
    }
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
    expect(logs.join('\n')).toMatch(/LỖI/);
    expect(logs.join('\n')).toMatch(/--force/);
    expect(logs.join('\n')).not.toContain('Command failed:');
    expect(loadTodos(home).items[0].worktrees).toEqual([wt('extra')]);
  });
});

describe('run: slots and FIFO', () => {
  it('counts a working and a blocked agent as busy and dispatches nothing at the limit', () => {
    const orca = fakeOrca({
      agents: [
        { worktreeId: `repo-be::${worktreeFor('run-1')}`, state: 'working' },
        { worktreeId: `repo-be::${worktreeFor('run-2')}`, state: 'blocked' },
      ],
    });
    // blocked means a person is needed, so it still holds its slot.
    const report = run([
      baseItem(1, { state: 'running', worktreePath: worktreeFor('run-1') }),
      baseItem(2, { state: 'running', worktreePath: worktreeFor('run-2') }),
      baseItem(3),
    ], orca, 2);
    expect(report.active).toBe(2);
    expect(report.dispatched).toEqual([]);
    expect(orca.creates()).toHaveLength(0);
    expect(stateOf(3)).toBe('ready');
  });

  it('frees the slot of a done agent and dispatches the next item', () => {
    const orca = fakeOrca({
      agents: [
        { worktreeId: `repo-be::${worktreeFor('run-1')}`, state: 'done' },
        { worktreeId: `repo-be::${worktreeFor('run-2')}`, state: 'working' },
      ],
    });
    const report = run([
      baseItem(1, { state: 'running', worktreePath: worktreeFor('run-1') }),
      baseItem(2, { state: 'running', worktreePath: worktreeFor('run-2') }),
      baseItem(3),
    ], orca, 2);
    expect(report.completed).toEqual([1]);
    expect(report.dispatched).toEqual([3]);
    expect(stateOf(1)).toBe('done');
    expect(stateOf(3)).toBe('running');
  });

  it('dispatches in id order up to maxParallel', () => {
    const orca = fakeOrca();
    const report = run([baseItem(1), baseItem(2), baseItem(3)], orca, 2);
    expect(report.dispatched).toEqual([1, 2]);
    expect(orca.creates().map(created)).toEqual(['job-1', 'job-2']);
    expect(stateOf(3)).toBe('ready');
  });

  it('dispatches one item when maxParallel is 1', () => {
    const orca = fakeOrca();
    const report = run([baseItem(1), baseItem(2)], orca, 1);
    expect(report.dispatched).toEqual([1]);
    expect(orca.creates()).toHaveLength(1);
  });

  it('records the launched worktree, branch, session and operation id', () => {
    const orca = fakeOrca();
    run([baseItem(1)], orca, 1);
    const item = loadTodos(home).items[0];
    expect(item.state).toBe('running');
    expect(item.worktreePath).toBe(worktreeFor('job-1'));
    expect(item.branch).toBe('job-1');
    expect(item.operationId).toBe('op-job-1');
  });

  it('marks a running todo done when its agent is gone', () => {
    const orca = fakeOrca({ agents: [] });
    const report = run([baseItem(1, { state: 'running', worktreePath: worktreeFor('vanished') })], orca, 2);
    expect(report.completed).toEqual([1]);
    expect(stateOf(1)).toBe('done');
  });

  it('fails an interrupted dispatch that has no worktree and keeps the queue moving', () => {
    const orca = fakeOrca();
    const report = run([baseItem(1, { state: 'dispatching' }), baseItem(2)], orca, 2);
    expect(report.interrupted).toEqual([1]);
    expect(stateOf(1)).toBe('failed');
    expect(report.dispatched).toEqual([2]);
  });
});

describe('run: dependencies', () => {
  it('skips a waiting item in the FIFO scan and dispatches the eligible one behind it', () => {
    const orca = fakeOrca();
    // #1 waits for #2, which is approved later; #2 itself has no dependency.
    const report = run([baseItem(1, { after: [2] }), baseItem(2)], orca, 2);
    expect(report.dispatched).toEqual([2]);
    expect(stateOf(1)).toBe('ready');
    expect(orca.creates().map(created)).toEqual(['job-2']);
  });

  it('blocks dependents of failed and cancelled todos', () => {
    const orca = fakeOrca();
    const report = run([
      baseItem(1, { state: 'failed', error: 'boom' }),
      baseItem(2, { after: [1] }),
      baseItem(3, { state: 'cancelled' }),
      baseItem(4, { after: [3] }),
    ], orca, 2);
    expect(report.blocked).toEqual([2, 4]);
    expect(stateOf(2)).toBe('blocked');
    expect(loadTodos(home).items[1].error).toContain('#1');
    expect(stateOf(4)).toBe('blocked');
    expect(orca.calls.some((c) => c[0] === 'worktree')).toBe(false);
  });

  it('dispatches a dependent once its todo is approved and unblocked', () => {
    const orca = fakeOrca();
    seed([baseItem(1, { state: 'done' }), baseItem(2, { after: [1] })], 2);
    approveTodo(home, 1);
    const report = runQueue(home, { run: orca.run, cmd: 'orca-ide', log: (line) => logs.push(line) });
    expect(report.dispatched).toEqual([2]);
  });
});

describe('run: failures', () => {
  it('fails one todo with the verbatim error and still dispatches the next one', () => {
    const orca = fakeOrca({
      failCreate: (args) => (created(args) === 'job-1' ? 'repo has no default branch' : null),
    });
    const report = run([baseItem(1), baseItem(2)], orca, 2);
    expect(report.dispatched).toEqual([2]);
    const failed = loadTodos(home).items[0];
    expect(failed.state).toBe('failed');
    expect(failed.error).toBe('repo has no default branch');
    expect(logs.join('\n')).toContain('todo #1: repo has no default branch');
  });

  it('replays a lost launch reply once with --retry-launch instead of a fresh launch', () => {
    let attempt = 0;
    const calls: string[][] = [];
    const orca: FakeOrca = {
      calls,
      creates: () => calls.filter((c) => c[0] === 'worktree' && c[1] === 'create'),
      run: (_cmd, args) => {
        calls.push(args);
        if (args[0] === 'repo') return JSON.stringify({ ok: true, result: { repos: [{ id: 'repo-be', path: repoDir }] } });
        if (args[0] === 'agent') return JSON.stringify({ ok: true, result: { agents: [] } });
        attempt++;
        if (attempt === 1) {
          throw new Error('Orca could not confirm the launch outcome. Re-issue with --retry-launch 1699999999999-abcdef0123456789abcdef0123456789.');
        }
        const worktreePath = worktreeFor('job-1');
        return JSON.stringify({
          ok: true,
          result: {
            worktree: { id: `repo-be::${worktreePath}`, path: worktreePath },
            launch: { prompt: { outcome: 'journaled' }, outcome: { kind: 'structured', sessionId: 'sess-1' } },
          },
        });
      },
    };
    const report = run([baseItem(1)], orca, 1);
    expect(report.dispatched).toEqual([1]);
    expect(orca.creates()[1]).toContain('--retry-launch');
    expect(orca.creates()[1]).toContain('1699999999999-abcdef0123456789abcdef0123456789');
    const item = loadTodos(home).items[0];
    expect(item.state).toBe('running');
    expect(item.orcaSessionId).toBe('sess-1');
  });

  it('fails when the worktree exists but the brief was not delivered', () => {
    const orca: FakeOrca = {
      calls: [],
      creates: () => [],
      run: (_cmd, args) => {
        if (args[0] === 'repo') return JSON.stringify({ ok: true, result: { repos: [{ id: 'repo-be', path: repoDir }] } });
        if (args[0] === 'agent') return JSON.stringify({ ok: true, result: { agents: [] } });
        const worktreePath = worktreeFor('job-1');
        return JSON.stringify({
          ok: true,
          result: {
            worktree: { id: `repo-be::${worktreePath}`, path: worktreePath },
            launch: { prompt: { outcome: 'unconfirmed' }, receipt: { detail: 'terminal did not accept input' } },
          },
        });
      },
    };
    run([baseItem(1)], orca, 1);
    const item = loadTodos(home).items[0];
    expect(item.state).toBe('failed');
    expect(item.error).toContain('unconfirmed');
    expect(item.worktreePath).toBe(worktreeFor('job-1'));
  });
});

describe('dispatchNow', () => {
  // R13c: --now reorders the queue, it does not raise the ceiling. The owner keeps the ceiling
  // at maxParallel so going over it stays a deliberate edit, not a flag.
  it('respects maxParallel and leaves the item ready', () => {
    const orca = fakeOrca({
      agents: [{ worktreeId: `repo-be::${worktreeFor('run-1')}`, state: 'working' }],
    });
    seed([baseItem(1, { state: 'running', worktreePath: worktreeFor('run-1') }), baseItem(2)], 1);
    expect(() => dispatchNow(home, 2, { run: orca.run, cmd: 'orca-ide' })).toThrow(/maxParallel/);
    expect(orca.creates()).toHaveLength(0);
    expect(stateOf(2)).toBe('ready');
  });

  it('dispatches ahead of the queue when a slot is free', () => {
    const orca = fakeOrca();
    seed([baseItem(1), baseItem(2)], 1);
    const item = dispatchNow(home, 2, { run: orca.run, cmd: 'orca-ide' });
    expect(item.state).toBe('running');
    expect(orca.creates()).toHaveLength(1);
    expect(stateOf(1)).toBe('ready');
  });

  it('refuses to jump an unapproved dependency', () => {
    const orca = fakeOrca();
    seed([baseItem(1, { state: 'done' }), baseItem(2, { after: [1] })], 2);
    expect(() => dispatchNow(home, 2, { run: orca.run, cmd: 'orca-ide' })).toThrow(/waits for #1 to be approved/);
    expect(orca.creates()).toHaveLength(0);
    expect(stateOf(2)).toBe('ready');
  });

  it('refuses to spawn in runQueue or dispatchNow when no model is configured', () => {
    const orca = fakeOrca();
    seed([baseItem(1)], 2, { agent: 'pi', model: null, effort: null });
    const report = runQueue(home, { run: orca.run, cmd: 'orca-ide', log: (line) => logs.push(line) });
    expect(report.dispatched).toEqual([]);
    expect(orca.calls).toHaveLength(0);
    expect(stateOf(1)).toBe('failed');
    expect(loadTodos(home).items[0].error).toContain(MISSING_MODEL_ERROR);
    expect(loadTodos(home).items[0].error).toContain('dự án "be"');
    expect(loadTodos(home).items[0].error).toContain('runner.model');

    addTodo(home, { projects: ['be'], brief: 'Objective: second' });
    expect(() => dispatchNow(home, 2, { run: orca.run, cmd: 'orca-ide' })).toThrow(/Chưa cấu hình model/);
    expect(orca.calls).toHaveLength(0);
    expect(stateOf(2)).toBe('failed');
  });

  it('dispatches with queue defaults.model when item.model is null and passes --model to Orca', () => {
    const orca = fakeOrca();
    seed([baseItem(1, { model: null, effort: null })], 2, { agent: 'pi', model: 'litellm/from-settings', effort: 'high' });
    const report = runQueue(home, { run: orca.run, cmd: 'orca-ide' });
    expect(report.dispatched).toEqual([1]);
    const args = orca.creates()[0];
    expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2)).toEqual(['--model', 'litellm/from-settings']);
    expect(args.slice(args.indexOf('--effort'), args.indexOf('--effort') + 2)).toEqual(['--effort', 'high']);
    expect(loadTodos(home).items[0].model).toBe('litellm/from-settings');
  });

  it('dispatches a retried todo after configuring defaults.model', () => {
    const orca = fakeOrca();
    seed([baseItem(1)], 2, { agent: 'pi', model: null, effort: null });
    runQueue(home, { run: orca.run, cmd: 'orca-ide' });
    expect(stateOf(1)).toBe('failed');
    updateQueueSettings(home, { defaults: { model: 'litellm/recovered' } });
    retryTodo(home, 1);
    const report = runQueue(home, { run: orca.run, cmd: 'orca-ide' });
    expect(report.dispatched).toEqual([1]);
    expect(loadTodos(home).items[0].model).toBe('litellm/recovered');
  });
});


describe('wait', () => {
  function clock() {
    let t = 0;
    const sleeps: number[] = [];
    return {
      now: () => t,
      sleep: async (ms: number) => { sleeps.push(ms); t += ms; },
      sleeps,
    };
  }

  it('syncs a running todo with Orca until its agent is done, without dispatching', async () => {
    const agents: AgentRow[] = [{ worktreeId: `repo-be::${worktreeFor('job-1')}`, state: 'working' }];
    const orca = fakeOrca({ agents });
    seed([baseItem(1, { state: 'running', worktreePath: worktreeFor('job-1') }), baseItem(2)]);
    const c = clock();
    const changes: string[] = [];
    const result = await waitForTodos(home, [1], {
      run: orca.run, cmd: 'orca-ide', now: c.now, intervalMs: 5_000,
      sleep: async (ms) => { await c.sleep(ms); agents[0].state = 'done'; },
      onChange: (item, prev) => changes.push(`${prev ?? '-'}>${item.state}`),
    });
    expect(result.outcome).toBe('done');
    expect(changes).toEqual(['->running', 'running>done']);
    expect(c.sleeps).toEqual([5_000]);
    expect(stateOf(1)).toBe('done');
    expect(stateOf(2)).toBe('ready');
    expect(orca.creates()).toHaveLength(0);
  });

  it('needs every id done or approved, and stops at the first failed one', async () => {
    const orca = fakeOrca();
    seed([baseItem(1, { state: 'approved' }), baseItem(2, { state: 'done' })]);
    expect((await waitForTodos(home, [1, 2, 2], { run: orca.run, cmd: 'orca-ide' })).outcome).toBe('done');

    seed([baseItem(1, { state: 'failed', error: 'boom' }), baseItem(2, { state: 'running', worktreePath: worktreeFor('x') })]);
    const agents: AgentRow[] = [{ worktreeId: `repo-be::${worktreeFor('x')}`, state: 'working' }];
    const failed = await waitForTodos(home, [1, 2], { run: fakeOrca({ agents }).run, cmd: 'orca-ide' });
    expect(failed.outcome).toBe('failed');
    expect(failed.items.map((i) => i.state)).toEqual(['failed', 'running']);
  });

  it('reports a dependent of a failed todo as failed, since it is blocked', async () => {
    const orca = fakeOrca();
    seed([baseItem(1, { state: 'failed' }), baseItem(2, { after: [1] })]);
    const result = await waitForTodos(home, [2], { run: orca.run, cmd: 'orca-ide' });
    expect(result.outcome).toBe('failed');
    expect(result.items[0].state).toBe('blocked');
  });

  it('times out on a todo that nobody dispatches, sleeping no longer than the deadline', async () => {
    const orca = fakeOrca();
    seed([baseItem(1)]);
    const c = clock();
    const result = await waitForTodos(home, [1], {
      run: orca.run, cmd: 'orca-ide', now: c.now, sleep: c.sleep, timeoutMs: 12_000, intervalMs: 5_000,
    });
    expect(result.outcome).toBe('timeout');
    expect(c.sleeps).toEqual([5_000, 5_000, 2_000]);
    expect(orca.creates()).toHaveLength(0);
    expect(stateOf(1)).toBe('ready');
  });

  it('keeps waiting while a request is still queued for a slot', async () => {
    const orca = fakeOrca();
    seed([baseItem(1, {
      state: 'done',
      worktreePath: worktreeFor('job-1'),
      pendingSend: { at: '2026-12-05T09:30:00.000Z', text: 'sửa validate', via: 'launch', reason: '1/1 slot đang chạy' },
    })]);
    const c = clock();
    const queued = await waitForTodos(home, [1], {
      run: orca.run, cmd: 'orca-ide', now: c.now, sleep: c.sleep, timeoutMs: 12_000, intervalMs: 5_000,
    });
    // The text has not reached a worker yet, so the work is not done however idle the todo looks.
    expect(queued.outcome).toBe('timeout');

    const queue = loadTodos(home);
    queue.items[0].pendingSend = undefined;
    saveTodos(home, queue);
    expect((await waitForTodos(home, [1], { run: orca.run, cmd: 'orca-ide' })).outcome).toBe('done');
  });

  it('keeps waiting through an Orca error and while another command holds the lock', async () => {
    seed([baseItem(1, { state: 'running', worktreePath: worktreeFor('job-1') })]);
    let calls = 0;
    const flaky: OrcaRun = (_cmd, _args) => {
      calls++;
      if (calls === 1) throw new Error('orca is down');
      return JSON.stringify({ ok: true, result: { agents: [] } });
    };
    const c = clock();
    const result = await waitForTodos(home, [1], {
      run: flaky, cmd: 'orca-ide', now: c.now, sleep: c.sleep, intervalMs: 1_000, log: (l) => logs.push(l),
    });
    expect(result.outcome).toBe('done');
    expect(logs.join('\n')).toMatch(/could not sync with Orca: .*orca is down/);

    seed([baseItem(1, { state: 'done' })]);
    const release = acquireLock(home);
    try {
      expect(reconcileQueue(home, { run: flaky, cmd: 'orca-ide' })).toBeNull();
      expect((await waitForTodos(home, [1], { run: flaky, cmd: 'orca-ide' })).outcome).toBe('done');
    } finally {
      release();
    }
  });

  it('rejects an unknown id', async () => {
    seed([baseItem(1)]);
    await expect(waitForTodos(home, [9], { run: fakeOrca().run, cmd: 'orca-ide' })).rejects.toThrow(/#9/);
  });

  it('intec todo wait --json prints one document and sets the exit code', async () => {
    seed([baseItem(1, { state: 'done', worktreePath: '/w/1', branch: 'b1' }), baseItem(2, { state: 'cancelled' })]);
    const out: string[] = [];
    const original = console.log;
    console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
    try {
      await todoCommand(home, { json: true }, ['wait', '1']);
      expect(process.exitCode).toBe(0);
      expect(JSON.parse(out.join('\n'))).toEqual({
        outcome: 'done',
        items: [{
          id: 1, name: 'job-1', state: 'done', error: null, worktreePath: '/w/1', branch: 'b1', needsInput: false, question: null,
        }],
      });
      out.length = 0;
      await todoCommand(home, {}, ['wait', '1,2']);
      expect(process.exitCode).toBe(2);
      expect(out.at(-1)).toBe('ended without success: #2 cancelled');
      await expect(async () => todoCommand(home, {}, ['wait'])).rejects.toThrow(/usage: intec todo wait/);
      await expect(async () => todoCommand(home, { timeout: 'soon' }, ['wait', '1'])).rejects.toThrow(/--timeout expects seconds/);
    } finally {
      console.log = original;
      process.exitCode = 0;
    }
  });
});

describe('agents waiting for a person', () => {
  const wt = () => worktreeFor('job-1');
  const running = (overrides: Partial<TodoItem> = {}) => baseItem(1, { state: 'running', worktreePath: wt(), ...overrides });

  function orcaWith(agents: AgentRow[], terminals: unknown[] = [], sends: string[][] = []): OrcaRun {
    return (_cmd, args) => {
      if (args[0] === 'agent' && args[1] === 'list') return JSON.stringify({ ok: true, result: { agents } });
      if (args[0] === 'terminal' && args[1] === 'list') return JSON.stringify({ ok: true, result: { terminals } });
      if (args[0] === 'terminal' && args[1] === 'send') {
        sends.push(args);
        return JSON.stringify({ ok: true, result: {} });
      }
      throw new Error(`unexpected Orca call: ${args.join(' ')}`);
    };
  }

  it('flags a blocked or waiting agent with its last message, and clears the flag when it works again', () => {
    for (const state of ['blocked', 'waiting']) {
      seed([running()]);
      const agents: AgentRow[] = [{ worktreeId: `repo-be::${wt()}`, state, lastAssistantMessage: 'Dùng Postgres hay SQLite?' }];
      const items = todosNeedingInput(home, { run: orcaWith(agents), cmd: 'orca-ide' });
      expect(items.map((i) => [i.id, i.question])).toEqual([[1, 'Dùng Postgres hay SQLite?']]);
      expect(fs.readFileSync(todosPath(home), 'utf-8')).toContain('needsInput: true');

      agents[0].state = 'working';
      expect(todosNeedingInput(home, { run: orcaWith(agents), cmd: 'orca-ide' })).toEqual([]);
      const item = loadTodos(home).items[0];
      expect(item.state).toBe('running');
      expect(item.needsInput).toBeUndefined();
      expect(fs.readFileSync(todosPath(home), 'utf-8')).not.toContain('needsInput');
    }
  });

  it('wait returns needs-input unless told to ignore it, and the CLI exits 4', async () => {
    const agents: AgentRow[] = [{ worktreeId: `repo-be::${wt()}`, state: 'waiting', lastAssistantMessage: 'Q?' }];
    seed([running()]);
    const result = await waitForTodos(home, [1], { run: orcaWith(agents), cmd: 'orca-ide' });
    expect(result.outcome).toBe('needs-input');
    expect(result.items[0].question).toBe('Q?');

    let t = 0;
    const ignored = await waitForTodos(home, [1], {
      run: orcaWith(agents), cmd: 'orca-ide', ignoreInput: true, timeoutMs: 1_000,
      now: () => t, sleep: async (ms) => { t += ms; },
    });
    expect(ignored.outcome).toBe('timeout');

    process.env.ORCA_CLI_COMMAND = 'orca-missing-for-test';
    const out: string[] = [];
    const original = console.log;
    console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
    const originalError = console.error;
    console.error = () => {};
    try {
      // Orca cannot be reached here, so the wait reads the flag the earlier pass saved.
      await todoCommand(home, {}, ['wait', '1']);
      expect(process.exitCode).toBe(4);
      expect(out.at(-1)).toMatch(/waiting for you: #1/);
    } finally {
      console.log = original;
      console.error = originalError;
      process.exitCode = 0;
    }
  });

  it('reply types the answer into the agent terminal and clears the flag', () => {
    seed([running({ needsInput: true, question: 'Q?' })]);
    const sends: string[][] = [];
    const terminals = [
      { handle: 'term_shell', connected: true, writable: true, agentIdentity: null },
      { handle: 'term_pi', connected: true, writable: true, agentIdentity: 'pi' },
    ];
    const result = replyTodo(home, 1, '  Dùng Postgres  ', { run: orcaWith([], terminals, sends), cmd: 'orca-ide' });
    expect(result.terminal).toBe('term_pi');
    expect(sends).toEqual([[
      'terminal', 'send', '--terminal', 'term_pi', '--text', 'Dùng Postgres', '--enter', '--wait-submit', '10', '--json',
    ]]);
    expect(loadTodos(home).items[0].needsInput).toBeUndefined();
  });

  it('reply refuses a todo that is not running, an empty answer, and an ambiguous terminal', () => {
    seed([baseItem(1, { state: 'done', worktreePath: wt() })]);
    expect(() => replyTodo(home, 1, 'x', { run: orcaWith([]), cmd: 'orca-ide' })).toThrow(/only a running todo/);
    seed([running()]);
    expect(() => replyTodo(home, 1, '   ', { run: orcaWith([]), cmd: 'orca-ide' })).toThrow(/empty/);
    expect(() => findAgentTerminal(running(), 'orca-ide', orcaWith([], []))).toThrow(/no live terminal/);
    const two = [{ handle: 'a', agentIdentity: 'pi' }, { handle: 'b', agentIdentity: 'pi' }];
    expect(() => findAgentTerminal(running(), 'orca-ide', orcaWith([], two))).toThrow(/2 terminals/);
    const closed = [{ handle: 'a', agentIdentity: 'pi', connected: false }, { handle: 'b' }];
    expect(findAgentTerminal(running(), 'orca-ide', orcaWith([], closed))).toBe('b');
  });

  it('intec todo ask prints the question and the reply command', () => {
    process.env.ORCA_CLI_COMMAND = 'orca-missing-for-test';
    seed([running({ needsInput: true, question: 'Dòng 1\nDòng 2', orcaSessionId: 's-1' }), baseItem(2)]);
    const out: string[] = [];
    const original = console.log;
    const originalError = console.error;
    console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
    console.error = () => {};
    try {
      todoCommand(home, {}, ['ask']);
      const text = out.join('\n');
      expect(text).toContain('#1 job-1');
      expect(text).toContain('  Dòng 1\n  Dòng 2');
      expect(text).toContain('intec todo reply 1');
      out.length = 0;
      todoCommand(home, { json: true }, ['ask']);
      expect(JSON.parse(out.join('\n')).items.map((i: { id: number }) => i.id)).toEqual([1]);
    } finally {
      console.log = original;
      console.error = originalError;
    }
  });
});

describe('lock', () => {
  it('rejects a second holder and lets runQueue refuse to dispatch twice', () => {
    seed([baseItem(1)], 1);
    const release = acquireLock(home);
    try {
      expect(() => acquireLock(home)).toThrow(/another intec todo/);
      const orca = fakeOrca();
      expect(() => runQueue(home, { run: orca.run, cmd: 'orca-ide' })).toThrow(/another intec todo/);
      expect(orca.creates()).toHaveLength(0);
    } finally {
      release();
    }
    expect(fs.existsSync(path.join(home, '.config', 'intec', 'todos.lock'))).toBe(false);
    expect(acquireLock(home)).toBeTypeOf('function');
  });

  it('makes an add wait its turn instead of overwriting a concurrent run', () => {
    seed([baseItem(1)], 1);
    const release = acquireLock(home);
    try {
      expect(() => addTodo(home, { projects: ['be'], brief: 'Objective: late' })).toThrow(/another intec todo/);
    } finally {
      release();
    }
    expect(loadTodos(home).items.map((i) => i.id)).toEqual([1]);
    expect(addTodo(home, { projects: ['be'], brief: 'Objective: late' }).id).toBe(2);
  });

  it('releases the lock when a run throws', () => {
    seed([baseItem(1)], 1);
    const orca = fakeOrca();
    const broken: OrcaRun = (_cmd, args) => {
      if (args[0] === 'repo') throw new Error('orca is down');
      return orca.run(_cmd, args);
    };
    expect(() => runQueue(home, { run: broken, cmd: 'orca-ide' })).toThrow(/orca is down/);
    expect(fs.existsSync(path.join(home, '.config', 'intec', 'todos.lock'))).toBe(false);
  });

  /** Above `/proc/sys/kernel/pid_max`, so `kill(pid, 0)` always answers ESRCH. */
  const DEAD_PID = 2_147_483_647;
  const queueLock = (): string => path.join(home, '.config', 'intec', 'todos.lock');
  const writeLock = (content: string): void => {
    fs.mkdirSync(path.dirname(queueLock()), { recursive: true });
    fs.writeFileSync(queueLock(), content);
  };

  it('breaks a lock left by a dead pid and says so exactly once', () => {
    writeLock(`${DEAD_PID}\n`);
    const said: string[] = [];
    const release = acquireLock(home, (line) => said.push(line));
    try {
      expect(said).toEqual([`broke lock held by dead pid ${DEAD_PID}`]);
      // Then it is an ordinary lock: a second holder is still refused.
      expect(() => acquireLock(home)).toThrow(/another intec todo/);
    } finally {
      release();
    }
    expect(fs.existsSync(queueLock())).toBe(false);
  });

  it('keeps refusing a lock whose holder pid is alive', () => {
    writeLock(`${process.pid}\n`);
    expect(() => acquireLock(home)).toThrow(/another intec todo command holds/);
    expect(() => acquireLock(home)).toThrow(`pid ${process.pid}`);
    expect(fs.readFileSync(queueLock(), 'utf-8')).toBe(`${process.pid}\n`);
  });

  it('never breaks a lock file that names no pid', () => {
    writeLock('not-a-pid\n');
    expect(() => acquireLock(home)).toThrow(/another intec todo command holds .*names no pid/);
    expect(fs.readFileSync(queueLock(), 'utf-8')).toBe('not-a-pid\n');
  });
});

describe('orca output', () => {
  it('parses the worktree and launch fields a real create returns', () => {
    const parsed = parseWorktreeCreate(JSON.stringify({
      ok: true,
      result: {
        worktree: { id: 'repo-1::/w/task', path: '/w/task', branch: 'refs/heads/task' },
        launch: {
          outcome: { kind: 'terminal', handle: 'term-1', sessionId: 'sess-1' },
          prompt: { outcome: 'handed-to-terminal' },
          receipt: { detail: 'started in a terminal' },
          operationId: '1699999999999-abcdef',
        },
      },
    }));
    expect(parsed).toEqual({
      worktreeId: 'repo-1::/w/task',
      worktreePath: '/w/task',
      branch: 'task',
      orcaSessionId: 'sess-1',
      operationId: '1699999999999-abcdef',
      promptOutcome: 'handed-to-terminal',
      agentKind: 'terminal',
      agentHandle: 'term-1',
      receiptDetail: 'started in a terminal',
    });
  });

  it('falls back to the launch worktree id when worktree.show failed', () => {
    const parsed = parseWorktreeCreate(JSON.stringify({
      ok: true,
      result: { launch: { worktreeId: 'repo-1::/w/task', prompt: { outcome: 'journaled' } } },
    }));
    expect(parsed.worktreePath).toBe('/w/task');
    expect(parsed.branch).toBeNull();
  });

  it('throws the Orca error message on ok:false', () => {
    expect(() => parseWorktreeCreate(JSON.stringify({ ok: false, error: { message: 'repo not found' } })))
      .toThrow(/repo not found/);
  });

  it('rejects agent list output whose agents field is not a list', () => {
    const run: OrcaRun = () => JSON.stringify({ ok: true, result: { agents: { nope: true } } });
    expect(() => listAgents('orca-ide', run)).toThrow(/result.agents is not a list/);
  });

  it('finds the retry operation id inside an error and matches agents by path', () => {    expect(retryLaunchId('Re-issue with --retry-launch 1699999999999-abcdef. Keep that ID.'))
      .toBe('1699999999999-abcdef');
    expect(retryLaunchId('no hint here')).toBeNull();
    const agents: AgentRow[] = [{ worktreeId: 'repo-1::/w/task', state: 'working' }];
    expect(findAgent(agents, '/w/task')?.state).toBe('working');
    expect(findAgent(agents, '/w/other')).toBeUndefined();
  });
});

describe('start prompt', () => {
  it('puts /ak-cook first, then the unattended note, and appends extra worktrees', () => {
    const prompt = buildStartPrompt('Objective: x\n', [{ name: 'web', path: '/w/web' }]);
    expect(prompt.startsWith(`/ak-cook\n\n${UNATTENDED_NOTE}\n\nObjective: x`)).toBe(true);
    expect(prompt).toContain('- web: /w/web');
  });

  it('keeps the brief after the note when there is no extra repo', () => {
    expect(buildStartPrompt('Objective: x', [])).toBe(`/ak-cook\n\n${UNATTENDED_NOTE}\n\nObjective: x`);
    expect(UNATTENDED_NOTE).toMatch(/không có người trông/);
  });

  it('creates extra repos without an agent and passes their paths to the main launch', () => {
    fs.mkdirSync(path.join(home, 'work', 'web'), { recursive: true });
    fs.writeFileSync(
      registryPath(home),
      `version: 1\nsessions:\n  - { name: be, cwd: ${JSON.stringify(repoDir)}, role: dev }\n`
      + `  - { name: web, cwd: ${JSON.stringify(path.join(home, 'work', 'web'))}, role: dev }\n`,
    );
    const calls: string[][] = [];
    const run: OrcaRun = (_cmd, args) => {
      calls.push(args);
      if (args[0] === 'repo') {
        return JSON.stringify({
          ok: true,
          result: {
            repos: [
              { id: 'repo-be', path: repoDir },
              { id: 'repo-web', path: path.join(home, 'work', 'web') },
            ],
          },
        });
      }
      if (args[0] === 'agent') return JSON.stringify({ ok: true, result: { agents: [] } });
      const worktreePath = worktreeFor(created(args));
      return JSON.stringify({
        ok: true,
        result: {
          worktree: { id: `repo-x::${worktreePath}`, path: worktreePath },
          launch: { prompt: { outcome: 'handed-to-terminal' } },
        },
      });
    };
    const report = runQueue(home, { run, cmd: 'orca-ide' });
    seed([baseItem(1, { projects: ['be', 'web'] })], 1);
    const second = runQueue(home, { run, cmd: 'orca-ide', log: (line) => logs.push(line) });
    expect(report.dispatched).toEqual([]);
    expect(second.dispatched).toEqual([1]);
    const creates = calls.filter((c) => c[0] === 'worktree');
    expect(creates).toHaveLength(2);
    expect(creates[0]).toContain('--setup');
    expect(creates[0]).toContain('skip');
    expect(creates[0]).not.toContain('--agent');
    expect(creates[1]).toContain('--agent');
    const prompt = creates[1][creates[1].indexOf('--prompt') + 1];
    expect(prompt).toContain(`- web: ${worktreeFor('job-1')}`);
  });
});

describe('send more work', () => {
  const wt = (): string => worktreeFor('job-1');
  const finished = (overrides: Partial<TodoItem> = {}): TodoItem => baseItem(1, {
    state: 'done', worktreePath: wt(), branch: 'feat/job-1', orcaSessionId: 's-1', ...overrides,
  });

  interface SendOrca {
    run: OrcaRun;
    sends: string[][];
    launches: string[][];
  }

  function sendOrca(options: { terminals?: unknown[]; launch?: string; agents?: AgentRow[] } = {}): SendOrca {
    const sends: string[][] = [];
    const launches: string[][] = [];
    const run: OrcaRun = (_cmd, args) => {
      if (args[0] === 'agent' && args[1] === 'list') {
        return JSON.stringify({ ok: true, result: { agents: options.agents ?? [] } });
      }
      if (args[0] === 'terminal' && args[1] === 'list') {
        return JSON.stringify({ ok: true, result: { terminals: options.terminals ?? [] } });
      }
      if (args[0] === 'terminal' && args[1] === 'send') {
        sends.push(args);
        return JSON.stringify({ ok: true, result: {} });
      }
      if (args[0] === 'agent' && args[1] === 'launch') {
        launches.push(args);
        return options.launch ?? JSON.stringify({
          ok: true,
          result: {
            launch: {
              outcome: { kind: 'terminal', handle: 'term-new', sessionId: 's-9' },
              prompt: { outcome: 'handed-to-terminal' },
              receipt: { detail: 'started in a terminal' },
              operationId: 'op-9',
            },
          },
        });
      }
      throw new Error(`unexpected Orca call: ${args.join(' ')}`);
    };
    return { run, sends, launches };
  }

  function agentsOnly(agents: AgentRow[]): OrcaRun {
    return (_cmd, args) => {
      if (args[0] === 'agent' && args[1] === 'list') return JSON.stringify({ ok: true, result: { agents } });
      throw new Error(`unexpected Orca call: ${args.join(' ')}`);
    };
  }

  it('types a follow-up into the worker even when the reviewer terminal is still open', () => {
    seed([finished({
      state: 'done',
      review: { state: 'agreed', round: 1, attempt: 1, messages: [], reviewerTerminal: 'term_rev' },
    })]);
    const orca = sendOrca({
      terminals: [
        { handle: 'term_pi', connected: true, writable: true, agentIdentity: 'pi' },
        { handle: 'term_rev', connected: true, writable: true, agentIdentity: 'pi' },
      ],
    });
    const result = sendTodo(home, 1, 'làm tiếp', { run: orca.run, cmd: 'orca-ide' });
    expect(result.via).toBe('terminal');
    expect(result.terminal).toBe('term_pi');
    expect(orca.launches).toEqual([]);
  });

  it('types the request into the live agent terminal and keeps the session', () => {
    seed([finished({ state: 'failed', error: 'previous run failed' })]);
    const orca = sendOrca({
      terminals: [
        { handle: 'term_shell', connected: true, writable: true, agentIdentity: null },
        { handle: 'term_pi', connected: true, writable: true, agentIdentity: 'pi' },
      ],
    });
    const result = sendTodo(home, 1, '  Thêm test cho endpoint  ', { run: orca.run, cmd: 'orca-ide' });
    expect(result.via).toBe('terminal');
    expect(result.terminal).toBe('term_pi');
    expect(orca.sends).toEqual([[
      'terminal', 'send', '--terminal', 'term_pi', '--text', 'Thêm test cho endpoint',
      '--enter', '--wait-submit', '10', '--json',
    ]]);
    expect(orca.launches).toEqual([]);
    const item = loadTodos(home).items[0];
    expect(item.state).toBe('running');
    expect(item.error).toBeNull();
    expect(item.orcaSessionId).toBe('s-1');
    expect(item.followUps).toHaveLength(1);
    expect(item.followUps?.[0]).toMatchObject({ text: 'Thêm test cho endpoint', via: 'terminal' });
  });

  it('launches an agent in the existing worktree when only a shell is left', () => {
    seed([finished({ state: 'failed' })]);
    const orca = sendOrca({ terminals: [{ handle: 'term_shell', agentIdentity: null }] });
    const result = sendTodo(home, 1, 'Sửa validate ở endpoint', { run: orca.run, cmd: 'orca-ide' });
    expect(result.via).toBe('launch');
    expect(result.agentHandle).toBe('term-new');
    expect(orca.sends).toEqual([]);
    const args = orca.launches[0];
    expect(args.slice(0, 6)).toEqual(['agent', 'launch', '--agent', 'pi', '--worktree', `path:${wt()}`]);
    expect(args[args.indexOf('--surface') + 1]).toBe('terminal');
    expect(args[args.indexOf('--model') + 1]).toBe('litellm/default');
    const prompt = args[args.indexOf('--prompt') + 1];
    expect(prompt.startsWith('/ak-cook')).toBe(true);
    expect(prompt).toContain('Objective: job 1');
    expect(prompt).toContain('branch feat/job-1');
    expect(prompt).toContain('không làm lại từ đầu');
    expect(prompt).toContain('Yêu cầu tiếp theo:\nSửa validate ở endpoint');
    const item = loadTodos(home).items[0];
    expect(item.state).toBe('running');
    expect(item.orcaSessionId).toBe('s-9');
    expect(item.operationId).toBe('op-9');
    expect(item.model).toBe('litellm/default');
    expect(item.followUps?.[0]).toMatchObject({ via: 'launch', text: 'Sửa validate ở endpoint' });
  });

  it('accepts a launch answer that keeps the fields at the top of result', () => {
    seed([finished({ model: 'litellm/m' })]);
    const orca = sendOrca({
      launch: JSON.stringify({
        ok: true,
        result: { outcome: { kind: 'terminal', sessionId: 's-2' }, prompt: { outcome: 'journaled' }, operationId: 'op-2' },
      }),
    });
    expect(sendTodo(home, 1, 'x', { run: orca.run, cmd: 'orca-ide' }).via).toBe('launch');
    expect(loadTodos(home).items[0].orcaSessionId).toBe('s-2');
  });

  it('refuses running, approved, failed without a worktree, unknown states and empty text', () => {
    const orca = sendOrca();
    seed([baseItem(1, { state: 'running', worktreePath: wt() })]);
    expect(() => sendTodo(home, 1, 'x', { run: orca.run, cmd: 'orca-ide' })).toThrow(/intec todo reply 1/);
    seed([baseItem(1, { state: 'approved', worktreePath: wt() })]);
    expect(() => sendTodo(home, 1, 'x', { run: orca.run, cmd: 'orca-ide' })).toThrow(/intec todo add --after 1/);
    seed([baseItem(1, { state: 'failed' })]);
    expect(() => sendTodo(home, 1, 'x', { run: orca.run, cmd: 'orca-ide' })).toThrow(/intec todo retry 1/);
    seed([baseItem(1, { state: 'ready', worktreePath: wt() })]);
    expect(() => sendTodo(home, 1, 'x', { run: orca.run, cmd: 'orca-ide' }))
      .toThrow(/only a done todo, or a failed one with a worktree/);
    seed([finished()]);
    expect(() => sendTodo(home, 1, '   ', { run: orca.run, cmd: 'orca-ide' })).toThrow(/empty/);
  });

  it('refuses two terminals that could be the agent instead of launching another one', () => {
    seed([finished()]);
    const orca = sendOrca({
      terminals: [{ handle: 'a', agentIdentity: 'pi' }, { handle: 'b', agentIdentity: 'pi' }],
    });
    expect(() => sendTodo(home, 1, 'x', { run: orca.run, cmd: 'orca-ide' }))
      .toThrow(/2 terminals .* send the request in Orca/);
    expect(orca.launches).toEqual([]);
    expect(orca.sends).toEqual([]);
  });

  it('needs a configured model before starting a new agent', () => {
    seed([finished()], 2, { agent: 'pi', model: null, effort: null });
    const orca = sendOrca();
    expect(() => sendTodo(home, 1, 'x', { run: orca.run, cmd: 'orca-ide' })).toThrow(new RegExp(MISSING_MODEL_ERROR.slice(0, 20)));
    expect(orca.launches).toEqual([]);
    expect(loadTodos(home).items[0].state).toBe('done');
  });

  it('keeps a sent todo running for the grace window while the new agent starts', () => {
    const sentAt = '2026-12-01T00:00:00.000Z';
    const t0 = Date.parse(sentAt);
    const sent = (): TodoItem => baseItem(1, {
      state: 'running',
      worktreePath: wt(),
      followUps: [{ at: sentAt, text: 'x', via: 'launch' }],
    });
    const doneAgent: AgentRow[] = [{ worktreeId: `repo-be::${wt()}`, state: 'done' }];

    seed([sent()]);
    reconcileQueue(home, { run: agentsOnly(doneAgent), cmd: 'orca-ide', now: () => t0 + 30_000 });
    expect(loadTodos(home).items[0].state).toBe('running');
    reconcileQueue(home, { run: agentsOnly([]), cmd: 'orca-ide', now: () => t0 + 45_000 });
    expect(loadTodos(home).items[0].state).toBe('running');
    reconcileQueue(home, { run: agentsOnly(doneAgent), cmd: 'orca-ide', now: () => t0 + SEND_GRACE_MS + 1 });
    expect(loadTodos(home).items[0].state).toBe('done');
  });

  it('moves a todo from failed to running and clears its error', () => {
    seed([finished({ state: 'failed', error: 'old failure' })]);
    const orca = sendOrca({ terminals: [{ handle: 'term_pi', agentIdentity: 'pi' }] });
    sendTodo(home, 1, 'làm tiếp', { run: orca.run, cmd: 'orca-ide' });
    expect(loadTodos(home).items[0].state).toBe('running');
    expect(loadTodos(home).items[0].error).toBeNull();
  });

  it('writes followUps only when there are some, and reads a queue written before them', () => {
    seed([finished()]);
    expect(fs.readFileSync(todosPath(home), 'utf-8')).not.toContain('followUps');
    const queue = loadTodos(home);
    queue.items[0].followUps = [{ at: '2026-12-01T00:00:00.000Z', text: 'more', via: 'terminal' }];
    saveTodos(home, queue);
    expect(fs.readFileSync(todosPath(home), 'utf-8')).toContain('followUps');
    expect(loadTodos(home).items[0].followUps).toEqual([
      { at: '2026-12-01T00:00:00.000Z', text: 'more', via: 'terminal' },
    ]);
  });

  it('CLI send refuses a missing request and two sources at once', () => {
    expect(() => todoCommand(home, {}, ['send'])).toThrow(/usage: intec todo send/);
    seed([finished()]);
    expect(() => todoCommand(home, { 'text-file': 'f' }, ['send', '1', 'inline'])).toThrow(/not both/);
  });

  // --- a request typed while every slot is busy waits on the todo, then goes out once ---

  const busySlot = (): TodoItem => baseItem(2, { state: 'running', worktreePath: worktreeFor('job-2') });
  const waiting = (overrides: Partial<TodoItem> = {}): TodoItem => finished({
    pendingSend: { at: '2026-12-05T09:30:00.000Z', text: 'sửa validate', via: 'launch', reason: '1/1 slot đang chạy' },
    ...overrides,
  });
  const logsOf = (): string => logs.join('\n');

  it('queues the request on the todo instead of refusing it when every slot is busy', () => {
    seed([busySlot(), finished()], 1);
    const orca = sendOrca();
    const result = sendTodo(home, 1, '  sửa validate  ', { run: orca.run, cmd: 'orca-ide' });
    expect(result.via).toBe('queued');
    expect(result.terminal).toBeNull();
    expect(orca.sends).toEqual([]);
    expect(orca.launches).toEqual([]);
    const item = loadTodos(home).items.find((i) => i.id === 1)!;
    expect(item.state).toBe('done');
    expect(item.pendingSend).toMatchObject({ text: 'sửa validate', via: 'launch' });
    expect(item.pendingSend?.reason).toContain('slot');
    expect(item.followUps).toBeUndefined();
    expect(fs.readFileSync(todosPath(home), 'utf-8')).toContain('pendingSend');
  });

  it('sends the queued request once on the next pass that has a slot, then forgets it', () => {
    const sentAt = Date.parse('2026-12-07T01:00:00.000Z');
    seed([waiting()], 1);
    const orca = sendOrca({ terminals: [{ handle: 'term_pi', connected: true, writable: true, agentIdentity: 'pi' }] });
    const report = runQueue(home, { run: orca.run, cmd: 'orca-ide', now: () => sentAt, log: (line) => logs.push(line) });
    expect(orca.sends).toHaveLength(1);
    expect(orca.sends[0][orca.sends[0].indexOf('--text') + 1]).toBe('sửa validate');
    expect(orca.launches).toEqual([]);
    expect(report.dispatched).toEqual([1]);
    expect(logsOf()).toContain('đã gửi request đang chờ');
    const item = loadTodos(home).items[0];
    expect(item.state).toBe('running');
    expect(item.pendingSend).toBeUndefined();
    expect(item.followUps).toEqual([{ at: new Date(sentAt).toISOString(), text: 'sửa validate', via: 'terminal' }]);

    // The same request must never be typed twice: the queue no longer holds it.
    runQueue(home, { run: orca.run, cmd: 'orca-ide', log: (line) => logs.push(line) });
    expect(orca.sends).toHaveLength(1);
  });

  it('keeps the queued request while the next pass still has no slot', () => {
    seed([busySlot(), waiting()], 1);
    const orca = sendOrca({
      terminals: [{ handle: 'term_pi', agentIdentity: 'pi' }],
      agents: [{ worktreeId: `repo-be::${worktreeFor('job-2')}`, state: 'working' }],
    });
    runQueue(home, { run: orca.run, cmd: 'orca-ide', log: (line) => logs.push(line) });
    expect(orca.sends).toEqual([]);
    const item = loadTodos(home).items.find((i) => i.id === 1)!;
    expect(item.state).toBe('done');
    expect(item.pendingSend?.text).toBe('sửa validate');
    expect(item.pendingSend?.at).toBe('2026-12-05T09:30:00.000Z');
    expect(logsOf()).toContain('vẫn chờ gửi request');
  });

  it('keeps the text queued when the send itself fails, with the error as the reason', () => {
    seed([waiting()], 1);
    const orca = sendOrca({ terminals: [{ handle: 'a', agentIdentity: 'pi' }, { handle: 'b', agentIdentity: 'pi' }] });
    runQueue(home, { run: orca.run, cmd: 'orca-ide', log: (line) => logs.push(line) });
    const item = loadTodos(home).items[0];
    expect(orca.sends).toEqual([]);
    expect(item.state).toBe('done');
    expect(item.pendingSend?.text).toBe('sửa validate');
    expect(item.pendingSend?.reason).toMatch(/2 terminals/);
  });

  it('refuses a second request while one waits, unless --replace is given', () => {
    seed([busySlot(), waiting()], 1);
    const orca = sendOrca();
    expect(() => sendTodo(home, 1, 'việc khác', { run: orca.run, cmd: 'orca-ide' }))
      .toThrow(/đã có request chờ slot từ 2026-12-05T09:30:00.000Z.*--replace/);
    expect(loadTodos(home).items.find((i) => i.id === 1)!.pendingSend?.text).toBe('sửa validate');

    const result = sendTodo(home, 1, 'việc khác', {
      run: orca.run, cmd: 'orca-ide', replace: true, now: () => Date.parse('2026-12-06T02:00:00.000Z'),
    });
    expect(result.via).toBe('queued');
    const item = loadTodos(home).items.find((i) => i.id === 1)!;
    expect(item.pendingSend).toMatchObject({ text: 'việc khác', at: '2026-12-06T02:00:00.000Z' });
  });

  it('refuses a second request while one waits, even when a slot is free', () => {
    seed([waiting()], 1);
    const orca = sendOrca({ terminals: [{ handle: 'term_pi', agentIdentity: 'pi' }] });
    expect(() => sendTodo(home, 1, 'việc mới', { run: orca.run, cmd: 'orca-ide' }))
      .toThrow(/đã có request chờ slot từ 2026-12-05T09:30:00.000Z.*--replace/);
    expect(orca.sends).toEqual([]);
    const item = loadTodos(home).items[0];
    expect(item.state).toBe('done');
    expect(item.pendingSend?.text).toBe('sửa validate');
  });

  it('replaces the waiting text and sends it when --replace is given and a slot is free', () => {
    seed([waiting()], 1);
    const orca = sendOrca({ terminals: [{ handle: 'term_pi', agentIdentity: 'pi' }] });
    const result = sendTodo(home, 1, 'việc mới', { run: orca.run, cmd: 'orca-ide', replace: true });
    expect(result.via).toBe('terminal');
    expect(orca.sends).toHaveLength(1);
    expect(orca.sends[0][orca.sends[0].indexOf('--text') + 1]).toBe('việc mới');
    const item = loadTodos(home).items[0];
    expect(item.pendingSend).toBeUndefined();
    expect(item.followUps?.map((f) => f.text)).toEqual(['việc mới']);
  });

  it('CLI send prints queued with exit 0, and list/show expose the waiting request', () => {
    seed([busySlot(), finished()], 1);
    const out: string[] = [];
    const original = console.log;
    console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
    try {
      todoCommand(home, {}, ['send', '1', 'sửa validate']);
      expect(process.exitCode ?? 0).toBe(0);
      expect(out.join('\n')).toContain('queued, sẽ gửi khi có slot');

      out.length = 0;
      todoCommand(home, { json: true }, ['list']);
      const listed = JSON.parse(out.join('\n')).items.find((i: { id: number }) => i.id === 1);
      expect(listed.pendingSend).toMatchObject({ text: 'sửa validate' });

      out.length = 0;
      todoCommand(home, {}, ['list']);
      expect(out.join('\n')).toMatch(/chờ \d\d:\d\d/);

      out.length = 0;
      todoCommand(home, {}, ['show', '1']);
      expect(out.join('\n')).toContain('send    chờ slot từ');
      expect(out.join('\n')).toContain('sửa validate');
    } finally {
      console.log = original;
      process.exitCode = 0;
    }
  });

  it('writes pendingSend only while one waits, and loads a queue written before it', () => {
    seed([finished()]);
    expect(fs.readFileSync(todosPath(home), 'utf-8')).not.toContain('pendingSend');
    const queue = loadTodos(home);
    queue.items[0].pendingSend = { at: '2026-12-05T09:30:00.000Z', text: 'more', via: 'launch', reason: '1/1 slot đang chạy' };
    saveTodos(home, queue);
    expect(fs.readFileSync(todosPath(home), 'utf-8')).toContain('pendingSend');
    const loaded = loadTodos(home).items[0];
    expect(loaded.pendingSend).toEqual({ at: '2026-12-05T09:30:00.000Z', text: 'more', via: 'launch', reason: '1/1 slot đang chạy' });
    expect(loaded.state).toBe('done');
  });

  it('still refuses cancelled and approved todos, queued request or not', () => {
    const orca = sendOrca();
    seed([baseItem(1, { state: 'cancelled', worktreePath: wt() })]);
    expect(() => sendTodo(home, 1, 'x', { run: orca.run, cmd: 'orca-ide' })).toThrow(/is cancelled/);
    seed([baseItem(1, { state: 'approved', worktreePath: wt(), pendingSend: { at: '2026-12-05T09:30:00.000Z', text: 'old', via: 'launch', reason: 'busy' } })]);
    expect(() => sendTodo(home, 1, 'x', { run: orca.run, cmd: 'orca-ide' })).toThrow(/intec todo add --after 1/);
  });

  it('drops the waiting request when the todo is approved, cancelled or retried', () => {
    seed([waiting()], 1);
    approveTodo(home, 1);
    expect(loadTodos(home).items[0].pendingSend).toBeUndefined();

    seed([waiting()], 1);
    cancelTodo(home, 1);
    expect(loadTodos(home).items[0].pendingSend).toBeUndefined();

    seed([waiting({ state: 'failed', error: 'boom' })], 1);
    retryTodo(home, 1);
    expect(loadTodos(home).items[0].pendingSend).toBeUndefined();
    expect(loadTodos(home).items[0].state).toBe('ready');
  });

  it('never revives an approved or cancelled todo from a request typed before it', () => {
    // A queue written before the state change reached it: the pass, not the sender, must drop it.
    const stale = { at: '2026-12-05T09:30:00.000Z', text: 'sửa validate', via: 'launch' as const, reason: '1/1 slot đang chạy' };
    const orca = sendOrca({ terminals: [{ handle: 'term_pi', agentIdentity: 'pi' }] });
    seed([baseItem(1, { state: 'approved', worktreePath: wt(), pendingSend: stale })], 1);
    runQueue(home, { run: orca.run, cmd: 'orca-ide', log: (line) => logs.push(line) });
    expect(orca.sends).toEqual([]);
    expect(orca.launches).toEqual([]);
    expect(stateOf(1)).toBe('approved');
    expect(loadTodos(home).items[0].pendingSend).toBeUndefined();
    expect(logsOf()).toContain('bỏ request đang chờ');

    seed([baseItem(1, { state: 'cancelled', worktreePath: wt(), pendingSend: stale })], 1);
    runQueue(home, { run: orca.run, cmd: 'orca-ide', log: (line) => logs.push(line) });
    expect(orca.sends).toEqual([]);
    expect(stateOf(1)).toBe('cancelled');
    expect(loadTodos(home).items[0].pendingSend).toBeUndefined();

    // A failed todo that lost its worktree (retry) has nothing to type into either.
    seed([baseItem(1, { state: 'failed', worktreePath: null, pendingSend: stale })], 1);
    runQueue(home, { run: orca.run, cmd: 'orca-ide', log: (line) => logs.push(line) });
    expect(orca.sends).toEqual([]);
    expect(stateOf(1)).toBe('failed');
    expect(loadTodos(home).items[0].pendingSend).toBeUndefined();
  });

  it('dispatches a retried todo into a fresh worktree instead of sending its old request', () => {
    seed([waiting({ state: 'failed', error: 'boom' })], 1);
    retryTodo(home, 1);
    const orca = fakeOrca();
    const report = runQueue(home, { run: orca.run, cmd: 'orca-ide', log: (line) => logs.push(line) });
    expect(report.dispatched).toEqual([1]);
    expect(orca.creates().map(created)).toEqual(['job-1']);
    expect(loadTodos(home).items[0].worktreePath).toBe(worktreeFor('job-1'));
    expect(loadTodos(home).items[0].pendingSend).toBeUndefined();
  });
});

describe('report to the chat thread', () => {
  interface Sent {
    thread: string;
    text: string;
    sendId: string;
  }

  const wt = (name: string): string => worktreeFor(name);

  function recorder(): { sent: Sent[]; notify: (thread: string, text: string, sendId: string) => { ok: true } } {
    const sent: Sent[] = [];
    return {
      sent,
      notify: (thread, text, sendId) => {
        sent.push({ thread, text, sendId });
        return { ok: true };
      },
    };
  }

  /** Only `agent list` is reachable: every item is running or finished, so nothing is dispatched. */
  function noAgents(agents: AgentRow[] = []): OrcaRun {
    return (_cmd, args) => {
      if (args[0] === 'agent' && args[1] === 'list') return JSON.stringify({ ok: true, result: { agents } });
      throw new Error(`unexpected Orca call: ${args.join(' ')}`);
    };
  }

  it('stores --notify-thread, shows it in list --json, and rejects a blank one', () => {
    const briefFile = path.join(home, 'brief.md');
    fs.writeFileSync(briefFile, 'Objective: notify the chat\n');
    // Through the real parser, so the flag must be registered as a value flag.
    const parsed = parseArgs(['todo', 'add', '--brief-file', briefFile, '--project', 'be', '--notify-thread', 'thread-1']);
    todoCommand(home, parsed.flags, parsed.positional);
    expect(loadTodos(home).items[0].notifyThread).toBe('thread-1');

    const out: string[] = [];
    const original = console.log;
    console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
    try {
      todoCommand(home, { json: true }, ['list']);
    } finally {
      console.log = original;
    }
    expect(JSON.parse(out.join('\n')).items[0].notifyThread).toBe('thread-1');

    expect(() => addTodo(home, { projects: ['be'], brief: 'Objective: x', notifyThread: '   ' }))
      .toThrow(/needs a chat thread id/);
    expect(loadTodos(home).items).toHaveLength(1);
  });

  it('sends one message when a todo finishes, with its thread, text and send id, then never again', () => {
    seed([baseItem(1, {
      state: 'running', worktreePath: wt('job-1'), branch: 'todo/1-x', notifyThread: 'thread-1',
    })]);
    const { sent, notify } = recorder();
    const report = runQueue(home, { run: noAgents(), cmd: 'orca-ide', notify });
    expect(report.completed).toEqual([1]);
    expect(sent).toHaveLength(1);
    expect(sent[0].thread).toBe('thread-1');
    expect(sent[0].sendId).toBe('intec-todo-1-done-r0');
    expect(sent[0].text.split('\n')[0]).toBe(`[intec todo] #1 done · be · branch todo/1-x · worktree ${wt('job-1')}`);
    expect(sent[0].text.split('\n')[1]).toBe(DEFAULT_NOTIFY_PROMPT);
    expect(sent[0].text).toContain('KHÔNG approve/merge');
    expect(sent[0].text).toContain('Bot khác: bỏ qua.');
    expect(loadTodos(home).items[0].notified).toEqual(['done#0']);

    runQueue(home, { run: noAgents(), cmd: 'orca-ide', notify });
    expect(sent).toHaveLength(1);
  });

  it('groups a thread into one message and keeps two threads apart', () => {
    seed([
      baseItem(1, { state: 'running', worktreePath: wt('a'), notifyThread: 'thread-1' }),
      baseItem(2, { state: 'failed', error: 'boom', notifyThread: 'thread-1' }),
      baseItem(3, { state: 'running', worktreePath: wt('c'), notifyThread: 'thread-2' }),
    ]);
    const { sent, notify } = recorder();
    runQueue(home, { run: noAgents(), cmd: 'orca-ide', notify });
    expect(sent).toHaveLength(2);
    const first = sent.find((s) => s.thread === 'thread-1')!;
    expect(first.text.startsWith('[intec todo] #1 done')).toBe(true);
    expect(first.text).toContain('\n#2 failed: boom\n');
    expect(first.sendId).toBe('intec-todo-1-done-r0_2-failed-r0');
    expect(sent.find((s) => s.thread === 'thread-2')!.sendId).toBe('intec-todo-3-done-r0');
  });

  it('reports a waiting agent once per question and again when the question changes', () => {
    const agents: AgentRow[] = [
      { worktreeId: `repo-be::${wt('job-1')}`, state: 'blocked', lastAssistantMessage: 'Postgres hay SQLite?' },
    ];
    seed([baseItem(1, { state: 'running', worktreePath: wt('job-1'), notifyThread: 'thread-1' })]);
    const { sent, notify } = recorder();
    runQueue(home, { run: noAgents(agents), cmd: 'orca-ide', notify });
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain('#1 cần trả lời: "Postgres hay SQLite?"');
    expect(sent[0].sendId).toMatch(/^intec-todo-1-ask-r0-[0-9a-f]{6}$/);

    runQueue(home, { run: noAgents(agents), cmd: 'orca-ide', notify });
    expect(sent).toHaveLength(1);

    agents[0].lastAssistantMessage = 'Có cần migration mới không?';
    runQueue(home, { run: noAgents(agents), cmd: 'orca-ide', notify });
    expect(sent).toHaveLength(2);
    expect(sent[1].text).toContain('Có cần migration mới không?');
    expect(sent[1].sendId).not.toBe(sent[0].sendId);
  });

  it('sends nothing for a todo without a thread', () => {
    seed([
      baseItem(1, { state: 'running', worktreePath: wt('job-1') }),
      baseItem(2, { state: 'failed', error: 'boom' }),
    ]);
    const { sent, notify } = recorder();
    const report = runQueue(home, { run: noAgents(), cmd: 'orca-ide', notify });
    expect(report.completed).toEqual([1]);
    expect(sent).toEqual([]);
    expect(loadTodos(home).items.every((i) => i.notified === undefined)).toBe(true);
  });

  it('logs a failed send, finishes the pass and sends again on the next one', () => {
    seed([baseItem(1, { state: 'running', worktreePath: wt('job-1'), notifyThread: 'thread-1' })]);
    const report = runQueue(home, {
      run: noAgents(), cmd: 'orca-ide', log: (line) => logs.push(line),
      notify: () => ({ ok: false, error: 'openmausbot not found' }),
    });
    expect(report.completed).toEqual([1]);
    expect(stateOf(1)).toBe('done');
    expect(logs.join('\n')).toContain('could not notify thread-1: openmausbot not found');
    expect(loadTodos(home).items[0].notified).toBeUndefined();

    const { sent, notify } = recorder();
    runQueue(home, { run: noAgents(), cmd: 'orca-ide', notify });
    expect(sent).toHaveLength(1);
    expect(sent[0].sendId).toBe('intec-todo-1-done-r0');
  });

  it('reports again after todo send runs the worker a second time', () => {
    const t0 = Date.parse('2026-12-02T00:00:00.000Z');
    seed([baseItem(1, {
      state: 'done', worktreePath: wt('job-1'), notifyThread: 'thread-1', notified: ['done#0'],
    })]);
    const orca: OrcaRun = (_cmd, args) => {
      if (args[0] === 'terminal' && args[1] === 'list') {
        return JSON.stringify({ ok: true, result: { terminals: [{ handle: 'term_pi', agentIdentity: 'pi' }] } });
      }
      if (args[0] === 'terminal' && args[1] === 'send') return JSON.stringify({ ok: true, result: {} });
      return noAgents()(_cmd, args);
    };
    sendTodo(home, 1, 'thêm test', { run: orca, cmd: 'orca-ide', now: () => t0 });
    expect(loadTodos(home).items[0].followUps).toHaveLength(1);

    const { sent, notify } = recorder();
    runQueue(home, { run: orca, cmd: 'orca-ide', notify, now: () => t0 + SEND_GRACE_MS + 1 });
    expect(sent).toHaveLength(1);
    expect(sent[0].sendId).toBe('intec-todo-1-done-r1');
    expect(loadTodos(home).items[0].notified).toEqual(['done#0', 'done#1']);
  });

  it('builds a send id openmausbot accepts for every event kind and for a grouped message', () => {
    seed([
      baseItem(1, { state: 'done', notifyThread: 'thread-1' }),
      baseItem(2, { state: 'failed', error: 'boom', notifyThread: 'thread-1' }),
      baseItem(3, { state: 'running', needsInput: true, question: 'Postgres hay SQLite?', notifyThread: 'thread-1' }),
    ]);
    const events = pendingNotifications(loadTodos(home));
    expect(events).toHaveLength(3);
    for (const event of events) {
      const id = notificationSendId([event]);
      expect(id).toMatch(SEND_ID_PATTERN);
      expect(id.length).toBeGreaterThanOrEqual(16);
      expect(id.length).toBeLessThanOrEqual(80);
    }
    expect(notificationSendId([events[0]])).toBe('intec-todo-1-done-r0');
    expect(notificationSendId([events[1]])).toBe('intec-todo-2-failed-r0');
    expect(notificationSendId([events[2]])).toMatch(/^intec-todo-3-ask-r0-[0-9a-f]{6}$/);

    const grouped = notificationSendId(events);
    expect(grouped).toMatch(/^intec-todo-1-done-r0_2-failed-r0_3-ask-r0-[0-9a-f]{6}$/);
    expect(grouped).toMatch(SEND_ID_PATTERN);
    // Same events, same id: a retry after a lost reply never posts twice.
    expect(notificationSendId(pendingNotifications(loadTodos(home)))).toBe(grouped);
    expect(notificationSendId([events[0]])).not.toBe(notificationSendId([events[1]]));
  });

  it('hashes a send id that would run past 80 characters', () => {
    seed(Array.from({ length: 10 }, (_, n) =>
      baseItem(100 + n * 7, { state: 'failed', error: 'boom', notifyThread: 'thread-1' })));
    const events = pendingNotifications(loadTodos(home));
    const id = notificationSendId(events);
    expect(id).toMatch(/^intec-todo-[0-9a-f]{16}$/);
    expect(id).toMatch(SEND_ID_PATTERN);
    expect(notificationSendId(events)).toBe(id);
  });

  it('records a failed send on the item and never marks it notified', () => {
    const t0 = Date.parse('2026-12-03T01:02:03.000Z');
    seed([baseItem(1, { state: 'running', worktreePath: wt('job-1'), notifyThread: 'thread-1' })]);
    runQueue(home, {
      run: noAgents(), cmd: 'orca-ide', now: () => t0, log: (line) => logs.push(line),
      notify: () => ({ ok: false, error: 'send_id must be 16-80 letters, digits, - or _' }),
    });
    const item = loadTodos(home).items[0];
    expect(item.state).toBe('done');
    expect(item.notifyError).toBe('send_id must be 16-80 letters, digits, - or _');
    expect(item.notifyAttempts).toBe(1);
    expect(item.lastNotifyAt).toBe('2026-12-03T01:02:03.000Z');
    expect(item.notified).toBeUndefined();
    expect(logs).toHaveLength(1);
  });

  it('stores the CLI reason instead of the invoked command line, and logs it once', () => {
    const cli = path.join(home, 'fake-openmausbot');
    fs.writeFileSync(cli, '#!/bin/sh\nprintf "%s\\n" "error: send_id must be 16-80 letters, digits, - or _" >&2\nexit 2\n');
    fs.chmodSync(cli, 0o755);
    process.env.OPENMAUSBOT_CLI_COMMAND = cli;
    const t0 = Date.parse('2026-12-03T03:00:00.000Z');
    try {
      seed([baseItem(1, { state: 'running', worktreePath: wt('job-1'), notifyThread: 'thread-1' })]);
      for (let pass = 0; pass < 2; pass++) {
        runQueue(home, { run: noAgents(), cmd: 'orca-ide', now: () => t0, log: (line) => logs.push(line) });
      }
    } finally {
      delete process.env.OPENMAUSBOT_CLI_COMMAND;
    }
    const item = loadTodos(home).items[0];
    // The reason, not `Command failed: … --text … --send-id …`, which would change with every event set.
    expect(item.notifyError).toBe('error: send_id must be 16-80 letters, digits, - or _');
    expect(item.notifyAttempts).toBe(2);
    expect(item.lastNotifyAt).toBe('2026-12-03T03:00:00.000Z');
    expect(item.notified).toBeUndefined();
    expect(logs.filter((line) => line.includes('could not notify'))).toHaveLength(1);
  });

  it('logs an unchanged failure once and logs again when the error text changes', () => {
    const t0 = Date.parse('2026-12-03T00:00:00.000Z');
    seed([baseItem(1, { state: 'running', worktreePath: wt('job-1'), notifyThread: 'thread-1' })]);
    const pass = (error: string): void => {
      runQueue(home, {
        run: noAgents(), cmd: 'orca-ide', now: () => t0, log: (line) => logs.push(line),
        notify: () => ({ ok: false, error }),
      });
    };
    pass('boom');
    pass('boom');
    expect(logs.filter((line) => line.includes('could not notify'))).toHaveLength(1);
    expect(loadTodos(home).items[0].notifyAttempts).toBe(2);

    pass('openmausbot not found');
    expect(logs.filter((line) => line.includes('could not notify'))).toHaveLength(2);
    expect(loadTodos(home).items[0]).toMatchObject({ notifyAttempts: 3, notifyError: 'openmausbot not found' });
  });

  it('clears the failure and logs one line when a send works again', () => {
    const t0 = Date.parse('2026-12-03T02:00:00.000Z');
    seed([baseItem(1, {
      state: 'running', worktreePath: wt('job-1'), notifyThread: 'thread-1',
      notifyError: 'boom', notifyAttempts: 3, lastNotifyAt: '2026-12-01T00:00:00.000Z',
    })]);
    const { sent, notify } = recorder();
    runQueue(home, { run: noAgents(), cmd: 'orca-ide', notify, now: () => t0, log: (line) => logs.push(line) });
    expect(sent).toHaveLength(1);
    const item = loadTodos(home).items[0];
    expect(item.notifyError).toBeUndefined();
    expect(item.notifyAttempts).toBeUndefined();
    expect(item.lastNotifyAt).toBe('2026-12-03T02:00:00.000Z');
    expect(item.notified).toEqual(['done#0']);
    expect(logs).toEqual(['notified #1 -> thread-1']);
  });

  it('shows the notify state in list --json and a short marker in the table', () => {
    seed([baseItem(1, {
      state: 'done', notifyThread: 'thread-1', notifyError: 'boom', notifyAttempts: 2,
      lastNotifyAt: '2026-12-01T00:00:00.000Z',
    })]);
    const out: string[] = [];
    const original = console.log;
    console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
    try {
      todoCommand(home, { json: true }, ['list']);
      todoCommand(home, {}, ['list']);
    } finally {
      console.log = original;
    }
    const json = JSON.parse(out[0]);
    expect(json.items[0]).toMatchObject({
      notifyThread: 'thread-1', notified: [], notifyError: 'boom', notifyAttempts: 2,
      lastNotifyAt: '2026-12-01T00:00:00.000Z',
    });
    expect(out.join('\n')).toContain('!2');
  });

  it('reads a queue written before the notify fields existed and writes them only when set', () => {
    fs.mkdirSync(path.dirname(todosPath(home)), { recursive: true });
    fs.writeFileSync(todosPath(home), YAML.stringify({
      version: 1,
      maxParallel: 2,
      items: [{
        id: 1, projects: ['be'], agent: 'pi', model: null, effort: null, name: 'job-1',
        brief: 'Objective: job 1', after: [], state: 'done', createdAt: '2026-11-30T00:00:00.000Z',
        worktreePath: null, orcaSessionId: null, operationId: null, branch: null, error: null,
      }],
    }));
    const loaded = loadTodos(home);
    expect(loaded.items[0].notifyThread).toBeUndefined();
    expect(loaded.items[0].notified).toBeUndefined();
    expect(loaded.items[0].notifyError).toBeUndefined();
    expect(loaded.items[0].notifyAttempts).toBeUndefined();
    expect(loaded.items[0].lastNotifyAt).toBeUndefined();
    saveTodos(home, loaded);
    const plain = fs.readFileSync(todosPath(home), 'utf-8');
    expect(plain).not.toContain('notifyThread');
    expect(plain).not.toContain('notified');
    expect(plain).not.toContain('notifyError');
    expect(plain).not.toContain('notifyAttempts');
    expect(plain).not.toContain('lastNotifyAt');

    loaded.items[0].notifyThread = 'thread-1';
    loaded.items[0].notified = ['done#0'];
    loaded.items[0].notifyError = 'boom';
    loaded.items[0].notifyAttempts = 2;
    loaded.items[0].lastNotifyAt = '2026-12-01T00:00:00.000Z';
    saveTodos(home, loaded);
    const text = fs.readFileSync(todosPath(home), 'utf-8');
    expect(text).toContain('notifyThread: thread-1');
    expect(text).toContain('notifyError: boom');
    expect(text).toContain('notifyAttempts: 2');
    expect(text).toContain('lastNotifyAt: 2026-12-01T00:00:00.000Z');
    expect(loadTodos(home).items[0]).toMatchObject({
      notifyThread: 'thread-1', notified: ['done#0'], notifyError: 'boom', notifyAttempts: 2,
      lastNotifyAt: '2026-12-01T00:00:00.000Z',
    });
  });

  /** Above `/proc/sys/kernel/pid_max`, so `kill(pid, 0)` always answers ESRCH. */
  const DEAD_PID = 2_147_483_647;
  const queueLock = (): string => path.join(home, '.config', 'intec', 'todos.lock');
  const writeLock = (content: string): void => {
    fs.mkdirSync(path.dirname(queueLock()), { recursive: true });
    fs.writeFileSync(queueLock(), content);
  };

  it('records a failed send even when a dead pid left the queue lock behind', () => {
    const t0 = Date.parse('2026-12-04T00:50:00.000Z');
    seed([baseItem(1, { state: 'running', worktreePath: wt('job-1'), notifyThread: 'thread-1' })]);
    runQueue(home, {
      run: noAgents(), cmd: 'orca-ide', now: () => t0, log: (line) => logs.push(line),
      notify: () => {
        // The pass was killed right here in the field, so the lock kept a pid that is gone.
        writeLock(`${DEAD_PID}\n`);
        return { ok: false, error: 'send_id must be 16-80 letters, digits, - or _' };
      },
    });
    const item = loadTodos(home).items[0];
    expect(item.notifyAttempts).toBe(1);
    expect(item.notifyError).toBe('send_id must be 16-80 letters, digits, - or _');
    expect(item.notified).toBeUndefined();
    expect(logs).toContain(`broke lock held by dead pid ${DEAD_PID}`);
  });

  it('waits briefly for a busy queue lock instead of dropping the failed send', () => {
    const t0 = Date.parse('2026-12-04T00:51:00.000Z');
    seed([baseItem(1, { state: 'running', worktreePath: wt('job-1'), notifyThread: 'thread-1' })]);
    let child: { unref: () => void } | null = null;
    try {
      runQueue(home, {
        run: noAgents(), cmd: 'orca-ide', now: () => t0, log: (line) => logs.push(line),
        notify: () => {
          // Another command holds the queue for a few hundred ms; only a short retry sees it go.
          writeLock(`${process.pid}\n`);
          child = spawn(process.execPath, ['-e',
            `setTimeout(() => require('node:fs').rmSync(${JSON.stringify(queueLock())}, { force: true }), 300)`,
          ], { stdio: 'ignore' });
          return { ok: false, error: 'boom' };
        },
      });
    } finally {
      child?.unref();
    }
    const item = loadTodos(home).items[0];
    expect(item.notifyAttempts).toBe(1);
    expect(logs.some((line) => line.includes('could not record the notify failure'))).toBe(false);
    expect(logs).toContain('could not notify thread-1: boom — the next pass sends it again');
  });

  it('waits briefly for a busy lock before recording a send that already went out', () => {
    const t0 = Date.parse('2026-12-04T00:51:30.000Z');
    seed([baseItem(1, { state: 'running', worktreePath: wt('job-1'), notifyThread: 'thread-1' })]);
    const sent: Sent[] = [];
    let child: { unref: () => void } | null = null;
    try {
      runQueue(home, {
        run: noAgents(), cmd: 'orca-ide', now: () => t0, log: (line) => logs.push(line),
        notify: (thread, text, sendId) => {
          sent.push({ thread, text, sendId });
          writeLock(`${process.pid}\n`);
          child = spawn(process.execPath, ['-e',
            `setTimeout(() => require('node:fs').rmSync(${JSON.stringify(queueLock())}, { force: true }), 300)`,
          ], { stdio: 'ignore' });
          return { ok: true };
        },
      });
    } finally {
      child?.unref();
    }
    expect(sent).toHaveLength(1);
    expect(loadTodos(home).items[0].notified).toEqual(['done#0']);
    expect(loadTodos(home).items[0].lastNotifyAt).toBe('2026-12-04T00:51:30.000Z');
    expect(logs.some((line) => line.includes('could not record it'))).toBe(false);
  });

  it('says the send will be retried when the record never gets the lock', () => {
    const t0 = Date.parse('2026-12-04T00:52:00.000Z');
    seed([baseItem(1, { state: 'running', worktreePath: wt('job-1'), notifyThread: 'thread-1' })]);
    runQueue(home, {
      run: noAgents(), cmd: 'orca-ide', now: () => t0, log: (line) => logs.push(line),
      notify: () => {
        writeLock(`${process.pid}\n`);
        return { ok: false, error: 'boom' };
      },
    });
    // Nothing was recorded, and the log never pretends otherwise.
    expect(loadTodos(home).items[0].notifyAttempts).toBeUndefined();
    const unrecorded = logs.find((line) => line.includes('could not record the notify failure'));
    expect(unrecorded).toBeDefined();
    expect(unrecorded).toContain('the next pass tries again');
  });

  it('stops retrying a permanent failure at defaults.notify.maxAttempts', () => {
    const t0 = Date.parse('2026-12-04T00:53:00.000Z');
    seed(
      [baseItem(1, { state: 'running', worktreePath: wt('job-1'), notifyThread: 'thread-1' })],
      2,
      { agent: 'pi', model: 'litellm/default', effort: null, notify: { maxAttempts: 2 } },
    );
    let calls = 0;
    const notify = (): { ok: false; error: string } => {
      calls++;
      return { ok: false, error: 'send_id must be 16-80 letters, digits, - or _' };
    };
    const pass = (): void => {
      runQueue(home, { run: noAgents(), cmd: 'orca-ide', now: () => t0, notify, log: (line) => logs.push(line) });
    };
    pass();
    expect(loadTodos(home).items[0].notifyAttempts).toBe(1);
    expect(loadTodos(home).items[0].notifyGaveUp).toBeUndefined();
    pass();
    const item = loadTodos(home).items[0];
    expect(item.notifyAttempts).toBe(2);
    expect(item.notifyGaveUp).toBe('2026-12-04T00:53:00.000Z');
    expect(item.notified).toBeUndefined();
    expect(logs.some((line) => line.includes('gave up after 2 attempt(s)'))).toBe(true);
    // A gave-up event is not pending, so the chat CLI is not called a third time.
    expect(pendingNotifications(loadTodos(home))).toEqual([]);
    pass();
    expect(calls).toBe(2);
    expect(loadTodos(home).items[0].notifyAttempts).toBe(2);
  });

  it('keeps each item id in the one message that covers a shared thread', () => {
    seed([
      baseItem(1, { state: 'done', notifyThread: 'thread-1', branch: 'b/1', worktreePath: wt('job-1') }),
      baseItem(2, { state: 'failed', error: 'boom', notifyThread: 'thread-1' }),
    ]);
    const { sent, notify } = recorder();
    runQueue(home, { run: noAgents(), cmd: 'orca-ide', notify, log: (line) => logs.push(line) });
    expect(sent).toHaveLength(1);
    const lines = sent[0].text.split('\n');
    expect(lines[0]).toContain('[intec todo] #1 done');
    expect(lines[1]).toBe('#2 failed: boom');
    expect(lines.join('\n')).not.toContain('[intec todo] #2');
    expect(loadTodos(home).items.map((i) => i.notified)).toEqual([['done#0'], ['failed#0']]);
  });

  it('round-trips notifyGaveUp and reads the retry cap with a safe default', () => {
    seed([baseItem(1, {
      state: 'done', notifyThread: 'thread-1', notifyGaveUp: '2026-12-04T00:59:00.000Z',
      notifyAttempts: 3, notifyError: 'boom',
    })]);
    expect(fs.readFileSync(todosPath(home), 'utf-8')).toContain('notifyGaveUp: 2026-12-04T00:59:00.000Z');
    expect(loadTodos(home).items[0].notifyGaveUp).toBe('2026-12-04T00:59:00.000Z');
    expect(resolveNotifyMaxAttempts(loadTodos(home))).toBe(3);
    expect(pendingNotifications(loadTodos(home))).toEqual([]);
  });

  it('rejects a notify.maxAttempts outside 1..10', () => {
    const queueDefaults = (maxAttempts: number): TodoDefaults => (
      { agent: 'pi', model: null, effort: null, notify: { maxAttempts } }
    );
    expect(resolveNotifyMaxAttempts({ defaults: queueDefaults(4) })).toBe(4);
    for (const bad of [0, 11, 2.5]) {
      seed([baseItem(1)], 2, queueDefaults(bad));
      expect(() => loadTodos(home)).toThrow(/maxAttempts must be an integer 1\.\.10/);
    }
  });

  it('prints the notify state, the last error and the give-up mark in todo show', () => {
    seed([baseItem(1, {
      state: 'failed', error: 'boom', notifyThread: 'thread-1',
      notifyError: 'send_id must be 16-80 letters, digits, - or _',
      notifyAttempts: 3,
      notifyGaveUp: '2026-12-04T00:59:00.000Z',
    })]);
    const text = todoShowLines(loadTodos(home).items[0], loadTodos(home)).join('\n');
    expect(text).toContain('notify  thread thread-1 · 3/3 lần thử');
    expect(text).toContain('lỗi cuối: send_id must be 16-80 letters, digits, - or _');
    expect(text).toContain('đã bỏ báo chat 2026-12-04T00:59:00.000Z');
  });

  it('marks a gave-up report as bỏ in the list table and list --json', () => {
    seed([baseItem(1, {
      state: 'done', notifyThread: 'thread-1', notifyError: 'boom', notifyAttempts: 3,
      notifyGaveUp: '2026-12-04T00:59:00.000Z',
    })]);
    const out: string[] = [];
    const original = console.log;
    console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
    try {
      todoCommand(home, { json: true }, ['list']);
      todoCommand(home, {}, ['list']);
    } finally {
      console.log = original;
    }
    const json = JSON.parse(out[0]);
    expect(json.items[0]).toMatchObject({
      notifyAttempts: 3, notifyGaveUp: '2026-12-04T00:59:00.000Z',
    });
    expect(out.join('\n')).toContain('bỏ');
  });

  const footerOf = (text: string): string => text.split('\n').at(-1) ?? '';

  it('renders the built-in one-line prompt by default and keeps its exact wording', () => {
    seed([baseItem(1, { state: 'done', branch: 'feat/x', notifyThread: 'thread-1' })]);
    const text = buildNotificationText(pendingNotifications(loadTodos(home)));
    expect(DEFAULT_NOTIFY_PROMPT).toBe('→ Nếu event là done/review-agreed và bạn là master phụ trách: kiểm handoff, push, tạo PR base dev gửi PO duyệt; KHÔNG approve/merge. Nếu failed/ask/review-blocked: dừng, không push, báo PO ngắn gọn. Bot khác: bỏ qua.');
    expect(DEFAULT_NOTIFY_PROMPT).not.toContain('\n');
    expect(text).toBe(`[intec todo] #1 done · be · branch feat/x\n${DEFAULT_NOTIFY_PROMPT}`);
  });

  it('falls back to the default when notifyPrompt is absent, null, empty or blank', () => {
    const base: TodoDefaults = { agent: 'pi', model: null, effort: null };
    expect(resolveNotifyPrompt({})).toBe(DEFAULT_NOTIFY_PROMPT);
    expect(resolveNotifyPrompt({ defaults: base })).toBe(DEFAULT_NOTIFY_PROMPT);
    expect(resolveNotifyPrompt({ defaults: { ...base, notifyPrompt: null } })).toBe(DEFAULT_NOTIFY_PROMPT);
    expect(resolveNotifyPrompt({ defaults: { ...base, notifyPrompt: '' } })).toBe(DEFAULT_NOTIFY_PROMPT);
    expect(resolveNotifyPrompt({ defaults: { ...base, notifyPrompt: '  \n  ' } })).toBe(DEFAULT_NOTIFY_PROMPT);
    seed([baseItem(1, { state: 'done', notifyThread: 'thread-1' })], 2, { ...base, notifyPrompt: '   ' });
    const queue = loadTodos(home);
    expect(queue.defaults?.notifyPrompt).toBeUndefined();
    expect(footerOf(buildNotificationText(pendingNotifications(queue), resolveNotifyPrompt(queue)))).toBe(DEFAULT_NOTIFY_PROMPT);
  });

  it('renders a custom prompt and collapses a multiline value to one line', () => {
    seed([baseItem(1, { state: 'done', notifyThread: 'thread-1' })], 2, {
      agent: 'pi', model: 'litellm/m', effort: null,
      notifyPrompt: 'dòng một\n  dòng hai\r\n\tdòng ba  ',
    });
    const queue = loadTodos(home);
    expect(queue.defaults?.notifyPrompt).toBe('dòng một dòng hai dòng ba');
    const events = pendingNotifications(queue);
    expect(footerOf(buildNotificationText(events, resolveNotifyPrompt(queue)))).toBe('dòng một dòng hai dòng ba');
    expect(footerOf(buildNotificationText(events, 'a\nb'))).toBe('a b');
  });

  it('rejects a non-string notifyPrompt in the queue file, a settings patch and the resolver', () => {
    fs.writeFileSync(todosPath(home), 'version: 1\nmaxParallel: 2\ndefaults:\n  agent: pi\n  model: null\n  effort: null\n  notifyPrompt: 123\nitems: []\n');
    expect(() => loadTodos(home)).toThrow(/defaults\.notifyPrompt must be a string/);
    seed([baseItem(1)]);
    expect(() => updateQueueSettings(home, { defaults: { notifyPrompt: 123 as unknown as string } }))
      .toThrow(/defaults\.notifyPrompt must be a string/);
    expect(() => resolveNotifyPrompt({ defaults: { agent: 'pi', model: null, effort: null, notifyPrompt: 123 as unknown as string } }))
      .toThrow(/defaults\.notifyPrompt must be a string/);
  });

  it('renders known placeholders in one pass, keeps unknown tokens literal and empties blank fields', () => {
    seed([baseItem(1, {
      state: 'done', name: 'job-one', branch: 'feat/{event}', worktreePath: wt('job-1'), notifyThread: 'thread-1',
    })]);
    const events = pendingNotifications(loadTodos(home));
    const text = buildNotificationText(events, '{ids}|{count}|{event}|{state}|{project}|{name}|{branch}|{worktree}|{thread}|{bogus}|{question}');
    expect(text).toBe(`[intec todo] ${events[0].line}\n#1|1|done|done|be|job-one|feat/{event}|${wt('job-1')}|thread-1|{bogus}|{question}`);
    // A value carrying a placeholder-shaped token is inserted literally, never re-scanned.
    expect(footerOf(buildNotificationText(events, '[{branch}]'))).toBe('[feat/{event}]');
    seed([baseItem(2, { state: 'done', notifyThread: 'thread-1' })]);
    expect(footerOf(buildNotificationText(pendingNotifications(loadTodos(home)), 'a{branch}b{worktree}c'))).toBe('abc');
  });

  it('merges three events into one message with one footer and joined placeholders', () => {
    seed([
      baseItem(1, { state: 'done', branch: 'feat/one', notifyThread: 'thread-1' }),
      baseItem(2, { state: 'failed', error: 'boom', notifyThread: 'thread-1' }),
      baseItem(3, { state: 'running', needsInput: true, question: 'Postgres hay SQLite?', branch: 'feat/three', notifyThread: 'thread-1' }),
    ]);
    const events = pendingNotifications(loadTodos(home));
    expect(events).toHaveLength(3);
    const text = buildNotificationText(events, 'IDS={ids} COUNT={count} EVENTS={event} BR={branch} TH={thread}');
    const lines = text.split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[3]).toBe('IDS=#1,#2,#3 COUNT=3 EVENTS=done, failed, ask BR=feat/one, feat/three TH=thread-1');
    expect(text.split('IDS=').length - 1).toBe(1);
  });

  it('renders review-blocked, never done, for a done todo whose review blocked', () => {
    seed([baseItem(1, {
      state: 'done', branch: 'feat/x', notifyThread: 'thread-1', reviewConfig: { enabled: true },
      review: { state: 'blocked', round: 2, attempt: 1, messages: [], error: 'chưa đạt' },
    })]);
    let events = pendingNotifications(loadTodos(home));
    expect(events.map((e) => e.key)).toEqual(['review-blocked#1']);
    expect(footerOf(buildNotificationText(events, '{event}/{state}'))).toBe('review-blocked/review-blocked');
    seed([baseItem(1, {
      state: 'done', branch: 'feat/x', notifyThread: 'thread-1', reviewConfig: { enabled: true },
      review: { state: 'agreed', round: 1, attempt: 1, messages: [] },
    })]);
    events = pendingNotifications(loadTodos(home));
    expect(footerOf(buildNotificationText(events, '{event}/{state}'))).toBe('review-agreed/review-agreed');
  });

  it('caps the rendered footer at 1500 chars without cutting a placeholder or dropping the clause', () => {
    seed([baseItem(1, { state: 'done', notifyThread: 'thread-1' })]);
    const events = pendingNotifications(loadTodos(home));
    const long = footerOf(buildNotificationText(events, 'x'.repeat(3000)));
    expect(long.length).toBeLessThanOrEqual(NOTIFY_PROMPT_MAX_CHARS);
    expect(long.endsWith('…')).toBe(true);
    expect(footerOf(buildNotificationText(events, `${'a'.repeat(1495)}{unknown}${'b'.repeat(100)}`)))
      .toBe(`${'a'.repeat(1495)}…`);
    const clause = footerOf(buildNotificationText(events, `${'x'.repeat(3000)} KHÔNG approve/merge.`));
    expect(clause.length).toBeLessThanOrEqual(NOTIFY_PROMPT_MAX_CHARS);
    expect(clause).toContain('KHÔNG approve/merge');
    expect(footerOf(buildNotificationText(events))).toContain('KHÔNG approve/merge');
  });

  it('keeps the send id when notifyPrompt changes, and clearing it resets to the default', () => {
    seed([baseItem(1, { state: 'done', notifyThread: 'thread-1' })]);
    const before = notificationSendId(pendingNotifications(loadTodos(home)));
    updateQueueSettings(home, { defaults: { notifyPrompt: 'Custom {event}' } });
    expect(loadTodos(home).defaults?.notifyPrompt).toBe('Custom {event}');
    expect(notificationSendId(pendingNotifications(loadTodos(home)))).toBe(before);
    updateQueueSettings(home, { defaults: { notifyPrompt: '  ' } });
    expect(loadTodos(home).defaults?.notifyPrompt).toBeUndefined();
    expect(resolveNotifyPrompt(loadTodos(home))).toBe(DEFAULT_NOTIFY_PROMPT);
    updateQueueSettings(home, { defaults: { notifyPrompt: 'Custom' } });
    updateQueueSettings(home, { defaults: { notifyPrompt: null } });
    expect(loadTodos(home).defaults?.notifyPrompt).toBeUndefined();
  });

  it('sends identical bytes on retry even after notifyPrompt changes', () => {
    seed([baseItem(1, {
      state: 'running', worktreePath: wt('job-1'), branch: 'feat/x', notifyThread: 'thread-1',
    })]);
    const texts: string[] = [];
    runQueue(home, {
      run: noAgents(), cmd: 'orca-ide', log: (line) => logs.push(line),
      notify: (_thread, text) => { texts.push(text); return { ok: false, error: 'boom' } as const; },
    });
    updateQueueSettings(home, { defaults: { notifyPrompt: 'CHANGED {event}' } });
    const { sent, notify } = recorder();
    runQueue(home, { run: noAgents(), cmd: 'orca-ide', notify });
    expect(texts).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toBe(texts[0]);
    expect(sent[0].text.endsWith(DEFAULT_NOTIFY_PROMPT)).toBe(true);
  });

  it('loads an old queue file without notifyPrompt and writes it back without the key', () => {
    const file = todosPath(home);
    fs.writeFileSync(file, 'version: 1\nmaxParallel: 2\ndefaults:\n  agent: pi\n  model: litellm/m\n  effort: null\nitems: []\n');
    const queue = loadTodos(home);
    expect(queue.defaults).toEqual({ agent: 'pi', model: 'litellm/m', effort: null });
    saveTodos(home, queue);
    expect(fs.readFileSync(file, 'utf-8')).not.toContain('notifyPrompt');
    expect(loadTodos(home).defaults).toEqual({ agent: 'pi', model: 'litellm/m', effort: null });
  });
});

describe('queue document', () => {  it('writes maxParallel and keeps it on later saves', () => {
    const queue: TodoQueue = { version: 1, maxParallel: 3, items: [baseItem(1)] };
    saveTodos(home, queue);
    expect(YAML.parse(fs.readFileSync(todosPath(home), 'utf-8')).maxParallel).toBe(3);
    loadTodos(home).items[0].state = 'done';
    const after = loadTodos(home);
    saveTodos(home, after);
    expect(loadTodos(home).maxParallel).toBe(3);
  });
});

describe('review config', () => {
  it('round-trips review and reviewConfig, and writes neither when they are absent', () => {
    seed([baseItem(1)]);
    expect(fs.readFileSync(todosPath(home), 'utf-8')).not.toContain('review');

    const queue = loadTodos(home);
    queue.items[0].reviewConfig = { enabled: true, rounds: 3, agent: 'pi' };
    queue.items[0].reviewOrcaSessionId = 's-rev';
    queue.items[0].review = {
      state: 'agreed',
      round: 2,
      messages: [
        { at: '2026-12-03T02:12:00.000Z', from: 'reviewer', kind: 'findings', text: 'thiếu test', blocking: 2 },
        { at: '2026-12-03T02:20:00.000Z', from: 'main', kind: 'fix', text: 'đã thêm test' },
        { at: '2026-12-03T02:28:00.000Z', from: 'reviewer', kind: 'verdict', text: 'pass' },
      ],
    };
    saveTodos(home, queue);

    const reloaded = loadTodos(home).items[0];
    expect(reloaded.reviewConfig).toEqual({ enabled: true, rounds: 3, agent: 'pi' });
    expect(reloaded.reviewOrcaSessionId).toBe('s-rev');
    expect(reloaded.review?.state).toBe('agreed');
    expect(reloaded.review?.round).toBe(2);
    expect(reloaded.review?.messages).toEqual(queue.items[0].review?.messages);
  });

  it('keeps the optional lastSeenAt mark and never requires it', () => {
    seed([baseItem(1)]);
    // A queue written before the mark existed still loads; nothing is invented for it.
    expect(loadTodos(home).items[0].review).toBeUndefined();
    const queue = loadTodos(home);
    queue.items[0].review = {
      state: 'running', round: 1, attempt: 2, messages: [],
      lastSeenAt: '2026-12-07T10:00:05.000Z',
    };
    saveTodos(home, queue);
    expect(loadTodos(home).items[0].review?.lastSeenAt).toBe('2026-12-07T10:00:05.000Z');
    const written = YAML.parse(fs.readFileSync(todosPath(home), 'utf-8')) as {
      items: { review: { state: string; lastSeenAt: string } }[];
    };
    expect(written.items[0].review.state).toBe('running');
    expect(written.items[0].review.lastSeenAt).toBe('2026-12-07T10:00:05.000Z');
  });

  it('loads a queue written before review existed and adds no empty review field', () => {
    fs.mkdirSync(path.dirname(todosPath(home)), { recursive: true });
    fs.writeFileSync(todosPath(home), YAML.stringify({
      version: 1,
      maxParallel: 2,
      items: [{
        id: 1, projects: ['be'], agent: 'pi', model: 'litellm/m', effort: null, name: 'job-1',
        brief: 'Objective: job 1', after: [], state: 'done', createdAt: '2026-11-30T00:00:00.000Z',
        worktreePath: '/w/1', orcaSessionId: 's-1', operationId: null, branch: 'b1', error: null,
      }],
    }));
    const queue = loadTodos(home);
    expect(queue.items[0].review).toBeUndefined();
    expect(queue.items[0].reviewConfig).toBeUndefined();
    saveTodos(home, queue);
    const text = fs.readFileSync(todosPath(home), 'utf-8');
    expect(text).not.toContain('review');
  });

  it('rejects a round count outside 1..10 without writing the queue', () => {
    seed([baseItem(1)]);
    expect(() => addTodo(home, { projects: ['be'], brief: 'Objective: x', review: { enabled: true, rounds: 11 } }))
      .toThrow(/--review-rounds must be an integer between 1 and 10/);
    expect(loadTodos(home).items).toHaveLength(1);
    expect(() => updateQueueSettings(home, { defaults: { review: { rounds: 0 } } }))
      .toThrow(/review.rounds must be an integer between 1 and 10/);
    expect(loadTodos(home).defaults?.review).toBeUndefined();

    const briefFile = path.join(home, 'brief.md');
    fs.writeFileSync(briefFile, 'Objective: cli review\n');
    const parsed = parseArgs(['todo', 'add', '--brief-file', briefFile, '--project', 'be', '--review-rounds', 'eleven']);
    expect(() => todoCommand(home, parsed.flags, parsed.positional))
      .toThrow(/--review-rounds must be an integer between 1 and 10, got "eleven"/);
    expect(loadTodos(home).items).toHaveLength(1);
  });

  it('stores only the review flags the caller passed, and --review=off disables a default', () => {
    const parsed = parseArgs(['todo', 'add', '--review', '--review-rounds', '3', '--review-agent', 'pi']);
    const file = path.join(home, 'brief.md');
    fs.writeFileSync(file, 'Objective: review flags\n');
    parsed.flags['brief-file'] = file;
    parsed.flags.project = 'be';
    todoCommand(home, parsed.flags, ['add']);
    expect(loadTodos(home).items[0].reviewConfig).toEqual({ enabled: true, rounds: 3, agent: 'pi' });

    const noEnabled = parseArgs(['todo', 'add', '--review-rounds', '2']);
    noEnabled.flags['brief-file'] = file;
    noEnabled.flags.project = 'be';
    todoCommand(home, noEnabled.flags, ['add']);
    expect(loadTodos(home).items[1].reviewConfig).toEqual({ rounds: 2 });

    const off = parseArgs(['todo', 'add', '--review=off']);
    off.flags['brief-file'] = file;
    off.flags.project = 'be';
    todoCommand(home, off.flags, ['add']);
    expect(loadTodos(home).items[2].reviewConfig).toEqual({ enabled: false });
  });

  it('reads a per-turn ceiling from the queue, defaults to 1800s and rejects a value out of 60..7200', () => {
    seed([baseItem(1)]);
    expect(resolveTurnTimeoutSeconds(loadTodos(home).items[0], loadTodos(home))).toBe(1800);

    updateQueueSettings(home, { defaults: { review: { turnTimeoutSeconds: 60 } } });
    expect(resolveTurnTimeoutSeconds(loadTodos(home).items[0], loadTodos(home))).toBe(60);
    updateQueueSettings(home, { defaults: { review: { turnTimeoutSeconds: 7200 } } });
    expect(resolveTurnTimeoutSeconds(loadTodos(home).items[0], loadTodos(home))).toBe(7200);
    expect(loadTodos(home).defaults?.review?.turnTimeoutSeconds).toBe(7200);
    // A per-todo value wins over the queue default; the queue value survives a partial patch.
    expect(resolveTurnTimeoutSeconds({ ...loadTodos(home).items[0], reviewConfig: { turnTimeoutSeconds: 900 } }, loadTodos(home)))
      .toBe(900);
    updateQueueSettings(home, { defaults: { review: { rounds: 2 } }, maxParallel: 3 });
    expect(loadTodos(home).defaults?.review?.turnTimeoutSeconds).toBe(7200);

    expect(() => updateQueueSettings(home, { defaults: { review: { turnTimeoutSeconds: 59 } } }))
      .toThrow(/review.turnTimeoutSeconds must be an integer number of seconds between 60 and 7200/);
    expect(() => updateQueueSettings(home, { defaults: { review: { turnTimeoutSeconds: 7201 } } }))
      .toThrow(/between 60 and 7200/);
    // Loading rejects a hand-edited value too, instead of silently running with the default.
    fs.mkdirSync(path.dirname(todosPath(home)), { recursive: true });
    fs.writeFileSync(todosPath(home), YAML.stringify({
      version: 1, maxParallel: 2, defaults: { agent: 'pi', review: { turnTimeoutSeconds: 30 } }, items: [],
    }));
    expect(() => loadTodos(home)).toThrow(/turnTimeoutSeconds must be an integer number of seconds between 60 and 7200/);
    fs.writeFileSync(todosPath(home), YAML.stringify({
      version: 1, maxParallel: 2, defaults: { agent: 'pi', review: { turnTimeoutSeconds: 'abc' } }, items: [],
    }));
    expect(() => loadTodos(home)).toThrow(/turnTimeoutSeconds/);
  });

  it('lets --review-timeout override the stored ceiling for one run', () => {
    seed([baseItem(1, { state: 'done', worktreePath: '/w/job-1' })]);
    const parsed = parseArgs(['todo', 'review', '1', '--review-timeout', '59']);
    expect(() => todoCommand(home, parsed.flags, parsed.positional))
      .toThrow(/--review-timeout must be an integer number of seconds between 60 and 7200, got "59"/);
    const other = parseArgs(['todo', 'review', '1', '--review-timeout', '7201']);
    expect(() => todoCommand(home, other.flags, other.positional)).toThrow(/between 60 and 7200/);
  });

  it('resolves the runner from project/defaults and never from the todo snapshot', () => {
    seed([baseItem(1, {
      model: 'litellm/item', effort: 'low', reviewConfig: { rounds: 2 },
    })], 2, {
      agent: 'pi',
      model: 'litellm/default',
      effort: 'high',
      review: { enabled: true, rounds: 3, agent: 'pi', model: 'litellm/shared', effort: 'medium' },
    });
    const queue = loadTodos(home);
    const item = queue.items[0];
    // The stored item.model/effort are a run trace, not a source of truth any more.
    expect(resolveRunner(null, item, queue)).toEqual({ agent: 'pi', model: 'litellm/default', effort: 'high' });
    expect(resolveReview(item, queue)).toEqual({
      enabled: true, rounds: 2, agent: 'pi', model: 'litellm/shared', effort: 'medium',
    });
    // Legacy per-todo reviewer fields are ignored, so the shared config still wins.
    const own = { ...item, reviewConfig: { enabled: false, agent: 'claude', model: 'litellm/own', effort: 'max' } };
    expect(resolveReview(own, queue)).toEqual({
      enabled: false, rounds: 3, agent: 'pi', model: 'litellm/shared', effort: 'medium',
    });
    // With no defaults at all, the old item snapshot must not resurrect a model.
    expect(resolveReview({ ...item, reviewConfig: undefined }, { defaults: undefined })).toMatchObject({
      enabled: false, rounds: 4, agent: 'pi', model: null, effort: null,
    });
  });

  it('lets a project runner/review block win over the queue defaults, then falls back', () => {
    const registry = {
      version: 1 as const,
      sessions: [{
        name: 'be',
        cwd: repoDir,
        role: 'dev',
        runner: { model: 'litellm/project-runner', effort: 'low' },
        review: { model: 'litellm/project-review' },
      }],
    };
    seed([baseItem(1, { reviewConfig: { enabled: true } })], 2, {
      agent: 'pi', model: 'litellm/default', effort: 'high', review: { model: 'litellm/shared' },
    });
    const queue = loadTodos(home);
    expect(resolveRunner(registry, queue.items[0], queue)).toEqual({
      agent: 'pi', model: 'litellm/project-runner', effort: 'low',
    });
    expect(resolveReview(queue.items[0], queue, registry)).toMatchObject({
      model: 'litellm/project-review', effort: 'low',
    });
    // A project that pins only the runner still reviews with that runner's model.
    const runnerOnly = {
      version: 1 as const,
      sessions: [{ name: 'be', cwd: repoDir, role: 'dev', runner: { model: 'litellm/only-runner' } }],
    };
    expect(resolveReviewer(runnerOnly, queue.items[0], { defaults: undefined })).toMatchObject({
      model: 'litellm/only-runner',
    });
  });
});

describe('review start detached', () => {
  const wt = (): string => worktreeFor('job-1');
  const done = (overrides: Partial<TodoItem> = {}): TodoItem => baseItem(1, {
    state: 'done',
    worktreePath: wt(),
    branch: 'feat/job-1',
    orcaSessionId: 's-main',
    ...overrides,
  });
  const seedReview = (items: TodoItem[]): void => seed(
    items,
    2,
    { agent: 'pi', model: 'litellm/m', effort: null, review: { enabled: true } },
  );

  it('claims the attempt under the queue lock and starts the child detached', () => {
    seedReview([done()]);
    const spawned: { id: number; attempt: number; logPath: string; timeout?: number }[] = [];
    const started = startReviewAttempt(home, 1, {
      cmd: 'orca-ide',
      log: (line) => logs.push(line),
      reviewTimeoutMs: 90_000,
      spawnReview: (job, extra) => {
        spawned.push({ id: job.id, attempt: job.attempt, logPath: job.logPath, timeout: extra?.reviewTimeoutMs });
        return { pid: 4242 };
      },
    });
    expect(spawned).toEqual([{ id: 1, attempt: 1, logPath: reviewLogPath(home, 1, 1), timeout: 90_000 }]);
    expect(started.pid).toBe(4242);
    const review = loadTodos(home).items[0].review;
    expect(review?.state).toBe('queued');
    expect(review?.attempt).toBe(1);
    expect(review?.pid).toBe(4242);
    expect(review?.logPath).toBe(reviewLogPath(home, 1, 1));
    expect(review?.startedAt).toBeDefined();
    expect(logs.join('\n')).toContain('chạy nền (pid 4242');
  });

  it('tells the child which id, attempt, ceiling and home to use', () => {
    const args = reviewChildArgs('/cli.js', { id: 3, attempt: 2, logPath: '/log', home }, { reviewTimeoutMs: 90_000 });
    expect(args).toEqual([
      '/cli.js', 'todo', 'review', '3', '--attempt', '2', '--wait', '--review-timeout', '90', '--home', home,
    ]);
    // No ceiling means no flag at all: the child resolves it from the queue as usual.
    expect(reviewChildArgs('/cli.js', { id: 3, attempt: 1, logPath: '/log', home })).toEqual([
      '/cli.js', 'todo', 'review', '3', '--attempt', '1', '--wait', '--home', home,
    ]);
  });

  it('runs the child argv in place instead of spawning another child', () => {
    seedReview([done()]);
    const args = reviewChildArgs('/cli.js', { id: 1, attempt: 1, logPath: reviewLogPath(home, 1, 1), home });
    // The child is this same CLI: without `--wait` it would claim and spawn again, forever.
    expect(args).toContain('--wait');
    const parsed = parseArgs(args.slice(1));
    expect(parsed.cmd).toBe('todo');
    // No Orca in this fixture: a foreground review fails fast instead of starting a process.
    process.env.ORCA_CLI_COMMAND = 'orca-missing-for-test';
    const out: string[] = [];
    const original = console.log;
    console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
    try {
      expect(() => todoCommand(home, parsed.flags, parsed.positional)).toThrow(/review blocked/);
    } finally {
      console.log = original;
    }
    const review = loadTodos(home).items[0].review;
    expect(review?.state).toBe('blocked');
    expect(review?.pid).toBeUndefined();
  });

  it('refuses before spawning when the todo cannot be reviewed', () => {
    seedReview([done({ worktreePath: null })]);
    let spawned = 0;
    expect(() => startReviewAttempt(home, 1, {
      log: (line) => logs.push(line),
      spawnReview: () => { spawned += 1; return { pid: 1 }; },
    })).toThrow(/no worktree to review/);
    expect(spawned).toBe(0);
  });

  it('blocks the attempt with the real reason when the child cannot start', () => {
    seedReview([done()]);
    const started = startReviewAttempt(home, 1, {
      log: (line) => logs.push(line),
      spawnReview: () => ({ pid: null, error: 'spawn EACCES' }),
    });
    expect(started.pid).toBeNull();
    const review = loadTodos(home).items[0].review;
    // Never left at `queued`: a person can see the failure and retry it.
    expect(review?.state).toBe('blocked');
    expect(review?.error).toContain('spawn EACCES');
    expect(review?.pid).toBeUndefined();
  });

  it('opens the next attempt when the previous one is settled', () => {
    seedReview([done({ review: { state: 'blocked', round: 2, attempt: 2, messages: [], error: 'round limit' } })]);
    const spawned: number[] = [];
    startReviewAttempt(home, 1, {
      log: (line) => logs.push(line),
      spawnReview: (job) => { spawned.push(job.attempt); return { pid: 99 }; },
    });
    expect(spawned).toEqual([3]);
    const review = loadTodos(home).items[0].review;
    expect(review?.attempt).toBe(3);
    expect(review?.state).toBe('queued');
    expect(review?.round).toBe(0);
    expect(review?.error).toBeUndefined();
  });

  it('keeps the foreground review behind --wait', () => {
    // A todo without a worktree fails inside reviewTodo itself, before any Orca call.
    seedReview([done({ worktreePath: null })]);
    expect(() => todoCommand(home, { wait: true }, ['review', '1'])).toThrow(/review blocked/);
    const review = loadTodos(home).items[0].review;
    expect(review?.state).toBe('blocked');
    expect(review?.error).toContain('worktree');
    expect(review?.pid).toBeUndefined();
  });
});

describe('review conversation', () => {
  const wt = (): string => worktreeFor('job-1');
  /** The reviewer model now comes from defaults/project config, never from the todo's snapshot. */
  const seedReview = (items: TodoItem[], review: ReviewConfig = {}, maxParallel = 2): void => seed(
    items,
    maxParallel,
    { agent: 'pi', model: 'litellm/m', effort: null, review: { agent: 'pi', ...review } },
  );
  const finished = (overrides: Partial<TodoItem> = {}): TodoItem => baseItem(1, {
    state: 'done',
    worktreePath: wt(),
    branch: 'feat/job-1',
    orcaSessionId: 's-main',
    model: 'litellm/m',
    ...overrides,
  });
  const findings = (blocking: number, text = 'thiếu test cho send-id'): string => `<intec-mail kind="findings" blocking="${blocking}">\n${text}\n</intec-mail>`;
  const verdict = (pass: boolean): string => `<intec-mail kind="verdict">\n${pass ? 'pass' : 'fail'}: còn 1 điểm\n</intec-mail>`;
  const fix = (text = 'đã thêm test'): string => `<intec-mail kind="fix">\n${text}\n</intec-mail>`;
  const answer = (text = 'đồng ý'): string => `<intec-mail kind="answer">\n${text}\n</intec-mail>`;

  interface ReviewFake {
    run: OrcaRun;
    sends: string[][];
    launches: string[][];
    reads: string[][];
    /** Handles closed by the review, in order. */
    closes: string[];
  }

  interface ReviewFakeOptions {
    replies?: Record<string, string[]>;
    transcripts?: Record<string, string>;
    transcriptStates?: string[];
    failSend?: string | null;
    /** Seed a reviewer terminal left open by an earlier run, so the review reuses it. */
    storedReviewer?: boolean;
    /** Extra live terminals in the same worktree, e.g. reviewers of earlier attempts. */
    extraTerminals?: string[];
    /** Make `terminal close` fail, so a review has to go on with a terminal still open. */
    failClose?: string | null;
  }

  function reviewOrca(options: ReviewFakeOptions = {}): ReviewFake {
    const sends: string[][] = [];
    const launches: string[][] = [];
    const reads: string[][] = [];
    const closes: string[] = [];
    const queue = new Map(Object.entries(options.replies ?? {}).map(([key, value]) => [key, [...value]]));
    const states = [...(options.transcriptStates ?? [])];
    const current: Record<string, string> = {};
    const terminals: { handle: string; connected: boolean; writable: boolean; agentIdentity: string | null }[] = [
      { handle: 'term-main', connected: true, writable: true, agentIdentity: 'pi' },
      ...(options.storedReviewer ? [{ handle: 'term-rev', connected: true, writable: true, agentIdentity: 'pi' }] : []),
      ...(options.extraTerminals ?? []).map((handle) => ({
        handle, connected: true, writable: true, agentIdentity: 'pi' as string | null,
      })),
    ];
    const next = (handle: string): string => {
      const queued = queue.get(handle)?.shift() ?? '';
      current[handle] = queued;
      return queued;
    };
    let nonce = '';
    const run: OrcaRun = (_cmd, args) => {
      if (args[0] === 'repo' && args[1] === 'list') {
        return JSON.stringify({ ok: true, result: { repos: [{ id: 'repo-be', path: repoDir }] } });
      }
      if (args[0] === 'agent' && args[1] === 'list') {
        return JSON.stringify({ ok: true, result: { agents: [] } });
      }
      if (args[0] === 'terminal' && args[1] === 'list') {
        return JSON.stringify({ ok: true, result: { terminals } });
      }
      if (args[0] === 'terminal' && args[1] === 'close') {
        if (options.failClose) throw new Error(options.failClose);
        const handle = args[args.indexOf('--terminal') + 1];
        closes.push(handle);
        const at = terminals.findIndex((terminal) => terminal.handle === handle);
        if (at >= 0) terminals.splice(at, 1);
        return JSON.stringify({ ok: true, result: {} });
      }
      if (args[0] === 'terminal' && args[1] === 'send') {
        if (options.failSend) throw new Error(options.failSend);
        sends.push(args);
        nonce = askedNonce(args[args.indexOf('--text') + 1]) || nonce;
        next(args[args.indexOf('--terminal') + 1]);
        return JSON.stringify({ ok: true, result: {} });
      }
      if (args[0] === 'terminal' && args[1] === 'read') {
        reads.push(args);
        const handle = args[args.indexOf('--terminal') + 1];
        const tail = withNonce(current[handle] ?? '', nonce);
        return JSON.stringify({
          ok: true,
          result: {
            terminal: { handle, status: 'running', tail: tail.split('\n'), nextCursor: reads.length },
          },
        });
      }
      if (args[0] === 'agent' && args[1] === 'launch') {
        launches.push(args);
        nonce = askedNonce(args[args.indexOf('--prompt') + 1]) || nonce;
        if (!terminals.some((t) => t.handle === 'term-rev')) {
          terminals.push({ handle: 'term-rev', connected: true, writable: true, agentIdentity: 'pi' });
        }
        next('term-rev');
        return JSON.stringify({
          ok: true,
          result: {
            launch: {
              outcome: { kind: 'terminal', handle: 'term-rev', sessionId: 's-rev' },
              prompt: { outcome: 'handed-to-terminal' },
              receipt: { detail: 'started in a terminal' },
              operationId: 'op-rev',
            },
          },
        });
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        reads.push(args);
        const id = args[2];
        const text = options.transcripts?.[id];
        if (text === undefined) {
          return JSON.stringify({ ok: false, error: { code: 'agent_no_transcript', message: "Orca can't read pi transcripts" } });
        }
        const state = states.length ? states.shift() : 'done';
        return JSON.stringify({
          ok: true,
          result: { entries: [{ kind: 'message', role: 'assistant', text: withNonce(text, nonce) }], state },
        });
      }
      if (args[0] === 'worktree' && args[1] === 'create') {
        const name = created(args);
        const worktreePath = worktreeFor(name);
        return JSON.stringify({
          ok: true,
          result: {
            worktree: { id: `repo-be::${worktreePath}`, path: worktreePath, branch: `refs/heads/${name}` },
            launch: {
              outcome: { kind: 'terminal', handle: `term-${name}` },
              prompt: { outcome: 'handed-to-terminal' },
            },
          },
        });
      }
      throw new Error(`unexpected Orca call: ${args.join(' ')}`);
    };
    return { run, sends, launches, reads, closes };
  }

  /** A clock that only moves when the loop waits, so a missing reply times out instead of hanging. */
  function review(id = 1, options: { run: OrcaRun } = { run: reviewOrca().run }) {
    let clock = 0;
    return reviewTodo(home, id, {
      run: options.run,
      cmd: 'orca-ide',
      reviewSleep: (ms) => { clock += ms; },
      reviewPollMs: 10,
      reviewTimeoutMs: 1_000,
      now: () => clock,
      log: (line) => logs.push(line),
    });
  }

  it('launches the reviewer once and ends agreed after verdict pass plus the worker answer', () => {
    const orca = reviewOrca({
      replies: { 'term-rev': [findings(2), verdict(true)], 'term-main': [fix(), answer()] },
    });
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 4 } })]);
    const item = review(1, { run: orca.run });

    expect(orca.launches).toHaveLength(1);
    const launch = orca.launches[0];
    expect(launch.slice(0, 6)).toEqual(['agent', 'launch', '--agent', 'pi', '--worktree', `path:${wt()}`]);
    expect(launch[launch.indexOf('--surface') + 1]).toBe('terminal');
    expect(launch[launch.indexOf('--model') + 1]).toBe('litellm/m');
    const prompt = launch[launch.indexOf('--prompt') + 1];
    expect(prompt).toContain('git diff origin/dev...HEAD');
    expect(prompt).toContain('KHÔNG sửa');
    expect(prompt).toContain('<intec-mail');

    expect(item.review?.state).toBe('agreed');
    expect(item.reviewOrcaSessionId).toBe('s-rev');
    expect(item.review?.reviewerTerminal).toBe('term-rev');
    expect(item.review?.mainTerminal).toBe('term-main');
    expect(item.review?.messages.map((m) => `${m.from}:${m.kind}`)).toEqual([
      'reviewer:findings', 'main:fix', 'reviewer:verdict', 'main:answer',
    ]);
    expect(item.review?.messages[0].blocking).toBe(2);
    // findings -> worker, re-check -> reviewer, verdict confirmation -> worker
    expect(orca.sends.map((args) => args[args.indexOf('--terminal') + 1])).toEqual(['term-main', 'term-rev', 'term-main']);
    expect(orca.sends[0].join(' ')).toContain('thiếu test cho send-id');
  });

  it('stops blocked at the round limit instead of looping forever', () => {
    const orca = reviewOrca({ replies: { 'term-rev': [findings(1), findings(1)], 'term-main': [fix(), fix()] } });
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 2 } })]);
    expect(() => review(1, { run: orca.run })).toThrow(/review blocked — review did not agree within 2 round/);
    const item = loadTodos(home).items[0];
    expect(item.review?.state).toBe('blocked');
    expect(item.review?.round).toBe(2);
    expect(item.review?.messages.map((m) => m.from)).toEqual(['reviewer', 'main', 'reviewer', 'main']);
    expect(logs.join('\n')).toContain('review blocked');
  });

  it('records blocked with one line when a mail cannot be sent', () => {
    const orca = reviewOrca({
      replies: { 'term-rev': [findings(1)], 'term-main': [fix()] },
      failSend: 'terminal term-main is gone',
    });
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 2 } })]);
    expect(() => review(1, { run: orca.run })).toThrow(/review blocked/);
    const item = loadTodos(home).items[0];
    expect(item.review?.state).toBe('blocked');
    expect(item.review?.error).toContain('term-main is gone');
    expect(item.state).toBe('done');
  });

  it('reads the reviewer transcript when Orca can read it, and waits out a working turn', () => {
    const orca = reviewOrca({
      transcripts: { 's-rev': verdict(true) },
      transcriptStates: ['working', 'done'],
      replies: { 'term-main': [answer()] },
    });
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 2 } })], { agent: 'claude' });
    const item = review(1, { run: orca.run });
    const launch = orca.launches[0];
    expect(launch[launch.indexOf('--agent') + 1]).toBe('claude');
    expect(orca.reads.some((args) => args[0] === 'agent' && args[1] === 'read')).toBe(true);
    // The launch asked for the first findings itself, so only the ack is typed into a party.
    expect(item.review?.state).toBe('agreed');
    expect(item.review?.messages.map((m) => `${m.from}:${m.kind}`)).toEqual(['reviewer:verdict', 'main:answer']);
  });

  it('waits the configured ceiling instead of the hardcoded one when the queue names it', () => {
    const orca = reviewOrca();
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 1, turnTimeoutSeconds: 60 } })]);
    let clock = 0;
    expect(() => reviewTodo(home, 1, {
      run: orca.run, cmd: 'orca-ide', reviewSleep: (ms) => { clock += ms; }, reviewPollMs: 10,
      now: () => clock, log: (line) => logs.push(line),
    })).toThrow(/within 60s/);
    expect(clock).toBeGreaterThanOrEqual(60_000);
  });

  it('falls back to 1800s per turn when the queue names no ceiling', () => {
    const orca = reviewOrca();
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 1 } })]);
    let clock = 0;
    expect(() => reviewTodo(home, 1, {
      run: orca.run, cmd: 'orca-ide', reviewSleep: (ms) => { clock += ms; }, reviewPollMs: 10,
      now: () => clock, log: (line) => logs.push(line),
    })).toThrow(/within 1800s/);
  });

  it('refuses to review a running todo and needs a worktree to review', () => {
    const orca = reviewOrca();
    seedReview([baseItem(1, { state: 'running', worktreePath: wt(), reviewConfig: { enabled: true } })]);
    expect(() => review(1, { run: orca.run })).toThrow(/only a done todo|review starts after/);
    expect(orca.launches).toEqual([]);

    seedReview([finished({ worktreePath: null, reviewConfig: { enabled: true } })]);
    expect(() => review(1, { run: orca.run })).toThrow(/no worktree to review/);
    expect(loadTodos(home).items[0].review?.state).toBe('blocked');
    expect(orca.launches).toEqual([]);
  });

  it('parses only well-formed mail blocks and keeps the last one', () => {
    const text = [
      'noise <intec-mail kind="nope">x</intec-mail>',
      findings(2, 'first'),
      'more noise',
      verdict(true),
    ].join('\n');
    expect(parseMailBlocks(text)).toEqual([
      { kind: 'findings', text: 'first', blocking: 2 },
      { kind: 'verdict', text: 'pass: còn 1 điểm' },
    ]);
    expect(parseMailBlocks('nothing here')).toEqual([]);
  });

  it('still falls back to the terminal when orca agent read exits non-zero for a pi agent', () => {
    const orca = reviewOrca({ replies: { 'term-rev': [findings(2), verdict(true)], 'term-main': [fix(), answer()] } });
    const run: OrcaRun = (_cmd, args) => {
      if (args[0] === 'agent' && args[1] === 'read') {
        throw new Error('Command failed: orca-ide agent read\n{"ok":false,"error":{"code":"agent_no_transcript","message":"Orca can\'t read pi transcripts"}}');
      }
      return orca.run(_cmd, args);
    };
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 3 } })]);
    const item = review(1, { run });
    expect(orca.reads.some((args) => args[0] === 'agent' && args[1] === 'read')).toBe(false);
    expect(orca.reads.some((args) => args[0] === 'terminal' && args[1] === 'read')).toBe(true);
    expect(item.review?.state).toBe('agreed');
    expect(item.review?.messages.map((m) => `${m.from}:${m.kind}`)).toEqual([
      'reviewer:findings', 'main:fix', 'reviewer:verdict', 'main:answer',
    ]);
  });

  it('records the orca error code instead of the exit, for a real agent read failure', () => {
    const orca = reviewOrca();
    const run: OrcaRun = (_cmd, args) => {
      if (args[0] === 'agent' && args[1] === 'read') {
        return JSON.stringify({ ok: false, error: { code: 'agent_not_found', message: 'no such agent' } });
      }
      return orca.run(_cmd, args);
    };
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 2 } })]);
    expect(() => review(1, { run })).toThrow(/agent_not_found/);
    const item = loadTodos(home).items[0];
    expect(item.review?.state).toBe('blocked');
    expect(item.review?.error).toContain('no such agent');
    expect(item.review?.error).toContain('agent_not_found');
  });

  it('reads a pi reply from the session file when Orca has no transcript and the screen is bare', () => {
    // Only the session file grows; a terminal read stays empty, so a pass proves the jsonl channel.
    const orca = jsonlOrca({
      reviewer: (nonce) => `<intec-mail nonce="${nonce}" kind="verdict">\npass\n</intec-mail>`,
      worker: (nonce) => `<intec-mail nonce="${nonce}" kind="answer">\nđồng ý\n</intec-mail>`,
    });
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 2 } })]);
    const item = review(1, { run: orca.run });
    expect(item.review?.state).toBe('agreed');
    expect(item.review?.messages.map((m) => `${m.from}:${m.kind}:${m.text}`)).toEqual([
      'reviewer:verdict:pass', 'main:answer:đồng ý',
    ]);
    expect(item.review && 'readVia' in item.review).toBe(false);
    expect(item.reviewChannel?.via).toBe('jsonl');
    expect(item.reviewChannel?.source).toContain(path.join('.pi', 'agent', 'sessions', piSessionDirName(wt())));
    expect(orca.terminalReads).toBe(0);
  });

  it('satisfies a second round from the second block, never from the first one', () => {
    // Both rounds carry the same nonce, so only the consumed-block counter separates them.
    const orca = jsonlOrca({
      reviewer: (nonce) => `<intec-mail nonce="${nonce}" kind="findings" blocking="1">\nthiếu test\n</intec-mail>`,
      worker: (nonce) => `<intec-mail nonce="${nonce}" kind="fix">\nđã thêm test\n</intec-mail>`,
    });
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 2 } })]);
    expect(() => review(1, { run: orca.run })).toThrow(/did not agree within 2 round/);
    const item = loadTodos(home).items[0];
    expect(item.review?.messages.map((m) => `${m.from}:${m.kind}`)).toEqual([
      'reviewer:findings', 'main:fix', 'reviewer:findings', 'main:fix',
    ]);
    expect(item.review?.round).toBe(2);
    // The round-1 findings may not stand in for round 2, so the loop really advanced.
    expect(item.review?.state).toBe('blocked');
  });

  it('never reads the example block of its own prompt as a finding', () => {
    const item = finished({ reviewConfig: { enabled: true, rounds: 3 } });
    seedReview([item]);
    const nonce = 'a1b2c3d4e5f60718';
    const prompt = buildReviewPrompt(item, resolveReview(item, loadTodos(home)), nonce);
    expect(prompt).toContain(nonce);
    expect(prompt).toContain('<intec-mail nonce="<nonce>" kind="findings"');
    expect(parseMailBlocks(prompt, { nonce })).toEqual([]);
  });

  it('reads the real reply, not the echoed prompt, in a terminal that carries the nonce', () => {
    const orca = echoOrca({
      'term-rev': [
        (nonce) => `<intec-mail nonce="${nonce}" kind="findings" blocking="1">\nthiếu test\n</intec-mail>`,
        (nonce) => `<intec-mail nonce="${nonce}" kind="verdict">\npass\n</intec-mail>`,
      ],
      'term-main': [
        (nonce) => `<intec-mail nonce="${nonce}" kind="fix">\nđã thêm\n</intec-mail>`,
        (nonce) => `<intec-mail nonce="${nonce}" kind="answer">\nđồng ý\n</intec-mail>`,
      ],
    });
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 3 } })]);
    const item = review(1, { run: orca.run });
    expect(orca.prompts[0]).toContain('<intec-mail nonce="<nonce>" kind="findings"');
    expect(item.review?.state).toBe('agreed');
    expect(item.review?.messages.map((m) => `${m.from}:${m.kind}:${m.text}`)).toEqual([
      'reviewer:findings:thiếu test', 'main:fix:đã thêm', 'reviewer:verdict:pass', 'main:answer:đồng ý',
    ]);
  });

  it('fails with the round nonce when a terminal only echoes the prompt', () => {
    const orca = echoOrca({});
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 2 } })]);
    expect(() => review(1, { run: orca.run })).toThrow(/review blocked/);
    const nonce = /nonce ([0-9a-f]{16})/.exec(orca.prompts[0])?.[1] ?? '';
    expect(nonce).toMatch(/^[0-9a-f]{16}$/);
    const item = loadTodos(home).items[0];
    expect(item.review?.state).toBe('blocked');
    expect(item.review?.messages).toEqual([]);
    expect(item.review?.error).toContain(nonce);
    expect(item.review?.error).toContain('term-rev');
  });

  it('never accepts the placeholder block when a cursor delta starts mid-prompt', () => {
    const orca = reviewOrca();
    // What `terminal read --cursor` can return once the nonce line has scrolled past.
    const placeholder = [
      '<intec-mail nonce="<nonce>" kind="findings" blocking="2">',
      'Tóm tắt ≤1000 ký tự: điểm chặn, kèm file/dòng.',
      '</intec-mail>',
    ];
    const run: OrcaRun = (_cmd, args) => {
      if (args[0] === 'terminal' && args[1] === 'read') {
        const handle = args[args.indexOf('--terminal') + 1];
        return JSON.stringify({
          ok: true,
          result: { terminal: { handle, status: 'running', tail: placeholder, nextCursor: 1 } },
        });
      }
      return orca.run(_cmd, args);
    };
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 2 } })]);
    expect(() => review(1, { run })).toThrow(/review blocked/);
    const item = loadTodos(home).items[0];
    expect(item.review?.messages).toEqual([]);
    expect(item.review?.error).toContain('sent no review mail block with nonce');
  });

  it('still parses a mail block written before the nonce protocol', () => {
    const text = [
      '<intec-mail kind="findings" blocking="1">\ncũ\n</intec-mail>',
      '<intec-mail nonce="ffffffffffffffff" kind="verdict">\npass\n</intec-mail>',
    ].join('\n');
    expect(parseMailBlocks(text)).toEqual([
      { kind: 'findings', text: 'cũ', blocking: 1 },
      { kind: 'verdict', text: 'pass' },
    ]);
    expect(parseMailBlocks(text, { nonce: 'ffffffffffffffff' })).toEqual([{ kind: 'verdict', text: 'pass' }]);
  });

  it('tells a reused reviewer the nonce of this run before its first answer', () => {
    const orca = reviewOrca({ storedReviewer: true, replies: { 'term-rev': [verdict(true)], 'term-main': [answer()] } });
    seedReview([finished({
      reviewConfig: { enabled: true, rounds: 2 },
      reviewOrcaSessionId: 's-rev',
      review: { state: 'running', round: 1, attempt: 1, messages: [], reviewerTerminal: 'term-rev' },
    })]);
    expect(orca.launches).toEqual([]);
    const item = review(1, { run: orca.run });
    expect(orca.sends.map((args) => args[args.indexOf('--terminal') + 1])).toEqual(['term-rev', 'term-main']);
    expect(orca.sends[0].join(' ')).toMatch(/\[intec-review vòng 1 nonce [0-9a-f]{16}\]/);
    expect(item.review?.state).toBe('agreed');
  });

  it('reuses a reviewer whose terminal is still open even when Orca returned no session id', () => {
    const orca = reviewOrca({ storedReviewer: true, replies: { 'term-rev': [verdict(true)], 'term-main': [answer()] } });
    seedReview([finished({
      reviewConfig: { enabled: true, rounds: 2 },
      reviewOrcaSessionId: null,
      review: { state: 'running', round: 1, attempt: 1, messages: [], reviewerTerminal: 'term-rev' },
    })]);
    // Two pi terminals live in the worktree: the stored reviewer must not read as the worker.
    const item = review(1, { run: orca.run });
    expect(orca.launches).toEqual([]);
    expect(item.review?.state).toBe('agreed');
    expect(item.review?.mainTerminal).toBe('term-main');
  });

  it('never reuses the terminal of a blocked attempt for the next attempt', () => {
    const orca = reviewOrca({
      storedReviewer: true,
      replies: { 'term-rev': [verdict(true)], 'term-main': [answer()] },
    });
    seedReview([finished({
      reviewConfig: { enabled: true, rounds: 2 },
      reviewOrcaSessionId: 's-old',
      review: {
        state: 'blocked', round: 2, attempt: 1, messages: [], reviewerTerminal: 'term-rev',
      },
    })]);
    const item = review(1, { run: orca.run });
    // No `--attempt`, so this opens attempt 2: a fresh reviewer is launched instead of typing into
    // the terminal the blocked attempt left behind.
    expect(orca.launches).toHaveLength(1);
    expect(orca.launches[0][orca.launches[0].indexOf('--prompt') + 1]).toContain('attempt=2');
    expect(item.review?.attempt).toBe(2);
    expect(item.review?.state).toBe('agreed');
  });

  it('closes the reviewer terminals of earlier attempts before launching a new one', () => {
    const orca = reviewOrca({
      extraTerminals: ['term-old', 'term-new'],
      replies: { 'term-rev': [verdict(true)], 'term-main': [answer()] },
    });
    seedReview([finished({
      reviewConfig: { enabled: true, rounds: 2 },
      review: {
        state: 'blocked', round: 2, attempt: 2, messages: [],
        reviewerTerminal: 'term-new', reviewerTerminals: ['term-old', 'term-new'],
      },
    })]);
    const item = review(1, { run: orca.run });
    expect(orca.closes).toEqual(['term-old', 'term-new']);
    expect(orca.launches).toHaveLength(1);
    expect(item.review?.state).toBe('agreed');
    expect(item.review?.mainTerminal).toBe('term-main');
    // The new reviewer joins the list, so no attempt's terminal can pass as the worker later.
    expect(item.review?.reviewerTerminals).toEqual(['term-old', 'term-new', 'term-rev']);
  });

  it('keeps the worker unambiguous while several reviewer terminals are open', () => {
    const orca = reviewOrca({
      extraTerminals: ['term-old', 'term-new'],
      replies: { 'term-new': [verdict(true)], 'term-main': [answer()] },
    });
    seedReview([finished({
      reviewConfig: { enabled: true, rounds: 2 },
      review: {
        state: 'running', round: 1, attempt: 1, messages: [],
        reviewerTerminal: 'term-new', reviewerTerminals: ['term-old', 'term-new'],
      },
    })]);
    const item = review(1, { run: orca.run });
    // Without the list, three terminals of the same agent would read as "2 could be the worker".
    expect(item.review?.mainTerminal).toBe('term-main');
    expect(orca.launches).toEqual([]);
    expect(orca.closes).toEqual([]);
    expect(orca.sends.map((args) => args[args.indexOf('--terminal') + 1])).toEqual(['term-new', 'term-main']);
    expect(item.review?.state).toBe('agreed');
  });

  it('still reviews when an earlier reviewer terminal cannot be closed', () => {
    const orca = reviewOrca({
      extraTerminals: ['term-old'],
      failClose: 'the terminal is already gone',
      replies: { 'term-rev': [verdict(true)], 'term-main': [answer()] },
    });
    seedReview([finished({
      reviewConfig: { enabled: true, rounds: 2 },
      review: { state: 'blocked', round: 1, attempt: 1, messages: [], reviewerTerminal: 'term-old' },
    })]);
    const item = review(1, { run: orca.run });
    expect(logs.join('\n')).toContain('không đóng được terminal reviewer term-old');
    expect(item.review?.state).toBe('agreed');
    expect(item.review?.reviewerTerminal).toBe('term-rev');
  });

  it('opens a fresh reviewer for the attempt a detached review claimed', () => {
    const orca = reviewOrca({
      extraTerminals: ['term-old'],
      replies: { 'term-rev': [verdict(true)], 'term-main': [answer()] },
    });
    seedReview([finished({
      reviewConfig: { enabled: true, rounds: 2 },
      review: { state: 'blocked', round: 2, attempt: 2, messages: [], reviewerTerminal: 'term-old' },
    })]);
    // What the CLI does before it spawns the child: a queued claim that keeps the old history.
    const started = startReviewAttempt(home, 1, {
      log: (line) => logs.push(line),
      spawnReview: () => ({ pid: 4242 }),
    });
    expect(started.attempt).toBe(3);
    let clock = 0;
    const item = reviewTodo(home, 1, {
      run: orca.run,
      cmd: 'orca-ide',
      attempt: 3,
      reviewSleep: (ms) => { clock += ms; },
      reviewPollMs: 10,
      reviewTimeoutMs: 1_000,
      now: () => clock,
      log: (line) => logs.push(line),
    });
    // A `queued` claim has no conversation of its own, so the blocked reviewer is closed, not reused.
    expect(orca.closes).toEqual(['term-old']);
    expect(orca.launches).toHaveLength(1);
    expect(orca.sends.some((args) => args[args.indexOf('--terminal') + 1] === 'term-old')).toBe(false);
    expect(item.review?.state).toBe('agreed');
    expect(item.review?.mainTerminal).toBe('term-main');
  });

  it('reads a review that names only one reviewer terminal as a list of one', () => {
    seed([baseItem(1, {
      state: 'done',
      worktreePath: wt(),
      review: { state: 'agreed', round: 1, attempt: 1, messages: [], reviewerTerminal: 'term-rev' },
    })]);
    expect(loadTodos(home).items[0].review?.reviewerTerminals).toEqual(['term-rev']);
    const queue = loadTodos(home);
    queue.items[0].review!.reviewerTerminals = ['term-old', 'term-new'];
    saveTodos(home, queue);
    // The single handle is still the current reviewer, so reading it back unions both forms.
    expect(loadTodos(home).items[0].review?.reviewerTerminals).toEqual(['term-old', 'term-new', 'term-rev']);
  });

  it('launches a new reviewer when the stored reviewer terminal is gone', () => {
    const orca = reviewOrca({ replies: { 'term-rev': [verdict(true)], 'term-main': [answer()] } });
    seedReview([finished({
      reviewConfig: { enabled: true, rounds: 2 },
      reviewOrcaSessionId: 's-old',
      review: { state: 'blocked', round: 1, attempt: 1, messages: [], reviewerTerminal: 'term-gone' },
    })]);
    const item = review(1, { run: orca.run });
    expect(orca.launches).toHaveLength(1);
    expect(item.review?.reviewerTerminal).toBe('term-rev');
    expect(item.review?.state).toBe('agreed');
  });

  it('shows a simulated review tree with the real finding, not the prompt example', () => {
    const orca = echoOrca({
      'term-rev': [
        (nonce) => `<intec-mail nonce="${nonce}" kind="findings" blocking="1">\nthiếu test cho send-id\n</intec-mail>`,
        (nonce) => `<intec-mail nonce="${nonce}" kind="verdict">\npass\n</intec-mail>`,
      ],
      'term-main': [
        (nonce) => `<intec-mail nonce="${nonce}" kind="fix">\nđã thêm test\n</intec-mail>`,
        (nonce) => `<intec-mail nonce="${nonce}" kind="answer">\nđồng ý\n</intec-mail>`,
      ],
    });
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 3 } })]);
    review(1, { run: orca.run });
    const out: string[] = [];
    const original = console.log;
    console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
    try {
      todoCommand(home, {}, ['show', '1']);
    } finally {
      console.log = original;
    }
    const shown = out.join('\n');
    expect(shown).toContain('#1  job-1  done  branch feat/job-1');
    expect(shown).toContain('review  agreed');
    expect(shown).toContain('reviewer findings 1 blocking: thiếu test cho send-id');
    expect(shown).toContain('main     fix');
    expect(shown).toContain('⇒ reviewer pass + worker xác nhận');
    expect(shown).not.toContain('Tóm tắt ≤1000');
  });

  /** A fake whose terminals echo everything typed into them, as a real terminal does. */
  function echoOrca(replies: Record<string, ((nonce: string) => string)[]>): { run: OrcaRun; prompts: string[] } {
    const prompts: string[] = [];
    const sent: Record<string, string[]> = {};
    const current: Record<string, string> = {};
    const queue = new Map(Object.entries(replies).map(([handle, list]) => [handle, [...list]]));
    const terminals = [{ handle: 'term-main', connected: true, writable: true, agentIdentity: 'pi' }];
    const nonceOf = (): string => /nonce ([0-9a-f]{16})/.exec(prompts[0] ?? '')?.[1] ?? '';
    const next = (handle: string): void => {
      const template = queue.get(handle)?.shift();
      current[handle] = template ? template(nonceOf()) : '';
    };
    const echo = (handle: string, text: string): void => {
      sent[handle] = [...(sent[handle] ?? []), text];
    };
    const run: OrcaRun = (_cmd, args) => {
      if (args[0] === 'repo' && args[1] === 'list') {
        return JSON.stringify({ ok: true, result: { repos: [{ id: 'repo-be', path: repoDir }] } });
      }
      if (args[0] === 'agent' && args[1] === 'list') return JSON.stringify({ ok: true, result: { agents: [] } });
      if (args[0] === 'terminal' && args[1] === 'list') return JSON.stringify({ ok: true, result: { terminals } });
      if (args[0] === 'agent' && args[1] === 'launch') {
        const prompt = args[args.indexOf('--prompt') + 1];
        prompts.push(prompt);
        if (!terminals.some((t) => t.handle === 'term-rev')) {
          terminals.push({ handle: 'term-rev', connected: true, writable: true, agentIdentity: 'pi' });
        }
        // The launched agent shows the brief in its terminal, exactly like a person would see it.
        echo('term-rev', prompt);
        next('term-rev');
        return JSON.stringify({
          ok: true,
          result: {
            launch: {
              outcome: { kind: 'terminal', handle: 'term-rev', sessionId: 's-rev' },
              prompt: { outcome: 'handed-to-terminal' },
              receipt: { detail: 'started in a terminal' },
              operationId: 'op-rev',
            },
          },
        });
      }
      if (args[0] === 'terminal' && args[1] === 'send') {
        const handle = args[args.indexOf('--terminal') + 1];
        echo(handle, args[args.indexOf('--text') + 1]);
        next(handle);
        return JSON.stringify({ ok: true, result: {} });
      }
      if (args[0] === 'terminal' && args[1] === 'read') {
        const handle = args[args.indexOf('--terminal') + 1];
        const tail = [...(sent[handle] ?? []).join('\n').split('\n'), ...(current[handle] ?? '').split('\n')];
        return JSON.stringify({ ok: true, result: { terminal: { handle, status: 'running', tail, nextCursor: 1 } } });
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        throw new Error('Command failed: orca-ide agent read\n{"ok":false,"error":{"code":"agent_no_transcript","message":"Orca can\'t read pi transcripts"}}');
      }
      throw new Error(`unexpected Orca call: ${args.join(' ')}`);
    };
    return { run, prompts };
  }

  /**
   * A fake whose two agents answer only in pi's session file: no transcript, and a terminal with a
   * bare screen. A review that agrees here proves the jsonl channel is what carried the mail.
   */
  function jsonlOrca(replies: { reviewer: (nonce: string) => string; worker: (nonce: string) => string }) {
    let nonce = '';
    let terminalReads = 0;
    const terminals = [{ handle: 'term-main', connected: true, writable: true, agentIdentity: 'pi' }];
    // pi keeps one session file per agent, so each terminal writes to its own file.
    const append = (handle: string, role: 'user' | 'assistant', text: string): void => {
      const dir = path.join(home, '.pi', 'agent', 'sessions', piSessionDirName(wt()));
      fs.mkdirSync(dir, { recursive: true });
      const line = JSON.stringify({ type: 'message', message: { role, content: [{ type: 'text', text }] } });
      fs.appendFileSync(path.join(dir, `${handle}.jsonl`), `${line}\n`);
    };
    const run: OrcaRun = (_cmd, args) => {
      if (args[0] === 'repo' && args[1] === 'list') {
        return JSON.stringify({ ok: true, result: { repos: [{ id: 'repo-be', path: repoDir }] } });
      }
      if (args[0] === 'agent' && args[1] === 'list') return JSON.stringify({ ok: true, result: { agents: [] } });
      if (args[0] === 'terminal' && args[1] === 'list') return JSON.stringify({ ok: true, result: { terminals } });
      if (args[0] === 'agent' && args[1] === 'read') {
        return JSON.stringify({ ok: false, error: { code: 'agent_no_transcript', message: 'pi has no transcript' } });
      }
      if (args[0] === 'agent' && args[1] === 'launch') {
        const prompt = args[args.indexOf('--prompt') + 1];
        nonce = askedNonce(prompt) || nonce;
        if (!terminals.some((t) => t.handle === 'term-rev')) {
          terminals.push({ handle: 'term-rev', connected: true, writable: true, agentIdentity: 'pi' });
        }
        append('term-rev', 'user', prompt);
        append('term-rev', 'assistant', replies.reviewer(nonce));
        return JSON.stringify({
          ok: true,
          result: {
            launch: {
              outcome: { kind: 'terminal', handle: 'term-rev', sessionId: null },
              prompt: { outcome: 'handed-to-terminal' },
              receipt: { detail: 'started in a terminal' },
              operationId: 'op-rev',
            },
          },
        });
      }
      if (args[0] === 'terminal' && args[1] === 'send') {
        const handle = args[args.indexOf('--terminal') + 1];
        const text = args[args.indexOf('--text') + 1];
        nonce = askedNonce(text) || nonce;
        append(handle, 'user', text);
        if (handle === 'term-main') append(handle, 'assistant', replies.worker(nonce));
        if (handle === 'term-rev') append(handle, 'assistant', replies.reviewer(nonce));
        return JSON.stringify({ ok: true, result: {} });
      }
      if (args[0] === 'terminal' && args[1] === 'read') {
        terminalReads += 1;
        const handle = args[args.indexOf('--terminal') + 1];
        return JSON.stringify({
          ok: true,
          result: { terminal: { handle, status: 'running', tail: [], nextCursor: 1 } },
        });
      }
      throw new Error(`unexpected Orca call: ${args.join(' ')}`);
    };
    return {
      run,
      get terminalReads(): number { return terminalReads; },
    };
  }
});

describe('review in a queue pass', () => {
  const wt = (): string => worktreeFor('review-1');
  const running = (reviewConfig?: TodoItem['reviewConfig']): TodoItem => baseItem(1, {
    state: 'running',
    worktreePath: wt(),
    ...(reviewConfig ? { reviewConfig } : {}),
  });

  interface SpawnedJob { id: number; attempt: number; logPath: string }

  /** The pass never spawns a real child in a test; it records the claim it would have spawned. */
  function spawnRecorder(pid = 4242): { spawned: SpawnedJob[]; spawnReview: ReviewSpawn; pidAlive: (pid: number) => boolean } {
    const spawned: SpawnedJob[] = [];
    return {
      spawned,
      spawnReview: (job) => {
        spawned.push({ id: job.id, attempt: job.attempt, logPath: job.logPath });
        return { pid };
      },
      pidAlive: () => true,
    };
  }

  it('launches nothing when review is off, and claims one detached attempt when it is on', () => {
    const logs: string[] = [];
    const off = reviewOrcaPass();
    const offSpawn = spawnRecorder();
    seed([running()]);
    runQueue(home, {
      run: off.run, cmd: 'orca-ide', log: (line) => logs.push(line), spawnReview: offSpawn.spawnReview,
    });
    expect(stateOf(1)).toBe('done');
    expect(offSpawn.spawned).toEqual([]);
    expect(off.launches).toEqual([]);

    const on = reviewOrcaPass({ replies: { 'term-rev': ['<intec-mail kind="verdict">pass</intec-mail>'], 'term-main': ['<intec-mail kind="answer">ok</intec-mail>'] } });
    seed([running({ enabled: true, rounds: 2 })]);
    const spawn = spawnRecorder();
    const report = runQueue(home, {
      run: on.run, cmd: 'orca-ide', log: (line) => logs.push(line),
      spawnReview: spawn.spawnReview, pidAlive: spawn.pidAlive,
    });
    expect(report.completed).toEqual([1]);
    // The pass claims and spawns, and returns without launching anything itself.
    expect(spawn.spawned).toHaveLength(1);
    expect(spawn.spawned[0].attempt).toBe(1);
    expect(on.launches).toEqual([]);
    const claimed = loadTodos(home).items[0].review;
    expect(claimed?.state).toBe('queued');
    expect(claimed?.attempt).toBe(1);
    expect(claimed?.pid).toBe(4242);
    expect(claimed?.logPath).toBe(reviewLogPath(home, 1, 1));

    // The detached child then runs the conversation for exactly that attempt.
    const item = reviewTodo(home, 1, {
      run: on.run, cmd: 'orca-ide', attempt: 1,
      reviewSleep: () => {}, reviewPollMs: 10, reviewTimeoutMs: 1_000,
      log: (line) => logs.push(line),
    });
    expect(on.launches).toHaveLength(1);
    expect(on.launches[0][on.launches[0].indexOf('--worktree') + 1]).toBe(`path:${wt()}`);
    expect(item.review?.state).toBe('agreed');
  });

  it('keeps the pass going when the review child fails to send', () => {
    const logs: string[] = [];
    const orca = reviewOrcaPass({
      replies: { 'term-rev': ['<intec-mail kind="findings" blocking="1">x</intec-mail>'] },
      failSend: 'terminal send failed',
    });
    seed([running({ enabled: true, rounds: 2 }), baseItem(2)], 2);
    const spawn = spawnRecorder();
    const report = runQueue(home, {
      run: orca.run, cmd: 'orca-ide', log: (line) => logs.push(line),
      spawnReview: spawn.spawnReview, pidAlive: spawn.pidAlive,
    });
    expect(report.dispatched).toEqual([2]);
    expect(stateOf(1)).toBe('done');
    // The child records its own stop reason; the pass itself never blocks on it.
    expect(() => reviewTodo(home, 1, {
      run: orca.run, cmd: 'orca-ide', attempt: 1,
      reviewSleep: () => {}, reviewPollMs: 10, reviewTimeoutMs: 1_000,
      log: (line) => logs.push(line),
    })).toThrow(/review blocked/);
    expect(loadTodos(home).items[0].review?.state).toBe('blocked');
    expect(logs.join('\n')).toContain('review blocked');
  });
});


describe('review lifecycle', () => {
  /** Only `agent list` is reachable: nothing is dispatched in these passes. */
  const idleOrca: OrcaRun = (_cmd, args) => {
    if (args[0] === 'agent' && args[1] === 'list') return JSON.stringify({ ok: true, result: { agents: [] } });
    throw new Error(`unexpected Orca call: ${args.join(' ')}`);
  };
  const done = (overrides: Partial<TodoItem> = {}): TodoItem => baseItem(1, {
    state: 'done',
    worktreePath: worktreeFor('job-1'),
    branch: 'feat/job-1',
    orcaSessionId: 's-main',
    reviewConfig: { enabled: true, rounds: 2 },
    ...overrides,
  });

  function passOf(pid = 777): { spawned: { id: number; attempt: number; logPath: string }[]; opts: Parameters<typeof runQueue>[1] } {
    const spawned: { id: number; attempt: number; logPath: string }[] = [];
    return {
      spawned,
      opts: {
        run: idleOrca,
        cmd: 'orca-ide',
        log: (line: string) => logs.push(line),
        spawnReview: (job) => {
          spawned.push({ id: job.id, attempt: job.attempt, logPath: job.logPath });
          return { pid };
        },
        pidAlive: () => true,
      },
    };
  }

  it('round-trips attempt, pid, startedAt, logPath and the queued state', () => {
    seed([done()]);
    const queue = loadTodos(home);
    queue.items[0].review = {
      state: 'queued',
      round: 0,
      attempt: 3,
      messages: [],
      startedAt: '2026-12-04T01:00:00.000Z',
      pid: 4242,
      logPath: '/state/logs/review-1-3.log',
    };
    saveTodos(home, queue);
    const review = loadTodos(home).items[0].review;
    expect(review).toEqual({
      state: 'queued',
      round: 0,
      attempt: 3,
      messages: [],
      startedAt: '2026-12-04T01:00:00.000Z',
      pid: 4242,
      logPath: '/state/logs/review-1-3.log',
    });
  });

  it('starts for any done todo without a review, not only the one that just finished', () => {
    // No worker finished in this pass: the todo was already done before the restart.
    const pass = passOf();
    seed([done()]);
    runQueue(home, pass.opts);
    expect(pass.spawned).toEqual([{ id: 1, attempt: 1, logPath: reviewLogPath(home, 1, 1) }]);
    expect(loadTodos(home).items[0].review?.state).toBe('queued');
  });

  it('claims once across two passes and keeps the attempt monotonic', () => {
    const pass = passOf();
    seed([done()]);
    runQueue(home, pass.opts);
    runQueue(home, pass.opts);
    expect(pass.spawned).toHaveLength(1);
    expect(loadTodos(home).items[0].review?.attempt).toBe(1);
    expect(reviewsToStart(loadTodos(home))).toEqual([]);
  });

  it('caps parallel reviews with defaults.review.maxParallel', () => {
    seed([
      done({ id: 1 }),
      done({ id: 2, worktreePath: worktreeFor('job-2') }),
      done({ id: 3, worktreePath: worktreeFor('job-3') }),
    ], 2, {
      agent: 'pi', model: 'litellm/m', effort: null, review: { enabled: true, maxParallel: 1 },
    });
    expect(maxParallelReviews(loadTodos(home))).toBe(1);
    const pass = passOf();
    runQueue(home, pass.opts);
    expect(pass.spawned.map((job) => job.id)).toEqual([1]);
    expect(loadTodos(home).items.map((item) => item.review?.state ?? '-')).toEqual(['queued', '-', '-']);
  });

  it('blocks a claim whose child died, quotes the log tail and notifies once', () => {
    seed([done({ notifyThread: 'thread-1' })]);
    const claim = passOf(999);
    runQueue(home, claim.opts);
    const logPath = loadTodos(home).items[0].review!.logPath!;
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.writeFileSync(logPath, 'starting review\nerror: boom in the reviewer\n');

    const sent: { thread: string; text: string; sendId: string }[] = [];
    const next = passOf(999);
    const report = runQueue(home, {
      ...next.opts,
      pidAlive: () => false,
      notify: (thread, text, sendId) => {
        sent.push({ thread, text, sendId });
        return { ok: true };
      },
    });
    const item = loadTodos(home).items[0];
    expect(item.review?.state).toBe('blocked');
    expect(item.review?.pid).toBeUndefined();
    expect(item.review?.error).toContain('pid 999');
    expect(item.review?.error).toContain('boom in the reviewer');
    expect(report.blocked).toContain(1);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain('#1 review blocked · be');
    expect(sent[0].sendId).toBe('intec-todo-1-review-blocked-a1');
    expect(item.notified).toEqual(['review-blocked#1']);
  });

  it('blocks when the child cannot be spawned and notifies the blocked review', () => {
    seed([done({ notifyThread: 'thread-1' })]);
    const sent: { thread: string; text: string; sendId: string }[] = [];
    const notify = (thread: string, text: string, sendId: string): { ok: true } => {
      sent.push({ thread, text, sendId });
      return { ok: true };
    };
    const jobs: { id: number; attempt: number; logPath: string }[] = [];
    runQueue(home, {
      run: idleOrca, cmd: 'orca-ide', log: (line) => logs.push(line), notify,
      spawnReview: (job) => {
        jobs.push({ id: job.id, attempt: job.attempt, logPath: job.logPath });
        return { pid: null, error: 'spawn EACCES' };
      },
    });
    expect(jobs).toHaveLength(1);
    const item = loadTodos(home).items[0];
    expect(item.review?.state).toBe('blocked');
    expect(item.review?.error).toContain('spawn EACCES');
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain('review blocked');
  });

  it('exits quietly when a person approved while the review was queued', () => {
    seed([done({ notifyThread: 'thread-1' })]);
    const pass = passOf();
    runQueue(home, pass.opts);
    const queue = loadTodos(home);
    queue.items[0].state = 'approved';
    saveTodos(home, queue);

    const sent: unknown[] = [];
    const item = reviewTodo(home, 1, {
      run: idleOrca, cmd: 'orca-ide', attempt: 1,
      log: (line) => logs.push(line),
      notify: (thread, text, sendId) => {
        sent.push({ thread, text, sendId });
        return { ok: true };
      },
    });
    expect(item.review?.state).toBe('idle');
    expect(sent).toEqual([]);
    expect(logs.join('\n')).toContain('review bỏ qua');
  });

  it('blocks a done todo whose review cannot start (no worktree) and reports it once', () => {
    seed([done({ worktreePath: null, notifyThread: 'thread-1' })]);
    const sent: { thread: string; text: string; sendId: string }[] = [];
    const spawned: unknown[] = [];
    const report = runQueue(home, {
      run: idleOrca,
      cmd: 'orca-ide',
      log: (line) => logs.push(line),
      notify: (thread, text, sendId) => {
        sent.push({ thread, text, sendId });
        return { ok: true };
      },
      spawnReview: (job) => {
        spawned.push(job);
        return { pid: 5150 };
      },
      pidAlive: () => true,
    });
    const item = loadTodos(home).items[0];
    expect(item.review?.state).toBe('blocked');
    expect(item.review?.attempt).toBe(1);
    expect(item.review?.error).toContain('worktree');
    expect(spawned).toEqual([]);
    expect(report.blocked).toContain(1);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain('#1 review blocked · be');
    expect(sent[0].sendId).toBe('intec-todo-1-review-blocked-a1');
    expect(item.notified).toEqual(['review-blocked#1']);
  });

  it('blocks a done todo whose review has no model anywhere', () => {
    seed([done({ notifyThread: 'thread-1' })], 2, {
      agent: 'pi', model: null, effort: null, review: { enabled: true },
    });
    const sent: { text: string }[] = [];
    runQueue(home, {
      run: idleOrca,
      cmd: 'orca-ide',
      log: (line) => logs.push(line),
      notify: (_thread, text, _sendId) => {
        sent.push({ text });
        return { ok: true };
      },
      spawnReview: () => ({ pid: 5151 }),
      pidAlive: () => true,
    });
    const item = loadTodos(home).items[0];
    expect(item.review?.state).toBe('blocked');
    expect(item.review?.error).toContain(MISSING_MODEL_ERROR);
    expect(item.review?.error).toContain('review.model');
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain('review blocked');
  });

  it('does not reopen a concluded attempt when a late child arrives', () => {
    seed([done({
      review: { state: 'blocked', round: 2, attempt: 1, messages: [], error: 'old failure' },
    })]);
    const item = reviewTodo(home, 1, { run: idleOrca, cmd: 'orca-ide', attempt: 1, log: (line) => logs.push(line) });
    expect(item.review?.state).toBe('blocked');
    expect(item.review?.attempt).toBe(1);
    expect(item.review?.error).toBe('old failure');
    expect(logs.join('\n')).toContain('attempt 1 đã bị thay');
  });

  it('opens attempt 2 by hand after a blocked attempt', () => {
    seed([done({
      notifyThread: 'thread-1',
      notifyGaveUp: '2026-12-04T01:00:00.000Z',
      notifyGaveUpKey: 'thread-1|review-blocked#1',
      notifyAttempts: 3,
      review: { state: 'blocked', round: 2, attempt: 1, messages: [], error: 'round limit' },
    })]);
    // No terminal exists in this fixture, so attempt 2 fails again — but it is a new attempt.
    expect(() => reviewTodo(home, 1, {
      run: idleOrca, cmd: 'orca-ide', reviewSleep: () => {}, reviewPollMs: 10, reviewTimeoutMs: 1_000,
      log: (line) => logs.push(line),
    })).toThrow(/review blocked/);
    const item = loadTodos(home).items[0];
    expect(item.review?.attempt).toBe(2);
    expect(item.review?.state).toBe('blocked');
    // A new attempt is a new message: the give-up of attempt 1 does not carry over, and the
    // retry budget starts again from 1 (the immediate blocked notification already used it).
    expect(item.notifyGaveUp).toBeUndefined();
    expect(item.notifyAttempts).toBe(1);
  });
});

describe('review reopen after a follow-up', () => {
  const wt = (): string => worktreeFor('job-1');
  const mail: TodoMail = { at: '2026-12-04T00:00:00.000Z', from: 'reviewer', kind: 'findings', text: 'thiếu test' };
  const blockedReview = (overrides: Partial<TodoItem> = {}): TodoItem => baseItem(1, {
    state: 'done',
    worktreePath: wt(),
    branch: 'feat/job-1',
    review: {
      state: 'blocked', round: 2, attempt: 2, messages: [mail], error: 'round limit', logPath: '/log/review-1-2.log',
    },
    ...overrides,
  });
  /** The worker terminal, plus the reply a send needs; nothing else is reachable here. */
  const sendRun: OrcaRun = (_cmd, args) => {
    if (args[0] === 'terminal' && args[1] === 'list') {
      return JSON.stringify({
        ok: true,
        result: { terminals: [{ handle: 'term-pi', connected: true, writable: true, agentIdentity: 'pi' }] },
      });
    }
    if (args[0] === 'terminal' && args[1] === 'send') return JSON.stringify({ ok: true, result: {} });
    throw new Error(`unexpected Orca call: ${args.join(' ')}`);
  };
  const idleOrca: OrcaRun = (_cmd, args) => {
    if (args[0] === 'agent' && args[1] === 'list') return JSON.stringify({ ok: true, result: { agents: [] } });
    throw new Error(`unexpected Orca call: ${args.join(' ')}`);
  };

  it('marks a blocked review for reopening and keeps its attempt, mail and log', () => {
    seed([blockedReview()]);
    const result = sendTodo(home, 1, 'sửa findings', { run: sendRun, cmd: 'orca-ide' });
    expect(result.via).toBe('terminal');
    const review = loadTodos(home).items[0].review;
    expect(review?.reopen).toBe(true);
    expect(review?.state).toBe('blocked');
    expect(review?.attempt).toBe(2);
    expect(review?.messages).toEqual([mail]);
    expect(review?.logPath).toBe('/log/review-1-2.log');
  });

  it('prints the reopen hint from the CLI send', () => {
    seed([blockedReview()]);
    const fake = path.join(home, 'fake-orca');
    fs.writeFileSync(fake, [
      '#!/bin/sh',
      'case "$*" in',
      '  *"terminal list"*) echo \'{"ok":true,"result":{"terminals":[{"handle":"term-pi","connected":true,"writable":true,"agentIdentity":"pi"}]}}\' ;;',
      '  *) echo \'{"ok":true,"result":{}}\' ;;',
      'esac',
    ].join('\n'), { mode: 0o755 });
    process.env.ORCA_CLI_COMMAND = fake;
    const out: string[] = [];
    const original = console.log;
    console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
    try {
      todoCommand(home, {}, ['send', '1', 'sửa findings']);
    } finally {
      console.log = original;
    }
    expect(out.join('\n')).toContain('review blocked → đã mở lại attempt kế tiếp');
    expect(out.join('\n')).toContain('intec todo review 1');
  });

  it('claims attempt N+1 for a reopened review with a fresh round and mail', () => {
    seed([blockedReview({ review: { ...blockedReview().review!, reopen: true } })], 2, {
      agent: 'pi', model: 'litellm/m', effort: null, review: { enabled: true },
    });
    const spawned: { id: number; attempt: number }[] = [];
    runQueue(home, {
      run: idleOrca,
      cmd: 'orca-ide',
      log: (line) => logs.push(line),
      spawnReview: (job) => {
        spawned.push({ id: job.id, attempt: job.attempt });
        return { pid: 888 };
      },
      pidAlive: () => true,
    });
    expect(spawned).toEqual([{ id: 1, attempt: 3 }]);
    const review = loadTodos(home).items[0].review;
    expect(review?.state).toBe('queued');
    expect(review?.attempt).toBe(3);
    expect(review?.round).toBe(0);
    expect(review?.messages).toEqual([]);
    // The reopened flag belongs to one decision; a claim consumes it.
    expect(review?.reopen).toBeUndefined();
  });

  it('leaves a reopened review on a running worker out of the review slots', () => {
    seed([
      blockedReview({
        state: 'running',
        review: { ...blockedReview().review!, reopen: true },
      }),
      baseItem(2, { state: 'done', worktreePath: worktreeFor('job-2') }),
    ], 2, { agent: 'pi', model: 'litellm/m', effort: null, review: { enabled: true, maxParallel: 1 } });
    // The worker still runs, so the reopened review waits and does not hold the only slot.
    expect(reviewsToStart(loadTodos(home))).toEqual([2]);
  });

  it('does not reopen a review that already agreed', () => {
    seed([blockedReview({
      review: { state: 'agreed', round: 2, attempt: 2, messages: [mail] },
    })]);
    sendTodo(home, 1, 'một việc khác', { run: sendRun, cmd: 'orca-ide' });
    const review = loadTodos(home).items[0].review;
    expect(review?.state).toBe('agreed');
    expect(review?.reopen).toBeUndefined();
  });

  it('round-trips the reopen flag and reads a queue written without it', () => {
    seed([blockedReview()]);
    expect(loadTodos(home).items[0].review?.reopen).toBeUndefined();
    const queue = loadTodos(home);
    queue.items[0].review!.reopen = true;
    saveTodos(home, queue);
    expect(loadTodos(home).items[0].review?.reopen).toBe(true);
  });
});

describe('review failure recording', () => {
  const queueLock = (): string => path.join(home, '.config', 'intec', 'todos.lock');
  const writeLock = (content: string): void => {
    fs.mkdirSync(path.dirname(queueLock()), { recursive: true });
    fs.writeFileSync(queueLock(), content);
  };
  const blocked = (overrides: Partial<TodoItem> = {}): TodoItem => baseItem(1, {
    state: 'done',
    worktreePath: worktreeFor('job-1'),
    review: { state: 'running', round: 1, attempt: 1, messages: [] },
    ...overrides,
  });

  it('keeps the real failure when the queue lock is busy for a moment', () => {
    seed([blocked()]);
    let child: { unref: () => void } | null = null;
    try {
      // Another command holds the queue for a few hundred ms; only a short retry sees it go.
      writeLock(`${process.pid}\n`);
      child = spawn(process.execPath, ['-e',
        `setTimeout(() => require('node:fs').rmSync(${JSON.stringify(queueLock())}, { force: true }), 300)`,
      ], { stdio: 'ignore' });
      expect(() => failReview(home, 1, new Error('upstream 502 {\"retryable\":true}'), (line) => logs.push(line), 1))
        .toThrow(/review blocked — upstream 502/);
    } finally {
      child?.unref();
    }
    const review = loadTodos(home).items[0].review;
    expect(review?.state).toBe('blocked');
    expect(review?.error).toBe('upstream 502 {"retryable":true}');
    expect(review?.attempt).toBe(1);
    // Proof the write waited instead of giving up on the first busy lock.
    expect(logs.some((line) => line.includes('queue lock busy'))).toBe(true);
    expect(logs.some((line) => line.includes('could not record the review'))).toBe(false);
  });

  it('logs the busy lock on its own line instead of replacing the real failure', () => {
    seed([blocked()]);
    writeLock(`${process.pid}\n`);
    expect(() => failReview(home, 1, new Error('reviewer ended with stopReason error'), (line) => logs.push(line), 1))
      .toThrow(/review blocked — reviewer ended with stopReason error/);
    const review = loadTodos(home).items[0].review;
    // Nothing was recorded, and the queue still tells which failure ended the review.
    expect(review?.state).toBe('running');
    expect(review?.error).toBeUndefined();
    const lockLine = logs.find((line) => line.includes('could not record the review conclusion'));
    expect(lockLine).toBeDefined();
    expect(lockLine).toContain('another intec todo command holds');
    expect(logs).toContain('todo #1: review blocked — reviewer ended with stopReason error');
  });
});

describe('review notifications', () => {
  const done = (overrides: Partial<TodoItem> = {}): TodoItem => baseItem(1, {
    state: 'done',
    worktreePath: worktreeFor('job-1'),
    branch: 'feat/job-1',
    reviewConfig: { enabled: true },
    notifyThread: 'thread-1',
    ...overrides,
  });

  it('sends no done message while the review is missing, queued or running', () => {
    for (const review of [
      undefined,
      { state: 'queued' as const, round: 0, attempt: 1, messages: [] },
      { state: 'running' as const, round: 1, attempt: 1, messages: [] },
    ]) {
      seed([done(review ? { review } : {})]);
      expect(pendingNotifications(loadTodos(home))).toEqual([]);
    }
  });

  it('keeps the plain done message when review is disabled', () => {
    seed([done({ reviewConfig: { enabled: false } })]);
    const events = pendingNotifications(loadTodos(home));
    expect(events.map((event) => event.key)).toEqual(['done#0']);
  });

  it('reports review agreed once, with its own send id, and never again', () => {
    seed([done({ review: { state: 'agreed', round: 2, attempt: 1, messages: [] } })]);
    const events = pendingNotifications(loadTodos(home));
    expect(events).toHaveLength(1);
    expect(events[0].key).toBe('review-agreed#1');
    expect(events[0].line).toBe(`#1 review agreed · be · branch feat/job-1 · worktree ${worktreeFor('job-1')}`);
    expect(notificationSendId(events)).toBe('intec-todo-1-review-agreed-a1');

    const queue = loadTodos(home);
    queue.items[0].notified = ['review-agreed#1'];
    saveTodos(home, queue);
    expect(pendingNotifications(loadTodos(home))).toEqual([]);
  });

  it('reports review blocked with the verbatim reason and reports the next attempt separately', () => {
    seed([done({ review: { state: 'blocked', round: 2, attempt: 1, messages: [], error: 'review did not agree within 2 round(s)' } })]);
    const first = pendingNotifications(loadTodos(home));
    expect(first).toHaveLength(1);
    expect(first[0].line).toBe('#1 review blocked · be: review did not agree within 2 round(s)');
    expect(notificationSendId(first)).toBe('intec-todo-1-review-blocked-a1');

    const queue = loadTodos(home);
    queue.items[0].notified = ['review-blocked#1'];
    queue.items[0].review = { state: 'agreed', round: 1, attempt: 2, messages: [] };
    saveTodos(home, queue);
    const second = pendingNotifications(loadTodos(home));
    expect(second.map((event) => event.key)).toEqual(['review-agreed#2']);
    expect(notificationSendId(second)).toBe('intec-todo-1-review-agreed-a2');
    expect(SEND_ID_PATTERN.test(notificationSendId(second))).toBe(true);
  });

  it('falls back to defaults.notifyThread at send time and lets the item thread win', () => {
    seed([done({ notifyThread: undefined })], 2, {
      agent: 'pi', model: 'litellm/m', effort: null, notifyThread: 'thread-default', review: { enabled: true },
    });
    let item = loadTodos(home).items[0];
    item.review = { state: 'agreed', round: 1, attempt: 1, messages: [] };
    saveTodos(home, { ...loadTodos(home), items: [item] });
    expect(pendingNotifications(loadTodos(home))[0].thread).toBe('thread-default');

    item = loadTodos(home).items[0];
    item.notifyThread = 'thread-own';
    item.notified = ['review-agreed#1'];
    item.review = { state: 'agreed', round: 1, attempt: 2, messages: [] };
    saveTodos(home, { ...loadTodos(home), items: [item] });
    const events = pendingNotifications(loadTodos(home));
    expect(events[0].thread).toBe('thread-own');
  });

  it('re-arms a gave-up send when the attempt changes', () => {
    seed([done({
      notifyGaveUp: '2026-12-04T01:00:00.000Z',
      notifyGaveUpKey: 'thread-1|review-agreed#1',
      notifyAttempts: 3,
      review: { state: 'agreed', round: 1, attempt: 1, messages: [] },
    })]);
    // The attempt that gave up stays unsent; a newer attempt is news again.
    expect(pendingNotifications(loadTodos(home))).toEqual([]);
    const queue = loadTodos(home);
    queue.items[0].review = { state: 'agreed', round: 1, attempt: 2, messages: [] };
    saveTodos(home, queue);
    const events = pendingNotifications(loadTodos(home));
    expect(events.map((event) => event.key)).toEqual(['review-agreed#2']);
    expect(events[0].thread).toBe('thread-1');
  });
});

describe('review master switch', () => {
  const done = (overrides: Partial<TodoItem> = {}): TodoItem => baseItem(1, {
    state: 'done',
    worktreePath: worktreeFor('job-1'),
    branch: 'feat/job-1',
    reviewConfig: { enabled: true },
    notifyThread: 'thread-1',
    ...overrides,
  });
  const reviewOff: TodoDefaults = { agent: 'pi', model: 'litellm/m', effort: null, review: { enabled: false } };
  const running = (overrides: Partial<TodoItem['review']> = {}): TodoItem['review'] => ({
    state: 'running', round: 1, attempt: 1, messages: [], ...overrides,
  });

  it('reads defaults.review.enabled: false as off even for a todo that opted in', () => {
    seed([done()], 2, reviewOff);
    const queue = loadTodos(home);
    expect(resolveReview(queue.items[0], queue).enabled).toBe(false);
    expect(reviewsToStart(queue)).toEqual([]);
    // A per-item `false` still wins over a queue that reviews everything else.
    const optedOut = { ...queue.items[0], reviewConfig: { enabled: false } };
    expect(resolveReview(optedOut, { ...queue, defaults: { review: { enabled: true } } }).enabled).toBe(false);
  });

  it('reports done once instead of waiting for a review that will not run', () => {
    for (const review of [undefined, { state: 'queued' as const, round: 0, attempt: 1, messages: [] }, running()]) {
      seed([done(review ? { review } : {})], 2, reviewOff);
      const events = pendingNotifications(loadTodos(home));
      expect(events.map((event) => event.key)).toEqual(['done#0']);
      expect(events[0].line).toBe(`#1 done · be · branch feat/job-1 · worktree ${worktreeFor('job-1')}`);
      const queue = loadTodos(home);
      queue.items[0].notified = ['done#0'];
      saveTodos(home, queue);
      expect(pendingNotifications(loadTodos(home))).toEqual([]);
    }
  });

  it('settles an open review, stops its child and clears its lock when review is turned off', () => {
    seed([done({ review: running({ pid: 999 }) })], 2, reviewOff);
    fs.writeFileSync(reviewLockPath(home, 1), '999\n');
    const killed: number[] = [];
    const queue = loadTodos(home);
    const settled = settleDisabledReviews(home, queue, (line) => logs.push(line), {
      matches: (id, pid) => id === 1 && pid === 999,
      kill: (pid) => killed.push(pid),
    });
    expect(settled).toEqual([1]);
    expect(killed).toEqual([999]);
    expect(fs.existsSync(reviewLockPath(home, 1))).toBe(false);
    const review = queue.items[0].review;
    expect(review?.state).toBe('idle');
    expect(review?.pid).toBeUndefined();
    expect(queue.items[0].notified).toBeUndefined();
  });

  it('settles a review whose recorded pid now belongs to another process without killing it', () => {
    seed([done({ review: running({ pid: 4242 }) })], 2, reviewOff);
    const killed: number[] = [];
    const queue = loadTodos(home);
    settleDisabledReviews(home, queue, (line) => logs.push(line), {
      matches: () => false,
      kill: (pid) => killed.push(pid),
    });
    expect(killed).toEqual([]);
    expect(queue.items[0].review?.state).toBe('idle');
  });

  it('leaves reviews alone while the queue still reviews', () => {
    seed([done({ review: running({ pid: 999 }) })], 2, {
      agent: 'pi', model: 'litellm/m', effort: null, review: { enabled: true },
    });
    const queue = loadTodos(home);
    expect(settleDisabledReviews(home, queue, (line) => logs.push(line), { matches: () => true })).toEqual([]);
    expect(queue.items[0].review?.state).toBe('running');
  });
});

describe('review display', () => {
  const withReview = (): TodoItem => baseItem(1, {
    state: 'done',
    branch: 'fix/notify-send-id',
    worktreePath: '/w/job-1',
    review: {
      state: 'agreed',
      round: 2,
      messages: [
        { at: '2026-12-03T02:12:00.000Z', from: 'reviewer', kind: 'findings', text: 'send-id còn #', blocking: 2 },
        { at: '2026-12-03T02:20:00.000Z', from: 'main', kind: 'fix', text: 'đã đổi sang [A-Za-z0-9_-]{16,80}' },
        { at: '2026-12-03T02:28:00.000Z', from: 'reviewer', kind: 'verdict', text: 'pass' },
      ],
    },
  });

  it('names the channel that delivered the reply and the per-turn ceiling', () => {
    const item = withReview();
    item.reviewChannel = { via: 'jsonl', source: '/home/vif/.pi/agent/sessions/--w-job-1--/s.jsonl' };
    seed([item], 2, { agent: 'pi', model: 'litellm/m', effort: null, review: { turnTimeoutSeconds: 2400 } });
    const out: string[] = [];
    const original = console.log;
    console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
    try {
      todoCommand(home, {}, ['show', '1']);
    } finally {
      console.log = original;
    }
    expect(out.join('\n')).toContain(
      '↳ đọc jsonl:/home/vif/.pi/agent/sessions/--w-job-1--/s.jsonl  ·  trần 2400s/lượt',
    );
  });

  it('does not invent a channel for a review recorded before channels were kept', () => {
    const item = withReview();
    item.review = { ...item.review!, reviewerTerminal: 'term-rev' };
    seed([item]);
    const lines = todoShowLines(item, loadTodos(home));
    const line = lines.find((l) => l.includes('trần ')) ?? '';
    expect(line).toContain('↳ đọc chưa ghi');
    expect(line).not.toContain('term-rev');
    expect(line).toContain('trần 1800s/lượt');
  });

  it('prints the tree for todo show, and review: - without a review', () => {
    seed([withReview(), baseItem(2, { state: 'done' })]);
    const out: string[] = [];
    const original = console.log;
    console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
    try {
      todoCommand(home, {}, ['show', '1']);
      const text = out.join('\n');
      expect(text).toContain('#1  job-1  done  branch fix/notify-send-id');
      expect(text).toContain('worktree /w/job-1');
      expect(text).toMatch(/└─ review {2}agreed {2}\(attempt \d+, 2 lượt/);
      expect(text).toMatch(/\d\d:\d\d reviewer findings 2 blocking: send-id còn #/);
      expect(text).toContain('main     fix');
      expect(text).toContain('⇒ reviewer pass + worker xác nhận');

      out.length = 0;
      todoCommand(home, {}, ['show', '2']);
      expect(out.join('\n')).toContain('review: -');
    } finally {
      console.log = original;
    }
  });

  it('shows the last activity mark next to the review log', () => {
    const item = baseItem(1, {
      state: 'done',
      review: {
        state: 'running',
        round: 1,
        attempt: 2,
        messages: [],
        logPath: '/tmp/review-1-2.log',
        lastSeenAt: '2026-12-07T10:00:05.000Z',
      },
    });
    const lines = todoShowLines(item).join('\n');
    expect(lines).toContain('log /tmp/review-1-2.log');
    expect(lines).toContain('seen 10:00:05');
  });

  it('shows a blocked review with its reason', () => {
    const item = withReview();
    item.review = { ...item.review!, state: 'blocked', error: 'review did not agree within 2 round(s)' };
    seed([item]);
    const lines = todoShowLines(item);
    expect(lines.join('\n')).toContain('review  blocked');
    expect(lines.join('\n')).toContain('✗ review did not agree within 2 round(s)');
    expect(lines.join('\n')).toContain('⇒ dừng');
  });

  it('puts review in todo list --json and a short column in the table', () => {
    seed([withReview(), baseItem(2, { state: 'done' })]);
    const out: string[] = [];
    const original = console.log;
    console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
    try {
      todoCommand(home, { json: true }, ['list']);
      const items = JSON.parse(out.join('\n')).items as { id: number; review?: { state: string } }[];
      expect(items[0].review?.state).toBe('agreed');
      expect(items[1].review).toBeUndefined();

      out.length = 0;
      todoCommand(home, {}, ['list']);
      const table = out.join('\n');
      expect(table).toMatch(/\breview\b/);
      expect(table).toContain('agreed');
    } finally {
      console.log = original;
    }
  });
});

/** A pass-level fake: one main terminal, one reviewer launch, replies keyed by handle. */
function reviewOrcaPass(options: {
  replies?: Record<string, string[]>;
  failSend?: string | null;
} = {}): { run: OrcaRun; launches: string[][] } {
  const launches: string[][] = [];
  const queue = new Map(Object.entries(options.replies ?? {}).map(([key, value]) => [key, [...value]]));
  const current: Record<string, string> = {};
  const terminals = [{ handle: 'term-main', connected: true, writable: true, agentIdentity: 'pi' }];
  let nonce = '';
  const run: OrcaRun = (_cmd, args) => {
    if (args[0] === 'repo' && args[1] === 'list') {
      return JSON.stringify({ ok: true, result: { repos: [{ id: 'repo-be', path: repoDir }] } });
    }
    if (args[0] === 'agent' && args[1] === 'list') return JSON.stringify({ ok: true, result: { agents: [] } });
    if (args[0] === 'terminal' && args[1] === 'list') return JSON.stringify({ ok: true, result: { terminals } });
    if (args[0] === 'terminal' && args[1] === 'send') {
      if (options.failSend) throw new Error(options.failSend);
      nonce = askedNonce(args[args.indexOf('--text') + 1]) || nonce;
      const handle = args[args.indexOf('--terminal') + 1];
      current[handle] = queue.get(handle)?.shift() ?? '';
      return JSON.stringify({ ok: true, result: {} });
    }
    if (args[0] === 'terminal' && args[1] === 'read') {
      const handle = args[args.indexOf('--terminal') + 1];
      const tail = withNonce(current[handle] ?? '', nonce);
      return JSON.stringify({
        ok: true,
        result: { terminal: { handle, status: 'running', tail: tail.split('\n'), nextCursor: 3 } },
      });
    }
    if (args[0] === 'agent' && args[1] === 'read') {
      return JSON.stringify({ ok: false, error: { code: 'agent_no_transcript', message: 'no transcript' } });
    }
    if (args[0] === 'agent' && args[1] === 'launch') {
      launches.push(args);
      nonce = askedNonce(args[args.indexOf('--prompt') + 1]) || nonce;
      terminals.push({ handle: 'term-rev', connected: true, writable: true, agentIdentity: 'pi' });
      current['term-rev'] = queue.get('term-rev')?.shift() ?? '';
      return JSON.stringify({
        ok: true,
        result: {
          launch: {
            outcome: { kind: 'terminal', handle: 'term-rev', sessionId: 's-rev' },
            prompt: { outcome: 'handed-to-terminal' },
            receipt: { detail: 'started in a terminal' },
          },
        },
      });
    }
    if (args[0] === 'worktree' && args[1] === 'create') {
      const name = created(args);
      const worktreePath = worktreeFor(name);
      return JSON.stringify({
        ok: true,
        result: {
          worktree: { id: `repo-be::${worktreePath}`, path: worktreePath, branch: `refs/heads/${name}` },
          launch: { outcome: { kind: 'terminal', handle: `term-${name}` }, prompt: { outcome: 'handed-to-terminal' } },
        },
      });
    }
    throw new Error(`unexpected Orca call: ${args.join(' ')}`);
  };
  return { run, launches };
}

describe('timetable', () => {
  const readYaml = (): Record<string, unknown> =>
    YAML.parse(fs.readFileSync(todosPath(home), 'utf-8')) as Record<string, unknown>;

  it('accepts the documented interval bounds and rejects anything outside them', () => {
    seed([]);
    updateQueueSettings(home, { timer: { intervalSeconds: 30 } });
    expect(loadTodos(home).timer).toEqual({ intervalSeconds: 30 });
    updateQueueSettings(home, { timer: { intervalSeconds: 900 } });
    expect(loadTodos(home).timer).toEqual({ intervalSeconds: 900 });

    for (const bad of [29, 901, 90.5]) {
      expect(() => updateQueueSettings(home, { timer: { intervalSeconds: bad } })).toThrow(/between 30 and 900 seconds/);
      expect(loadTodos(home).timer).toEqual({ intervalSeconds: 900 });
    }
  });

  it('rejects a malformed window and leaves the saved schedule untouched', () => {
    seed([]);
    updateQueueSettings(home, { timer: { intervalSeconds: 60, window: '08:00-18:00' } });
    for (const bad of ['8-18', '08:00', '25:00-26:00', '08:00-18:00:00', '0800-1800']) {
      expect(() => updateQueueSettings(home, { timer: { window: bad } })).toThrow(/HH:MM-HH:MM/);
      expect(loadTodos(home).timer).toEqual({ intervalSeconds: 60, window: '08:00-18:00' });
    }
  });

  it('keeps an overnight window and treats a blank one as 24/7', () => {
    seed([]);
    updateQueueSettings(home, { timer: { intervalSeconds: 45, window: ' 22:00-06:00 ' } });
    expect(loadTodos(home).timer).toEqual({ intervalSeconds: 45, window: '22:00-06:00' });

    updateQueueSettings(home, { timer: { window: '   ' } });
    expect(loadTodos(home).timer).toEqual({ intervalSeconds: 45 });
    updateQueueSettings(home, { timer: { intervalSeconds: null } });
    expect(loadTodos(home).timer).toBeUndefined();
    expect(readYaml().timer).toBeUndefined();
  });

  it('clears the whole block with timer: null and keeps item data', () => {
    seed([baseItem(1)]);
    // An empty patch creates no block at all, which is what an old reader would choke on.
    updateQueueSettings(home, { timer: {} });
    expect(loadTodos(home).timer).toBeUndefined();
    expect(readYaml().timer).toBeUndefined();

    updateQueueSettings(home, { timer: { intervalSeconds: 30, window: '08:00-18:00' } });
    // A named field merges; a patch with no fields keeps the rest untouched.
    updateQueueSettings(home, { timer: {} });
    expect(loadTodos(home).timer).toEqual({ intervalSeconds: 30, window: '08:00-18:00' });
    updateQueueSettings(home, { timer: { window: null } });
    expect(loadTodos(home).timer).toEqual({ intervalSeconds: 30 });

    updateQueueSettings(home, { timer: null });
    expect(loadTodos(home).timer).toBeUndefined();
    expect(readYaml().timer).toBeUndefined();
    expect(loadTodos(home).items.map((i) => i.id)).toEqual([1]);
  });

  it('names the file and the offending value when the YAML carries a bad timer', () => {
    fs.writeFileSync(todosPath(home), YAML.stringify({ version: 1, maxParallel: 2, timer: { intervalSeconds: 5 }, items: [] }));
    expect(() => loadTodos(home)).toThrow(new RegExp(`${todosPath(home).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: timer\\.intervalSeconds`));
    expect(() => loadTodos(home)).toThrow(/got 5/);
  });

  it('loads a 0.9.0 queue with no timer block and never adds one to an unrelated save', () => {
    fs.writeFileSync(
      todosPath(home),
      YAML.stringify({ version: 1, maxParallel: 2, defaults: { agent: 'pi', model: 'litellm/m', effort: null }, items: [] }),
    );
    expect(loadTodos(home).timer).toBeUndefined();
    updateQueueSettings(home, { maxParallel: 3 });
    expect(readYaml().timer).toBeUndefined();
    expect(readYaml().maxParallel).toBe(3);
  });

  it('rejects an invalid timer in todos.yaml instead of silently dropping it', () => {
    fs.writeFileSync(todosPath(home), YAML.stringify({ version: 1, maxParallel: 2, timer: { intervalSeconds: 5 }, items: [] }));
    expect(() => loadTodos(home)).toThrow(/between 30 and 900 seconds/);
    fs.writeFileSync(todosPath(home), YAML.stringify({ version: 1, maxParallel: 2, timer: { window: '8-18' }, items: [] }));
    expect(() => loadTodos(home)).toThrow(/HH:MM-HH:MM/);
  });

  it('resolves absent fields to 90s and 24/7', () => {
    expect(resolveTimer(undefined)).toEqual({ intervalSeconds: 90, window: null });
    expect(resolveTimer({})).toEqual({ intervalSeconds: 90, window: null });
    expect(resolveTimer({ intervalSeconds: 30 })).toEqual({ intervalSeconds: 30, window: null });
  });

  it('counts an overnight window as inside after the start and before the end', () => {
    const at = (time: string): Date => new Date(`2026-12-04T${time}:00`);
    expect(isWithinWindow('22:00-06:00', at('23:30'))).toBe(true);
    expect(isWithinWindow('22:00-06:00', at('00:00'))).toBe(true);
    expect(isWithinWindow('22:00-06:00', at('05:59'))).toBe(true);
    // The end is exclusive, so 06:00 is already outside.
    expect(isWithinWindow('22:00-06:00', at('06:00'))).toBe(false);
    expect(isWithinWindow('22:00-06:00', at('21:59'))).toBe(false);
    expect(isWithinWindow('22:00-06:00', at('12:00'))).toBe(false);
    expect(isWithinWindow('08:00-18:00', at('08:00'))).toBe(true);
    expect(isWithinWindow('08:00-18:00', at('18:00'))).toBe(false);
    expect(isWithinWindow('00:00-00:00', at('13:00'))).toBe(true);
  });

  it('CLI todo timer show/set round-trips', () => {
    seed([]);
    const out: string[] = [];
    const original = console.log;
    console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
    try {
      todoCommand(home, {}, ['timer', 'show']);
      expect(out).toEqual([`file: ${todosPath(home)}`, 'interval: 90s', 'window: 24/7']);

      out.length = 0;
      todoCommand(home, { interval: '60', window: '08:00-18:00' }, ['timer', 'set']);
      expect(out.at(-1)).toBe('timer saved: interval 60s, window 08:00-18:00');
      expect(loadTodos(home).timer).toEqual({ intervalSeconds: 60, window: '08:00-18:00' });

      out.length = 0;
      todoCommand(home, {}, ['timer', 'show']);
      expect(out).toEqual([`file: ${todosPath(home)}`, 'interval: 60s', 'window: 08:00-18:00']);

      out.length = 0;
      todoCommand(home, { window: 'off' }, ['timer', 'set']);
      expect(out.at(-1)).toBe('timer saved: interval 60s, window 24/7');
      expect(loadTodos(home).timer).toEqual({ intervalSeconds: 60 });

      expect(() => todoCommand(home, { interval: '29' }, ['timer', 'set'])).toThrow(/--interval must be an integer between 30 and 900/);
      expect(() => todoCommand(home, { window: '8-18' }, ['timer', 'set'])).toThrow(/HH:MM-HH:MM/);
      expect(() => todoCommand(home, {}, ['timer', 'set'])).toThrow(/usage: intec todo timer/);
      expect(() => todoCommand(home, {}, ['timer'])).toThrow(/usage: intec todo timer/);
      expect(loadTodos(home).timer).toEqual({ intervalSeconds: 60 });
    } finally {
      console.log = original;
    }
  });
});

describe('review progress, protocol reminders and resume context', () => {
  const wt = (): string => worktreeFor('job-1');
  const finished = (overrides: Partial<TodoItem> = {}): TodoItem => baseItem(1, {
    state: 'done',
    worktreePath: wt(),
    branch: 'feat/job-1',
    orcaSessionId: 's-main',
    ...overrides,
  });
  const seedReview = (items: TodoItem[], review: ReviewConfig = {}): void => seed(
    items,
    2,
    { agent: 'pi', model: 'litellm/m', effort: null, review: { agent: 'pi', ...review } },
  );
  const findings = (blocking: number, text = 'thiếu test cho send-id'): string =>
    `<intec-mail kind="findings" blocking="${blocking}">\n${text}\n</intec-mail>`;
  const verdict = (pass: boolean): string =>
    `<intec-mail kind="verdict">\n${pass ? 'pass' : 'fail'}: còn điểm\n</intec-mail>`;
  const fix = (text = 'đã thêm test'): string => `<intec-mail kind="fix">\n${text}\n</intec-mail>`;
  const answer = (text = 'đồng ý'): string => `<intec-mail kind="answer">\n${text}\n</intec-mail>`;

  interface PiFake {
    run: OrcaRun;
    clock: number;
    sleeps: number;
    /** Every wait the harness asked for, in order: a poll and a retry both land here. */
    sleepMs: number[];
    sends: { terminal: string; text: string }[];
    launches: string[][];
    reviewerFile: string;
    mainFile: string;
    nonce: () => string;
    /** The two reminders intec types when a turn ends without a mail block. */
    reminderSends: () => { terminal: string; text: string }[];
    reviewer: (text: string, stopReason?: string) => void;
    worker: (text: string, stopReason?: string) => void;
    /** A reviewer turn pi ended abnormally, with the provider error it recorded. */
    reviewerError: (errorMessage: string, stopReason?: string) => void;
    /** A line that is not a turn at all (the advisor summary pi writes as `custom_message`). */
    custom: () => void;
    /** An assistant entry with thinking only: a draft, never activity. */
    thinking: () => void;
    storedReviewer?: boolean;
  }

  /**
   * A pi-shaped review: both sessions answer only in their own session file, and a test drives the
   * writer from the (virtual) clock, so a poll that shows no activity is deterministic.
   */
  function piFake(options: {
    onSend?: (terminal: string, text: string, fake: PiFake) => void;
    onSleep?: (n: number, fake: PiFake) => void;
    /** Runs right after the reviewer launch, so a test can script the first turn of that session. */
    afterLaunch?: (fake: PiFake) => void;
    /** Terminal screen the harness falls back to when no session file is found. */
    screen?: (n: number, terminal: string, fake: PiFake) => string[];
    failReads?: number;
    noSession?: boolean;
    storedReviewer?: boolean;
  } = {}): PiFake {
    const dir = path.join(home, '.pi', 'agent', 'sessions', piSessionDirName(wt()));
    if (!options.noSession) fs.mkdirSync(dir, { recursive: true });
    const reviewerFile = path.join(dir, 'term-rev.jsonl');
    const mainFile = path.join(dir, 'term-main.jsonl');
    const terminals: { handle: string; connected: boolean; writable: boolean; agentIdentity: string }[] = [
      { handle: 'term-main', connected: true, writable: true, agentIdentity: 'pi' },
      ...(options.storedReviewer
        ? [{ handle: 'term-rev', connected: true, writable: true, agentIdentity: 'pi' }]
        : []),
    ];
    let nonce = '';
    let reads = 0;
    const appendLine = (file: string, line: unknown): void => {
      if (options.noSession) return;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${JSON.stringify(line)}\n`);
    };
    const appendAssistant = (file: string, text: string, stopReason?: string): void => {
      appendLine(file, {
        type: 'message',
        message: {
          role: 'assistant',
          stopReason,
          content: [{ type: 'text', text: withNonce(text, nonce) }],
        },
      });
    };
    const fake: PiFake = {
      clock: 0,
      sleeps: 0,
      sleepMs: [],
      sends: [],
      launches: [],
      reviewerFile,
      mainFile,
      nonce: () => nonce,
      reminderSends: () => fake.sends.filter((send) => send.text.includes('thiếu khối mail')),
      reviewer: (text, stopReason = 'stop') => appendAssistant(reviewerFile, text, stopReason),
      worker: (text, stopReason = 'stop') => appendAssistant(mainFile, text, stopReason),
      reviewerError: (errorMessage, stopReason = 'error') => appendLine(reviewerFile, {
        type: 'message',
        message: { role: 'assistant', stopReason, errorMessage, content: [] },
      }),
      custom: () => appendLine(reviewerFile, {
        type: 'custom_message', customType: 'summary', content: 'advisor summary',
      }),
      thinking: () => appendLine(reviewerFile, {
        type: 'message', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'draft' }] },
      }),
      run: null as unknown as OrcaRun,
      ...(options.storedReviewer ? { storedReviewer: true } : {}),
    };
    fake.run = (_cmd, args) => {
      const [first, second] = args;
      if (first === 'repo' && second === 'list') {
        return JSON.stringify({ ok: true, result: { repos: [{ id: 'repo-be', path: repoDir }] } });
      }
      if (first === 'agent' && second === 'list') return JSON.stringify({ ok: true, result: { agents: [] } });
      if (first === 'terminal' && second === 'list') {
        return JSON.stringify({ ok: true, result: { terminals } });
      }
      if (first === 'agent' && second === 'read') {
        return JSON.stringify({ ok: false, error: { code: 'agent_no_transcript', message: 'pi has no transcript' } });
      }
      if (first === 'agent' && second === 'launch') {
        fake.launches.push(args);
        const prompt = args[args.indexOf('--prompt') + 1];
        nonce = askedNonce(prompt) || nonce;
        if (!terminals.some((terminal) => terminal.handle === 'term-rev')) {
          terminals.push({ handle: 'term-rev', connected: true, writable: true, agentIdentity: 'pi' });
        }
        // pi records the delivered prompt as the user turn of the new session.
        appendLine(reviewerFile, { type: 'message', message: { role: 'user', content: [{ type: 'text', text: prompt }] } });
        options.afterLaunch?.(fake);
        return JSON.stringify({
          ok: true,
          result: {
            launch: {
              outcome: { kind: 'terminal', handle: 'term-rev', sessionId: null },
              prompt: { outcome: 'handed-to-terminal' },
              receipt: { detail: 'started in a terminal' },
              operationId: 'op-rev',
            },
          },
        });
      }
      if (first === 'terminal' && second === 'send') {
        const terminal = args[args.indexOf('--terminal') + 1];
        const text = args[args.indexOf('--text') + 1];
        nonce = askedNonce(text) || nonce;
        fake.sends.push({ terminal, text });
        appendLine(terminal === 'term-rev' ? reviewerFile : mainFile, {
          type: 'message', message: { role: 'user', content: [{ type: 'text', text }] },
        });
        options.onSend?.(terminal, text, fake);
        return JSON.stringify({ ok: true, result: {} });
      }
      if (first === 'terminal' && second === 'read') {
        reads += 1;
        if (options.failReads !== undefined && reads <= options.failReads) throw new Error('terminal is busy');
        const terminal = args[args.indexOf('--terminal') + 1];
        const tail = options.screen?.(reads, terminal, fake) ?? [];
        return JSON.stringify({ ok: true, result: { terminal: { handle: terminal, status: 'running', tail, nextCursor: reads } } });
      }
      throw new Error(`unexpected Orca call: ${args.join(' ')}`);
    };
    return fake;
  }

  /** Runs one review against a virtual clock that only moves when the harness waits. */
  function reviewWithClock(fake: PiFake, options: {
    timeoutMs?: number;
    pollMs?: number;
    onSleep?: (n: number, fake: PiFake) => void;
  } = {}): TodoItem {
    return reviewTodo(home, 1, {
      run: fake.run,
      cmd: 'orca-ide',
      reviewSleep: (ms) => {
        fake.clock += ms;
        fake.sleeps += 1;
        fake.sleepMs.push(ms);
        options.onSleep?.(fake.sleeps, fake);
      },
      reviewPollMs: options.pollMs ?? 10,
      reviewTimeoutMs: options.timeoutMs ?? 1000,
      now: () => fake.clock,
      log: (line) => logs.push(line),
    });
  }

  it('blocks on the idle timeout when the reviewer never writes', () => {
    const fake = piFake();
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 2 } })]);
    expect(() => reviewWithClock(fake)).toThrow(/showed no activity within 1s/);
    expect(fake.clock).toBe(1000);
    expect(fake.sends).toEqual([]);
    const item = loadTodos(home).items[0];
    expect(item.review?.state).toBe('blocked');
    expect(item.review?.error).toContain('no review mail block');
  });

  it('retries a retryable upstream failure three times, then blocks with the real error', () => {
    const fake = piFake({ afterLaunch: (self) => self.reviewerError('502 {"retryable":true}') });
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 2 } })]);
    expect(() => reviewWithClock(fake)).toThrow(/stopReason "error"/);
    // A doubling backoff, and the poll interval is not a retry: three waits, then the fourth poll.
    expect(fake.sleepMs.filter((ms) => ms !== 10)).toEqual([1000, 2000, 4000]);
    const item = loadTodos(home).items[0];
    expect(item.review?.state).toBe('blocked');
    expect(item.review?.error).toContain('502 {"retryable":true}');
  });

  it('caps a provider retry_after of ten minutes at two minutes', () => {
    const fake = piFake({ afterLaunch: (self) => self.reviewerError('503 {"retryable":true,"retry_after":600}') });
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 2 } })]);
    expect(() => reviewWithClock(fake)).toThrow(/stopReason "error"/);
    expect(fake.sleepMs.filter((ms) => ms !== 10)).toEqual([120_000, 120_000, 120_000]);
    const item = loadTodos(home).items[0];
    expect(item.review?.error).toContain('503');
  });

  it('reminds a failure a retry cannot fix, then blocks with the real error', () => {
    const message = 'ENOENT: no such file or directory, open src/x.ts';
    const fake = piFake();
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 2 } })]);
    expect(() => reviewWithClock(fake, {
      onSleep: (_n, state) => state.reviewerError(message),
    })).toThrow(/ENOENT/);
    // A failure a retry cannot fix is never waited out; it earns the protocol reminder instead.
    expect(fake.sleepMs.filter((ms) => ms !== 10)).toEqual([]);
    const item = loadTodos(home).items[0];
    expect(item.review?.state).toBe('blocked');
    expect(item.review?.error).toContain('ENOENT: no such file or directory');
    expect(item.review?.error).toContain('stopReason "error"');
  });

  it('renews the wait while the reviewer keeps writing message entries', () => {
    const fake = piFake({
      onSend: (terminal, text) => {
        if (terminal === 'term-main' && text.includes('[review kết luận]')) fake.worker(answer());
      },
    });
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 2 } })]);
    const item = reviewWithClock(fake, {
      timeoutMs: 600_000,
      pollMs: 100_000,
      onSleep: (n) => {
        if (n <= 10) fake.reviewer('đang chạy tool', 'toolUse');
        else if (n === 11) fake.reviewer(verdict(true));
      },
    });
    // The wait went well past the idle timeout because the session kept moving.
    expect(fake.clock).toBeGreaterThan(600_000);
    expect(item.review?.state).toBe('agreed');
    expect(fake.reminderSends()).toEqual([]);
  });

  it('does not renew the wait for custom or thinking-only lines', () => {
    const fake = piFake();
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 2 } })]);
    expect(() => reviewWithClock(fake, {
      onSleep: (n) => {
        if (n > 60) return;
        fake.custom();
        fake.thinking();
      },
    })).toThrow(/showed no activity within 1s/);
    expect(fake.clock).toBe(1000);
  });

  it('renews past the tail window with the activity fingerprint, not the entry count', () => {
    const fake = piFake({
      onSend: (terminal, text) => {
        if (terminal === 'term-main' && text.includes('[review kết luận]')) fake.worker(answer());
      },
    });
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 2 } })]);
    // A session already longer than the tail window: the count inside it saturates, so only the
    // fingerprint of the newest activity can still tell that this party keeps working.
    const activity = (id: string, at: string, text: string): string => JSON.stringify({
      type: 'message',
      id,
      timestamp: at,
      message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text }] },
    });
    fs.mkdirSync(path.dirname(fake.reviewerFile), { recursive: true });
    const filler = Array.from({ length: 520 }, (_unused, i) => activity(`old-${i}`, `2026-12-04T00:00:00.${String(i).padStart(3, '0')}Z`, `việc cũ ${i}`));
    fs.appendFileSync(fake.reviewerFile, `${filler.join('\n')}\n`);
    const item = reviewWithClock(fake, {
      timeoutMs: 600_000,
      pollMs: 100_000,
      onSleep: (n) => {
        fs.appendFileSync(fake.reviewerFile, `${activity(`new-${n}`, `2026-12-04T01:00:00.${String(n).padStart(3, '0')}Z`, `việc mới ${n}`)}\n`);
        if (n === 10) fake.reviewer(verdict(true));
      },
    });
    // Ten renewals can only happen if the fingerprint moved while the window stayed full.
    expect(fake.clock).toBeGreaterThan(600_000);
    expect(item.review?.state).toBe('agreed');
  });

  it('never renews a party wait with the other party activity', () => {
    const fake = piFake();
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 2 } })]);
    expect(() => reviewWithClock(fake, {
      // The worker keeps writing in its own session while the reviewer is the one being awaited.
      onSleep: (_n, state) => state.worker('worker vẫn đang chạy tool', 'toolUse'),
    })).toThrow(/reviewer of todo #1 sent no review mail block with nonce .* showed no activity within 1s/);
    expect(fake.clock).toBe(1000);
  });

  it('does not renew the wait for a terminal that only repaints the same screen', () => {
    const fake = piFake({ noSession: true, screen: () => ['⠋ đang review', '• đọc diff'] });
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 2 } })]);
    expect(() => reviewWithClock(fake)).toThrow(/showed no activity within 1s/);
    expect(fake.clock).toBe(1000);
  });

  it('renews the wait when the terminal shows a genuinely new line', () => {
    const fake = piFake({
      noSession: true,
      screen: (n, terminal, state) => {
        if (terminal === 'term-main') {
          const acked = state.sends.some((send) => send.terminal === 'term-main' && send.text.includes('[review kết luận]'));
          return acked ? [withNonce(answer(), state.nonce())] : [];
        }
        if (n >= 10) return [`progress ${n}`, withNonce(verdict(true), state.nonce())];
        return [`progress ${n}`];
      },
    });
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 2 } })]);
    const item = reviewWithClock(fake, { timeoutMs: 600_000, pollMs: 100_000 });
    expect(fake.clock).toBeGreaterThan(600_000);
    expect(item.review?.state).toBe('agreed');
  });

  it('stops at the hard cap even while the reviewer keeps working', () => {
    const fake = piFake();
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 2 } })]);
    expect(() => reviewWithClock(fake, {
      timeoutMs: 600_000,
      pollMs: 600_000,
      onSleep: (_n, state) => state.reviewer('vẫn đang chạy tool', 'toolUse'),
    })).toThrow(/hard cap 7200s/);
    expect(fake.clock).toBe(7_200_000);
  });

  it('never extends a deliberately tiny timeout past its own value', () => {
    const fake = piFake();
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 2 } })]);
    expect(() => reviewWithClock(fake, {
      timeoutMs: 60_000,
      pollMs: 10_000,
      onSleep: (_n, state) => state.reviewer('vẫn đang chạy tool', 'toolUse'),
    })).toThrow(/within 60s/);
    expect(fake.clock).toBe(60_000);
  });

  it('keeps polling through one or two read hiccups instead of blocking', () => {
    const fake = piFake({
      noSession: true,
      failReads: 2,
      screen: (_n, terminal, state) => {
        if (terminal === 'term-main') {
          const acked = state.sends.some((send) => send.terminal === 'term-main' && send.text.includes('[review kết luận]'));
          return acked ? [withNonce(answer(), state.nonce())] : [];
        }
        return [withNonce(verdict(true), state.nonce())];
      },
    });
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 2 } })]);
    const item = reviewWithClock(fake);
    expect(item.review?.state).toBe('agreed');
  });

  it('reminds twice when a pi turn stops without the mail block, then blocks at once', () => {
    const fake = piFake();
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 2 } })]);
    expect(() => reviewWithClock(fake, {
      onSleep: (n, state) => {
        if (n <= 3) state.reviewer('xong rồi, không có mail');
      },
    })).toThrow(/without <intec-mail> after 2 reminders/);
    expect(fake.reminderSends()).toHaveLength(2);
    // The block came from the protocol, not from the idle window.
    expect(fake.clock).toBeLessThan(1000);
    expect(loadTodos(home).items[0].review?.state).toBe('blocked');
  });

  it('does not remind a turn that ended only because it called a tool', () => {
    const fake = piFake({
      onSend: (terminal, text) => {
        if (terminal === 'term-main' && text.includes('[review kết luận]')) fake.worker(answer());
      },
    });
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 2 } })]);
    const item = reviewWithClock(fake, {
      onSleep: (n, state) => {
        if (n <= 5) state.reviewer('gọi tool', 'toolUse');
        if (n === 6) state.reviewer(verdict(true));
      },
    });
    expect(fake.reminderSends()).toEqual([]);
    expect(item.review?.state).toBe('agreed');
  });

  it('accepts a block that arrived together with the turn ending', () => {
    const fake = piFake({
      onSend: (terminal, text) => {
        if (terminal === 'term-main' && text.includes('[review kết luận]')) fake.worker(answer());
      },
    });
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 2 } })]);
    const item = reviewWithClock(fake, { onSleep: (n, state) => { if (n === 1) state.reviewer(verdict(true)); } });
    expect(fake.reminderSends()).toEqual([]);
    expect(item.review?.state).toBe('agreed');
  });

  it('never reminds on the stop of an earlier turn when the reviewer is reused', () => {
    const fake = piFake({
      storedReviewer: true,
      onSend: (terminal, text) => {
        if (terminal === 'term-main' && text.includes('[review kết luận]')) fake.worker(answer());
      },
    });
    const previous = [
      { type: 'message', message: { role: 'user', content: '[intec-review vòng 1 nonce deadbeefdeadbeef]' } },
      { type: 'message', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'lượt trước đã xong' }] } },
    ];
    fs.mkdirSync(path.dirname(fake.reviewerFile), { recursive: true });
    fs.writeFileSync(fake.reviewerFile, `${previous.map((entry) => JSON.stringify(entry)).join('\n')}\n`);
    seedReview([finished({
      reviewConfig: { enabled: true, rounds: 2 },
      reviewOrcaSessionId: null,
      review: { state: 'running', round: 1, attempt: 1, messages: [], reviewerTerminal: 'term-rev' },
    })]);
    const item = reviewWithClock(fake, { onSleep: (n, state) => { if (n === 1) state.reviewer(verdict(true)); } });
    expect(fake.reminderSends()).toEqual([]);
    expect(item.review?.state).toBe('agreed');
  });

  it('still reads the stopReason when a custom line follows the assistant turn', () => {
    const fake = piFake({
      onSend: (terminal, text) => {
        if (terminal === 'term-main' && text.includes('[review kết luận]')) fake.worker(answer());
        if (terminal !== 'term-rev' || !text.includes('thiếu khối mail')) return;
        fake.reviewer(verdict(true));
      },
    });
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 2 } })]);
    const item = reviewWithClock(fake, {
      onSleep: (n, state) => {
        if (n !== 1) return;
        state.reviewer('xong mà quên mail');
        state.custom();
      },
    });
    expect(fake.reminderSends()).toHaveLength(1);
    expect(item.review?.state).toBe('agreed');
  });

  it('reminds an abnormal stopReason twice, then blocks with the stop reason', () => {
    for (const reason of ['aborted', 'error', 'length']) {
      const fake = piFake();
      seedReview([finished({ reviewConfig: { enabled: true, rounds: 2 } })]);
      expect(() => reviewWithClock(fake, {
        onSleep: (_n, state) => state.reviewerError(`guard chặn node_modules (${reason})`, reason),
      })).toThrow(new RegExp(`stopReason "${reason}"`));
      const reminders = fake.sends.filter((send) => send.text.includes('kết thúc bất thường'));
      expect(reminders).toHaveLength(2);
      expect(reminders.every((send) => send.terminal === 'term-rev')).toBe(true);
      // The reminder carries the live nonce and names the paths the pi guard refuses.
      expect(reminders[0].text).toContain(fake.nonce());
      expect(reminders[0].text).toContain('node_modules');
      expect(reminders[0].text).toContain('<intec-mail nonce="<nonce>"');
      const item = loadTodos(home).items[0];
      expect(item.review?.state).toBe('blocked');
      expect(item.review?.error).toContain(`stopReason "${reason}"`);
      expect(item.review?.error).toContain('guard chặn node_modules');
    }
  });

  it('tells the reviewer which paths to stay out of before it starts', () => {
    const prompt = buildReviewPrompt(
      baseItem(1, { state: 'done', worktreePath: '/w/job-1' }),
      { enabled: true, rounds: 2, agent: 'pi', model: 'litellm/m', effort: null },
    );
    expect(prompt).toContain('Chỉ đọc trong repo: src/, tests/, plans/ và docs/');
    for (const dir of ['node_modules', 'dist', 'build', '.next', 'coverage']) expect(prompt).toContain(dir);
    expect(prompt).toContain('git show');
  });

  it('attaches to a reviewer that is still open instead of launching a second one', () => {
    const fake = piFake({
      storedReviewer: true,
      onSend: (terminal, text) => {
        if (terminal === 'term-main' && text.includes('[review kết luận]')) fake.worker(answer());
      },
    });
    seedReview([finished({
      reviewConfig: { enabled: true, rounds: 2 },
      review: {
        state: 'running', round: 1, attempt: 1, messages: [], reviewerTerminal: 'term-rev',
        startedAt: '2026-12-07T09:00:00.000Z', logPath: reviewLogPath(home, 1, 1),
      },
    })]);
    const item = reviewWithClock(fake, { onSleep: (n, state) => { if (n === 1) state.reviewer(verdict(true)); } });
    // The record was still `running`, so its conversation is continued, never duplicated.
    expect(fake.launches).toEqual([]);
    expect(item.review?.state).toBe('agreed');
    expect(item.review?.attempt).toBe(2);
    expect(item.review?.logPath).toBe(reviewLogPath(home, 1, 2));
  });

  it('resets the reminder counter for a new round', () => {
    let reminders = 0;
    const fake = piFake({
      onSend: (terminal, text) => {
        if (terminal === 'term-main') {
          if (text.includes('[review vòng 1/2] Reviewer gửi')) fake.worker(fix());
          if (text.includes('[review kết luận]')) fake.worker(answer());
          return;
        }
        if (text.includes('thiếu khối mail')) {
          reminders += 1;
          if (reminders === 1) fake.reviewer('quên mail lần nữa');
          else if (reminders === 2) fake.reviewer(findings(1));
          else fake.reviewer(verdict(true));
          return;
        }
        if (text.includes('[review vòng 2/2]')) fake.reviewer('quên mail ở vòng hai');
      },
    });
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 2 } })]);
    const item = reviewWithClock(fake, { onSleep: (n, state) => { if (n === 1) state.reviewer('quên mail'); } });
    // Two reminders in round 1 must never stop round 2 from getting its own first reminder.
    expect(fake.reminderSends()).toHaveLength(3);
    expect(item.review?.state).toBe('agreed');
  });

  it('blocks cleanly when the terminal is gone before a reminder can be typed', () => {
    const fake = piFake({
      onSend: (_terminal, text) => {
        if (text.includes('thiếu khối mail')) throw new Error('terminal term-rev is gone');
      },
    });
    seedReview([finished({ reviewConfig: { enabled: true, rounds: 2 } })]);
    expect(() => reviewWithClock(fake, {
      onSleep: (n, state) => { if (n === 1) state.reviewer('xong rồi'); },
    })).toThrow(/closed its terminal before answering/);
    expect(loadTodos(home).items[0].review?.error).not.toContain('terminal term-rev is gone');
  });

  it('quotes earlier findings into a resumed attempt without repeating an old nonce', () => {
    const oldNonce = 'deadbeefdeadbeef';
    const messages: TodoMail[] = Array.from({ length: 20 }, (_, i) => ({
      at: `2026-12-03T0${i % 10}:00:00.000Z`,
      from: i % 2 === 0 ? 'reviewer' : 'main',
      kind: i % 2 === 0 ? 'findings' : 'fix',
      text: `nonce="${oldNonce}" điểm ${i} ${'x'.repeat(400)}`,
      ...(i % 2 === 0 ? { blocking: 1 } : {}),
    }));
    const fake = piFake();
    seedReview([finished({
      reviewConfig: { enabled: true, rounds: 2 },
      review: { state: 'blocked', round: 2, attempt: 1, messages },
    })]);
    expect(() => reviewWithClock(fake)).toThrow(/review blocked/);
    const prompt = fake.launches[0][fake.launches[0].indexOf('--prompt') + 1];
    expect(prompt).toContain('Lịch sử từ các attempt trước');
    expect(prompt).toContain('KHÔNG coi là kết luận hiện tại');
    expect(prompt).toContain('attempt=2');
    expect(prompt).not.toContain(oldNonce);
    const from = prompt.indexOf('Lịch sử từ các attempt trước');
    // The protocol starts right after the history; only the section is budgeted.
    const to = prompt.indexOf('\n\nNonce của lượt này', from);
    expect(from).toBeGreaterThan(-1);
    expect(to).toBeGreaterThan(from);
    expect(to - from).toBeLessThanOrEqual(REVIEW_HISTORY_BUDGET);
    // The live nonce is printed after the history, and it is the only one that counts.
    const liveNonce = askedNonce(prompt);
    expect(liveNonce).toMatch(/^[0-9a-f]{16}$/);
    expect(prompt.slice(to)).toContain(liveNonce);
    // Nothing the earlier attempt wrote is dropped from the queue.
    expect(loadTodos(home).items[0].review?.messages).toHaveLength(messages.length);
  });

  it('keeps every earlier message in the queue and in todo show', () => {
    const messages: TodoMail[] = [
      { at: '2026-12-03T01:00:00.000Z', from: 'reviewer', kind: 'findings', blocking: 2, text: 'thiếu test A' },
      { at: '2026-12-03T01:01:00.000Z', from: 'main', kind: 'fix', text: 'đã thêm test A' },
      { at: '2026-12-03T01:02:00.000Z', from: 'reviewer', kind: 'verdict', text: 'fail: còn điểm B' },
    ];
    seedReview([finished({
      reviewConfig: { enabled: true, rounds: 2 },
      review: { state: 'blocked', round: 2, attempt: 1, messages },
    })]);
    expect(() => reviewWithClock(piFake())).toThrow(/review blocked/);
    expect(loadTodos(home).items[0].review?.messages).toHaveLength(3);
    const out: string[] = [];
    const original = console.log;
    console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
    try {
      todoCommand(home, {}, ['show', '1']);
    } finally {
      console.log = original;
    }
    const shown = out.join('\n');
    for (const mail of messages) expect(shown).toContain(mail.text);
    expect(shown).toContain('attempt 2');
  });

  it('resets the worker run record when a follow-up is typed into its terminal', () => {
    const startedAt = '2026-12-01T00:00:00.000Z';
    const oldRun: RunState = {
      version: 1,
      runner: 'pi',
      todoId: 1,
      role: 'worker',
      attempt: null,
      phase: 'done',
      model: null,
      effort: null,
      sessionId: 's-main',
      workspace: { worktreePath: wt(), worktrees: [] },
      startedAt,
      updatedAt: startedAt,
      lastActivity: null,
      tokens: null,
      checklist: [],
      report: { status: 'done', summary: 'lượt trước', doneMeans: [], reportedAt: startedAt },
      reportMissing: false,
      violations: [],
    };
    writeRun(home, oldRun);
    seed([finished()]);
    const sends: string[][] = [];
    const run: OrcaRun = (_cmd, args) => {
      if (args[0] === 'terminal' && args[1] === 'list') {
        return JSON.stringify({
          ok: true,
          result: { terminals: [{ handle: 'term_pi', connected: true, writable: true, agentIdentity: 'pi' }] },
        });
      }
      if (args[0] === 'terminal' && args[1] === 'send') {
        sends.push(args);
        return JSON.stringify({ ok: true, result: {} });
      }
      throw new Error(`unexpected Orca call: ${args.join(' ')}`);
    };
    const sentAt = Date.parse('2026-12-04T00:00:00.000Z');
    const result = sendTodo(home, 1, 'làm tiếp', { run, cmd: 'orca-ide', now: () => sentAt });
    expect(result.via).toBe('terminal');
    expect(sends).toHaveLength(1);
    const runState = readRun(home, 1);
    // The finished turn is not the answer to the request that was just typed.
    expect(runState?.phase).toBe('working');
    expect(runState?.report).toBeNull();
    expect(runState?.reportMissing).toBe(false);
    // The session, workspace and start time are kept: the guard still recognises the worker.
    expect(runState?.sessionId).toBe('s-main');
    expect(runState?.workspace.worktreePath).toBe(wt());
    expect(runState?.startedAt).toBe(startedAt);
    // The next status pass cannot read it as finished within the send grace window.
    const doneAgent: AgentRow[] = [{ worktreeId: `repo-be::${wt()}`, state: 'done' }];
    const agentsOnly: OrcaRun = (_cmd, args) => {
      if (args[0] === 'agent' && args[1] === 'list') return JSON.stringify({ ok: true, result: { agents: doneAgent } });
      throw new Error(`unexpected Orca call: ${args.join(' ')}`);
    };
    reconcileQueue(home, { run: agentsOnly, cmd: 'orca-ide', now: () => sentAt + 30_000 });
    expect(stateOf(1)).toBe('running');
  });
});

describe('review slots and stale claims', () => {
  const wt = (id: number): string => worktreeFor(`job-${id}`);
  const defaults = (maxParallel: number): TodoDefaults => ({
    agent: 'pi', model: 'litellm/m', effort: null, review: { agent: 'pi', enabled: true, maxParallel },
  });
  /** A record left behind by an older version: `running`, no pid, attempt 0. */
  const legacyReview = (): TodoItem['review'] => ({ state: 'running', round: 1, attempt: 0, messages: [] });
  const idleOrca: OrcaRun = (_cmd, args) => {
    if (args[0] === 'agent' && args[1] === 'list') return JSON.stringify({ ok: true, result: { agents: [] } });
    if (args[0] === 'repo' && args[1] === 'list') {
      return JSON.stringify({ ok: true, result: { repos: [{ id: 'repo-be', path: repoDir }] } });
    }
    if (args[0] === 'terminal' && args[1] === 'list') return JSON.stringify({ ok: true, result: { terminals: [] } });
    throw new Error(`unexpected Orca call: ${args.join(' ')}`);
  };

  it('never counts the review of a settled todo as in flight', () => {
    seed([
      baseItem(1, { state: 'approved', worktreePath: wt(1), review: legacyReview() }),
      baseItem(2, { state: 'approved', worktreePath: wt(2), review: legacyReview() }),
      baseItem(3, { state: 'cancelled', worktreePath: wt(3), review: legacyReview() }),
      baseItem(4, { state: 'done', worktreePath: wt(4), branch: 'feat/job-4' }),
      baseItem(5, { state: 'done', worktreePath: wt(5), branch: 'feat/job-5' }),
    ], 2, defaults(2));
    // Both slots are free, so the two done todos with review enabled may start.
    expect(reviewsToStart(loadTodos(home))).toEqual([4, 5]);
  });

  it('starts reviews again when only settled todos still look busy', () => {
    seed([
      baseItem(1, { state: 'approved', worktreePath: wt(1), notifyThread: 'thread-1', review: legacyReview() }),
      baseItem(2, { state: 'approved', worktreePath: wt(2), notifyThread: 'thread-2', review: legacyReview() }),
      baseItem(3, { state: 'cancelled', worktreePath: wt(3), review: legacyReview() }),
      baseItem(4, { state: 'done', worktreePath: wt(4), branch: 'feat/job-4' }),
    ], 2, defaults(2));
    const spawned: number[] = [];
    runQueue(home, {
      run: idleOrca,
      cmd: 'orca-ide',
      log: (line) => logs.push(line),
      now: () => Date.parse('2026-12-04T00:00:00.000Z'),
      spawnReview: (job) => {
        spawned.push(job.id);
        return { pid: 4242 };
      },
      pidAlive: () => true,
    });
    expect(spawned).toEqual([4]);
    expect(loadTodos(home).items.find((i) => i.id === 4)?.review?.state).toBe('queued');
  });

  it('blocks a running review with no pid and no live lock, freeing its slot', () => {
    seed([
      baseItem(1, { state: 'done', worktreePath: wt(1), review: legacyReview() }),
      baseItem(2, { state: 'done', worktreePath: wt(2), branch: 'feat/job-2' }),
    ], 2, defaults(1));
    const queue = loadTodos(home);
    // The only slot is taken by the stale record, which is exactly the starvation this fixes.
    expect(reviewsToStart(queue)).toEqual([]);
    const blocked = reconcileReviewChildren(
      queue,
      Date.parse('2026-12-04T00:00:00.000Z'),
      (line) => logs.push(line),
      () => true,
      home,
    );
    expect(blocked).toEqual([1]);
    expect(queue.items[0].review?.state).toBe('blocked');
    expect(queue.items[0].review?.error).toContain('không còn tiến trình giữ lock review');
    expect(queue.items[0].review?.pid).toBeUndefined();
    // The freed slot is offered to the todo that is really waiting for one.
    expect(reviewsToStart(queue)).toEqual([2]);
    expect(logs.join('\n')).toContain('review blocked');
  });

  it('keeps a manual running review while its lock holder is alive', () => {
    seed([
      baseItem(1, { state: 'done', worktreePath: wt(1), review: legacyReview() }),
    ], 2, defaults(2));
    const lock = reviewLockPath(home, 1);
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, '4242\n');
    const queue = loadTodos(home);
    // A manual `intec todo review` holds this lock for the whole run, so the record must survive.
    const blocked = reconcileReviewChildren(
      queue,
      Date.parse('2026-12-04T00:00:00.000Z'),
      (line) => logs.push(line),
      (pid) => pid === 4242,
      home,
    );
    expect(blocked).toEqual([]);
    expect(queue.items[0].review?.state).toBe('running');
    expect(queue.items[0].review?.error).toBeUndefined();
  });

  it('blocks a running review whose lock names a dead process', () => {
    seed([
      baseItem(1, { state: 'done', worktreePath: wt(1), review: legacyReview() }),
    ], 2, defaults(2));
    const lock = reviewLockPath(home, 1);
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, '999999\n');
    const queue = loadTodos(home);
    const blocked = reconcileReviewChildren(
      queue,
      Date.parse('2026-12-04T00:00:00.000Z'),
      (line) => logs.push(line),
      () => false,
      home,
    );
    expect(blocked).toEqual([1]);
    expect(queue.items[0].review?.state).toBe('blocked');
  });

  /** A record whose lock the parent lost: exactly the shape that used to be blocked on sight. */
  const orphanReview = (now: number): TodoItem['review'] => ({
    state: 'running',
    round: 1,
    attempt: 2,
    messages: [],
    reviewerTerminal: 'term-rev',
    startedAt: new Date(now - 60_000).toISOString(),
  });
  /** A probe with scripted answers, so no pass needs a real Orca or a real pi file. */
  const probeOf = (terminals: string[] | null, activityAt: number | null) =>
    (): { terminals: string[] | null; activityAt: number | null } => ({ terminals, activityAt });

  it('keeps a running review with no pid while its reviewer terminal and transcript are alive', () => {
    const now = Date.parse('2026-12-07T10:00:00.000Z');
    seed([baseItem(1, { state: 'done', worktreePath: wt(1), review: orphanReview(now) })], 2, defaults(1));
    const queue = loadTodos(home);
    // No lock file: the parent lost it, which used to be enough to block a live reviewer.
    const blocked = reconcileReviewChildren(
      queue, now, (line) => logs.push(line), () => false, home, probeOf(['term-main', 'term-rev'], now - 5_000),
    );
    expect(blocked).toEqual([]);
    expect(queue.items[0].review?.state).toBe('running');
    expect(queue.items[0].review?.lastSeenAt).toBe(new Date(now - 5_000).toISOString());
    expect(queue.items[0].review?.error).toBeUndefined();
  });

  it('blocks the same record once the reviewer terminal is closed, freeing its slot', () => {
    const now = Date.parse('2026-12-07T10:00:00.000Z');
    seed([
      baseItem(1, { state: 'done', worktreePath: wt(1), review: orphanReview(now) }),
      baseItem(2, { state: 'done', worktreePath: wt(2), branch: 'feat/job-2' }),
    ], 2, defaults(1));
    const queue = loadTodos(home);
    const blocked = reconcileReviewChildren(
      queue, now, (line) => logs.push(line), () => false, home, probeOf(['term-main'], now - 5_000),
    );
    expect(blocked).toEqual([1]);
    expect(queue.items[0].review?.state).toBe('blocked');
    expect(queue.items[0].review?.error).toContain('terminal reviewer đã đóng');
    // The mark of a live claim is gone with it, so the next `todo show` cannot print a stale one.
    expect(queue.items[0].review?.lastSeenAt).toBeUndefined();
    // The freed slot goes to the todo that is really waiting for one.
    expect(reviewsToStart(queue)).toEqual([2]);
  });

  it('takes the newest reviewer transcript, not the file an earlier attempt left behind', () => {
    const now = Date.parse('2026-12-07T10:00:00.000Z');
    const dir = path.join(home, '.pi', 'agent', 'sessions', piSessionDirName(wt(1)));
    fs.mkdirSync(dir, { recursive: true });
    // Attempt 1's file is what `reviewChannel` still names: two attempts old, and quite stale.
    const first = path.join(dir, 'attempt-1.jsonl');
    const second = path.join(dir, 'attempt-2.jsonl');
    fs.writeFileSync(first, `${JSON.stringify({
      type: 'message',
      message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'attempt 1 trả lời' }] },
    })}\n`);
    fs.writeFileSync(second, `${JSON.stringify({
      type: 'message',
      message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text: 'attempt 2 đang chạy' }] },
    })}\n`);
    fs.utimesSync(first, new Date(now - 2_000_000), new Date(now - 2_000_000));
    fs.utimesSync(second, new Date(now - 5_000), new Date(now - 5_000));
    seed([baseItem(1, {
      state: 'done',
      worktreePath: wt(1),
      review: { ...orphanReview(now), attempt: 2 },
      reviewChannel: { via: 'jsonl', source: first },
    })], 2, defaults(2));
    const terminals: OrcaRun = (_cmd, args) => {
      if (args[0] === 'terminal' && args[1] === 'list') {
        return JSON.stringify({ ok: true, result: { terminals: [{ handle: 'term-rev', connected: true, writable: true }] } });
      }
      throw new Error(`unexpected Orca call: ${args.join(' ')}`);
    };
    const queue = loadTodos(home);
    const blocked = reconcileReviewChildren(
      queue, now, (line) => logs.push(line), () => false, home,
      reviewLivenessProbe(home, 'orca-ide', terminals),
    );
    expect(blocked).toEqual([]);
    expect(queue.items[0].review?.state).toBe('running');
    expect(queue.items[0].review?.lastSeenAt).toBe(new Date(now - 5_000).toISOString());
  });

  it('blocks a running review whose transcript went quiet past its idle window', () => {
    const now = Date.parse('2026-12-07T10:00:00.000Z');
    seed([baseItem(1, { state: 'done', worktreePath: wt(1), review: orphanReview(now) })], 2, defaults(2));
    const queue = loadTodos(home);
    const blocked = reconcileReviewChildren(
      queue, now, (line) => logs.push(line), () => false, home,
      // The queue allows 1800s per turn, so silence is judged on that window, never on 600s.
      // 1900s is past it.
      probeOf(['term-main', 'term-rev'], now - 1_900_000),
    );
    expect(blocked).toEqual([1]);
    expect(queue.items[0].review?.error).toContain('transcript reviewer im lặng');
  });

  it('blocks a running review with no pid past the absolute ceiling, whatever it looks like', () => {
    const now = Date.parse('2026-12-07T10:00:00.000Z');
    seed([baseItem(1, {
      state: 'done',
      worktreePath: wt(1),
      review: {
        ...orphanReview(now),
        startedAt: new Date(now - REVIEW_HARD_CAP_MS - 60_000).toISOString(),
      },
    })], 2, defaults(2));
    const queue = loadTodos(home);
    const blocked = reconcileReviewChildren(
      queue, now, (line) => logs.push(line), () => false, home,
      probeOf(['term-main', 'term-rev'], now - 5_000),
    );
    expect(blocked).toEqual([1]);
    expect(queue.items[0].review?.error).toContain('đã quá trần 7200s');
  });

  it('reads the activity of the reviewer transcript through the default probe', () => {
    const now = Date.parse('2026-12-07T10:00:00.000Z');
    seed([baseItem(1, { state: 'done', worktreePath: wt(1), review: orphanReview(now) })], 2, defaults(2));
    const dir = path.join(home, '.pi', 'agent', 'sessions', piSessionDirName(wt(1)));
    fs.mkdirSync(dir, { recursive: true });
    const transcript = path.join(dir, 'term-rev.jsonl');
    fs.writeFileSync(transcript, `${JSON.stringify({
      type: 'message',
      message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text: 'đang đọc diff' }] },
    })}\n`);
    fs.utimesSync(transcript, new Date(now - 5_000), new Date(now - 5_000));
    const terminals: OrcaRun = (_cmd, args) => {
      if (args[0] === 'terminal' && args[1] === 'list') {
        return JSON.stringify({ ok: true, result: { terminals: [{ handle: 'term-rev', connected: true, writable: true }] } });
      }
      throw new Error(`unexpected Orca call: ${args.join(' ')}`);
    };
    const queue = loadTodos(home);
    const blocked = reconcileReviewChildren(
      queue, now, (line) => logs.push(line), () => false, home,
      reviewLivenessProbe(home, 'orca-ide', terminals),
    );
    expect(blocked).toEqual([]);
    expect(queue.items[0].review?.lastSeenAt).toBe(new Date(now - 5_000).toISOString());
  });

  it('writes the log path of the attempt it claims, not the first attempt', () => {
    const noTerminals: OrcaRun = (_cmd, args) => {
      if (args[0] === 'repo' && args[1] === 'list') {
        return JSON.stringify({ ok: true, result: { repos: [{ id: 'repo-be', path: repoDir }] } });
      }
      if (args[0] === 'agent' && args[1] === 'list') return JSON.stringify({ ok: true, result: { agents: [] } });
      if (args[0] === 'terminal' && args[1] === 'list') return JSON.stringify({ ok: true, result: { terminals: [] } });
      throw new Error(`unexpected Orca call: ${args.join(' ')}`);
    };
    seed([baseItem(1, {
      state: 'done',
      worktreePath: wt(1),
      review: {
        state: 'blocked', round: 2, attempt: 1, messages: [],
        logPath: reviewLogPath(home, 1, 1), error: 'attempt 1 blocked',
      },
    })], 2, defaults(2));
    expect(() => reviewTodo(home, 1, {
      run: noTerminals, cmd: 'orca-ide', log: (line) => logs.push(line),
    })).toThrow(/review blocked/);
    const review = loadTodos(home).items[0].review;
    expect(review?.attempt).toBe(2);
    expect(review?.logPath).toBe(reviewLogPath(home, 1, 2));
    expect(review?.logPath).not.toBe(reviewLogPath(home, 1, 1));
  });

  it('quotes the log of the current attempt when it blocks a lost review', () => {
    const now = Date.parse('2026-12-07T10:00:00.000Z');
    const first = reviewLogPath(home, 1, 1);
    const second = reviewLogPath(home, 1, 2);
    fs.mkdirSync(path.dirname(second), { recursive: true });
    fs.writeFileSync(first, 'attempt 1: child killed\n');
    fs.writeFileSync(second, 'attempt 2: guard chặn node_modules\n');
    seed([baseItem(1, {
      state: 'done',
      worktreePath: wt(1),
      review: { ...legacyReview(), attempt: 2, logPath: second, startedAt: new Date(now - 60_000).toISOString() },
    })], 2, defaults(2));
    const queue = loadTodos(home);
    const blocked = reconcileReviewChildren(queue, now, (line) => logs.push(line), () => false, home);
    expect(blocked).toEqual([1]);
    const error = queue.items[0].review?.error ?? '';
    expect(error).toContain('attempt 2: guard chặn node_modules');
    expect(error).not.toContain('attempt 1');
  });
});

describe('review cleanup on a settled todo', () => {
  const mail = (): TodoMail => ({ at: '2026-12-04T00:00:00.000Z', from: 'reviewer', kind: 'findings', text: 'thiếu test' });
  const openReview = (state: 'queued' | 'running'): TodoItem['review'] => ({
    state,
    round: 3,
    attempt: 2,
    messages: [mail()],
    pid: 4242,
    error: 'boom',
    logPath: '/tmp/review.log',
    startedAt: '2026-12-04T00:00:00.000Z',
  });
  const reviewOn = (): TodoDefaults => ({
    agent: 'pi', model: 'litellm/m', effort: null, review: { agent: 'pi', enabled: true },
  });

  it('closes a queued or running review when the todo is approved or cancelled', () => {
    seed([
      baseItem(1, { state: 'done', review: openReview('queued') }),
      baseItem(2, { state: 'done', review: openReview('running') }),
      baseItem(3, { state: 'done', review: { ...openReview('queued'), state: 'agreed', error: undefined } }),
      baseItem(4, { state: 'done', review: { ...openReview('running'), state: 'blocked' } }),
    ]);
    const approved = approveTodo(home, 1).item;
    // The record keeps its history but stops looking like a review in flight.
    expect(approved.review).toMatchObject({ state: 'idle', round: 3, attempt: 2, logPath: '/tmp/review.log' });
    expect(approved.review?.messages).toHaveLength(1);
    expect(approved.review?.pid).toBeUndefined();
    expect(approved.review?.error).toBeUndefined();

    const cancelled = cancelTodo(home, 2);
    expect(cancelled.review).toMatchObject({ state: 'idle', round: 3, attempt: 2 });
    expect(cancelled.review?.messages).toHaveLength(1);
    expect(cancelled.review?.pid).toBeUndefined();
    expect(cancelled.review?.error).toBeUndefined();

    // A concluded review is a verdict, not an open conversation: it is left exactly as it was.
    expect(approveTodo(home, 3).item.review?.state).toBe('agreed');
    expect(cancelTodo(home, 4).review).toMatchObject({ state: 'blocked', pid: 4242, error: 'boom' });
  });

  it('closes a review left open on an approved or cancelled todo quietly', () => {
    seed([
      baseItem(1, { state: 'approved', worktreePath: worktreeFor('job-1'), notifyThread: 'thread-1', review: openReview('running') }),
      baseItem(2, { state: 'cancelled', worktreePath: worktreeFor('job-2'), review: openReview('queued') }),
    ], 2, reviewOn());
    const queue = loadTodos(home);
    // A dead pid would block an unfinished todo; a settled one is history instead.
    const blocked = reconcileReviewChildren(
      queue,
      Date.parse('2026-12-04T00:00:00.000Z'),
      (line) => logs.push(line),
      () => false,
      home,
    );
    expect(blocked).toEqual([]);
    expect(queue.items.map((item) => item.review?.state)).toEqual(['idle', 'idle']);
    expect(queue.items[0].review?.pid).toBeUndefined();
    // Nothing is reported: a settled todo has no news, and a closed review is not a lost child.
    expect(pendingNotifications(queue)).toEqual([]);
    expect(logs.join('\n')).toContain('review running → idle');
    expect(logs.join('\n')).toContain('review queued → idle');
  });
});

describe('legacy model field warnings', () => {
  const legacyItem = (): TodoItem => baseItem(1, {
    model: 'litellm/legacy',
    effort: 'low',
    reviewConfig: { model: 'litellm/legacy-review', agent: 'pi' },
  });
  const reviewOn = (): TodoDefaults => ({
    agent: 'pi', model: 'litellm/m', effort: null, review: { agent: 'pi', enabled: true, rounds: 1 },
  });
  /** Every Orca call a review makes before it gives up, so the log is the only thing under test. */
  const noTerminals: OrcaRun = (_cmd, args) => {
    if (args[0] === 'terminal' && args[1] === 'list') return JSON.stringify({ ok: true, result: { terminals: [] } });
    throw new Error(`unexpected Orca call: ${args.join(' ')}`);
  };
  const legacyLines = (): string[] => logs.filter((line) => line.includes('(legacy)'));

  it('keeps the three-argument call and scopes the line to the runner or the review', () => {
    const item = legacyItem();
    const all: string[] = [];
    warnLegacyModelFields(home, item, (line) => all.push(line));
    expect(all).toHaveLength(1);
    expect(all[0]).toContain('bỏ qua model, effort, reviewConfig.model, reviewConfig.agent (legacy)');

    const runner: string[] = [];
    warnLegacyModelFields(home, item, (line) => runner.push(line), 'runner');
    warnLegacyModelFields(home, item, (line) => runner.push(line), 'runner');
    expect(runner).toHaveLength(1);
    expect(runner[0]).toContain('bỏ qua model, effort (legacy)');
    expect(runner[0]).not.toContain('reviewConfig');

    const review: string[] = [];
    warnLegacyModelFields(home, item, (line) => review.push(line), 'review');
    warnLegacyModelFields(home, item, (line) => review.push(line), 'review');
    expect(review).toHaveLength(1);
    expect(review[0]).toContain('bỏ qua reviewConfig.model, reviewConfig.agent (legacy)');
  });

  it('names only the review fields in a review log, never the worker side', () => {
    seed([baseItem(1, {
      state: 'done',
      worktreePath: worktreeFor('job-1'),
      model: 'litellm/legacy',
      effort: 'low',
      reviewConfig: { model: 'litellm/legacy-review' },
    })], 2, reviewOn());
    // The review cannot start without a terminal, which is exactly the log this test reads.
    expect(() => reviewTodo(home, 1, {
      run: noTerminals, cmd: 'orca-ide', attempt: 1, log: (line) => logs.push(line),
    })).toThrow(/review blocked/);
    const warnings = legacyLines();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('reviewConfig.model');
    expect(warnings[0]).not.toContain('bỏ qua model');
  });

  it('does not repeat the warning on a resumed review attempt', () => {
    seed([baseItem(1, {
      state: 'done',
      worktreePath: worktreeFor('job-1'),
      model: 'litellm/legacy',
      reviewConfig: { model: 'litellm/legacy-review' },
      review: { state: 'running', round: 1, attempt: 2, messages: [] },
    })], 2, reviewOn());
    expect(() => reviewTodo(home, 1, {
      run: noTerminals, cmd: 'orca-ide', attempt: 2, log: (line) => logs.push(line),
    })).toThrow(/review blocked/);
    expect(logs.join('\n')).toContain('no live terminal');
    expect(legacyLines()).toEqual([]);
  });
});
