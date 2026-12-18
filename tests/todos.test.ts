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
  findAgent, isEligible, isWithinWindow, listAgents, loadTodos, notificationSendId,
  parseWorktreeCreate, pendingNotifications, resolveNotifyPrompt, resolveTimer, SEND_ID_PATTERN, todosPath, closeTodo,
  parseWorktreeRemoval, removeWorktree, isDirtyWorktreeRefusal,
  reconcileQueue, retryLaunchId, retryTodo,
  runQueue, saveTodos, unblockTodo, resolveNotifyMaxAttempts,
  resolveRunner, warnLegacyModelFields,
  findAgentTerminal, replyTodo, sendTodo, todosNeedingInput, UNATTENDED_NOTE, workerContextLines,
  resolveSkill, buildContinuePrompt,
  updateQueueSettings, waitForTodos, SEND_GRACE_MS, todoShowLines,
  stopLegacyReviewers, legacyReviewerOf, isOldReviewCommandLine, processStartedAt,
  type AgentRow, type TodoDefaults, type TodoItem, type TodoQueue,
} from '../src/todos.js';
import { todo as todoCommand } from '../src/commands.js';
import { nowDispatchMessage } from '../src/commands/todo.js';
import { buildSnapshot } from '../src/dashboard/snapshot.js';
import { fakeSkillRun, piSkills } from './fixtures/pi-skills.js';
import { blankPreviewData } from '../src/preview-lifecycle.js';
import { serializeTodoDetail } from '../src/preview-view.js';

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
  return runQueue(home, { skillRun: piSkills, run: orca.run, cmd: 'orca-ide', log: (line) => logs.push(line) });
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
    expect(resolveRunner(null, item, queue)).toEqual({
      agent: 'pi', model: 'litellm/default', effort: 'medium', skill: 'ak-vibe --beta',
    });
  });

  it('refuses --model and --effort on todo add', () => {
    const briefFile = path.join(home, 'brief.md');
    fs.writeFileSync(briefFile, 'Objective: reject ad-hoc model\n');
    const cases: [string, string][] = [
      ['model', 'litellm/x'],
      ['effort', 'high'],
    ];
    for (const [flag, value] of cases) {
      const parsed = parseArgs(['todo', 'add', '--brief-file', briefFile, '--project', 'be', `--${flag}`, value]);
      expect(() => todoCommand(home, parsed.flags, ['add']), flag).toThrow(/không nhận --/);
      expect(loadTodos(home).items).toHaveLength(0);
    }
  });

  it('refuses every retired review flag on todo add and names it', () => {
    const briefFile = path.join(home, 'brief.md');
    fs.writeFileSync(briefFile, 'Objective: reject review flags\n');
    const cases: string[][] = [
      ['--review'],
      ['--review-rounds', '2'],
      ['--review-agent', 'pi'],
      ['--review-model', 'litellm/reviewer'],
      ['--review-effort', 'low'],
      ['--review-timeout', '600'],
    ];
    for (const extra of cases) {
      const parsed = parseArgs(['todo', 'add', '--brief-file', briefFile, '--project', 'be', ...extra]);
      // A value flag must not be read as a boolean plus a stray positional.
      expect(parsed.positional, extra[0]).toEqual(['add']);
      expect(() => todoCommand(home, parsed.flags, parsed.positional), extra[0]).toThrow(new RegExp(`không còn hỗ trợ ${extra[0]}`));
      expect(loadTodos(home).items).toHaveLength(0);
    }
  });

  it('reports intec todo review as a command that no longer exists', () => {
    seed([baseItem(1, { state: 'done' })]);
    expect(() => todoCommand(home, {}, ['review', '1'])).toThrow(/intec todo review không còn tồn tại/);
    expect(loadTodos(home).items[0].state).toBe('done');
  });

  it('reads a queue with legacy item.model and reviewConfig.model, ignores both and warns once', () => {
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
    // The model still loads, so an old queue never crashes; it is simply not used any more.
    expect(item.model).toBe('litellm/legacy');
    expect(item).not.toHaveProperty('reviewConfig');
    expect(resolveRunner(null, item, queue).model).toBe('litellm/default');

    const lines: string[] = [];
    warnLegacyModelFields(home, item, (line) => lines.push(line));
    warnLegacyModelFields(home, item, (line) => lines.push(line));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('bỏ qua model, effort (legacy)');
    expect(lines[0]).not.toContain('reviewConfig');

    saveTodos(home, queue);
    expect(loadTodos(home).items[0].model).toBe('litellm/legacy');
    expect(fs.readFileSync(todosPath(home), 'utf-8')).not.toContain('reviewConfig');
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
    const brief = 'https://example.atlassian.net/browse/ABC-46\n\n# Fix todo slug (IK-22)\n\nBody text.\n';
    expect(defaultName(brief, 7)).toBe('fix-todo-slug-ik-22');
  });

  it('takes the slug from the heading when the brief opens with a markdown link', () => {
    const brief = '[ABC-46](https://example.atlassian.net/browse/ABC-46)\n\n## Derive slug from heading\n';
    expect(defaultName(brief, 7)).toBe('derive-slug-from-heading');
  });

  it('keeps the objective line first even when a heading exists', () => {
    const brief = '# Some heading\n\nObjective: Keep objective priority\n';
    expect(defaultName(brief, 7)).toBe('keep-objective-priority');
    expect(defaultName('Objective: Thêm hàng đợi todo per-máy\n', 7)).toBe('them-hang-doi-todo-per-may');
  });

  it('falls back to todo-<id> when every line is junk or the brief is empty', () => {
    const junk = [
      'https://example.atlassian.net/browse/ABC-46',
      '[ABC-46](https://example.atlassian.net/browse/ABC-46)',
      '![screenshot](https://example.test/shot.png)',
      'Jira: https://example.atlassian.net/browse/ABC-46',
      '- https://example.atlassian.net/browse/ABC-46',
    ].join('\n');
    expect(defaultName(junk, 9)).toBe('todo-9');
    expect(defaultName('', 9)).toBe('todo-9');
  });

  it('strips heading decoration such as a leading skill name or a trailing colon', () => {
    expect(defaultName('# /ak-cook — Fix todo slug\n', 7)).toBe('fix-todo-slug');
    expect(defaultName('### Fix todo slug:\n', 7)).toBe('fix-todo-slug');
  });

  it('uses the first non-junk line when the brief has no heading', () => {
    const brief = 'https://example.atlassian.net/browse/ABC-46\n\nFix the slug from the body\n';
    expect(defaultName(brief, 7)).toBe('fix-the-slug-from-the-body');
  });

  it('lets an explicit --name win over the heuristic', () => {
    const item = addTodo(home, {
      projects: ['be'],
      brief: 'https://example.atlassian.net/browse/ABC-46\n\n# Fix todo slug (IK-22)\n',
      name: 'custom',
    });
    expect(item.name).toBe('custom');
  });

  it('CLI todo add names a URL-first brief from its heading', () => {
    const briefFile = path.join(home, 'brief.md');
    fs.writeFileSync(briefFile, 'https://example.atlassian.net/browse/ABC-46\n\n# Fix todo slug (IK-22)\n');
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
    expect(retried.orphanWorktrees).toEqual(['/w/old']);
    expect(() => retryTodo(home, 2)).toThrow(/only a failed todo/);
    expect(unblockTodo(home, 2).state).toBe('ready');
  });

  it('retry and unblock keep dropped worktrees as orphans and clear the old close mark', () => {
    seed([
      baseItem(1, {
        state: 'failed', worktreePath: '/w/old', worktrees: ['/w/extra'],
        orphanWorktrees: ['/w/older'], closedAt: '2026-12-01T00:00:00.000Z',
      }),
      baseItem(2, { state: 'blocked', worktreePath: '/w/blocked', orphanWorktrees: ['/w/older'] }),
    ]);
    const retried = retryTodo(home, 1);
    expect(retried.orphanWorktrees).toEqual(['/w/older', '/w/old', '/w/extra']);
    expect(retried.worktreePath).toBeNull();
    expect(retried.worktrees).toEqual([]);
    expect(retried.closedAt).toBeUndefined();
    const unblocked = unblockTodo(home, 2);
    expect(unblocked.state).toBe('ready');
    expect(unblocked.worktreePath).toBeNull();
    expect(unblocked.orphanWorktrees).toEqual(['/w/older', '/w/blocked']);
  });

  it('a preview blocked retry keeps its worktree and adds no orphan', () => {
    seed([baseItem(1, {
      state: 'blocked', worktreePath: '/w/live',
      preview: { ...blankPreviewData(1), phase: 'blocked', blockedReason: 'infrastructure' },
    })]);
    const retried = retryTodo(home, 1);
    expect(retried.worktreePath).toBe('/w/live');
    expect(retried.orphanWorktrees).toBeUndefined();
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
      expect(() => closeTodo(home, id, { run: fakeRemove([]) })).toThrow(/only a settled todo/);
    }
    expect(loadTodos(home).items.map((i) => i.worktreePath)).toEqual([wt('a'), null, wt('c')]);
  });

  it('closes failed and blocked todos while keeping their state and original error', () => {
    seed([
      baseItem(1, { state: 'failed', error: 'boom', worktreePath: wt('a') }),
      baseItem(2, { state: 'blocked', error: 'dirty', worktreePath: wt('b'), worktrees: [wt('c')] }),
    ]);
    const failed = closeTodo(home, 1, { run: fakeRemove([]) });
    expect(failed.item.state).toBe('failed');
    expect(failed.item.error).toBe('boom');
    expect(failed.item.worktreePath).toBeNull();
    expect(failed.item.closedAt).toBeTruthy();
    expect(failed.unlocked).toEqual([]);

    // A dirty refusal leaves the original error alone; the forced close still keeps it.
    const refused = closeTodo(home, 2, {
      run: fakeRemove([], (p) => (p === wt('b') ? 'Worktree has uncommitted or untracked changes.' : null)),
    });
    expect(refused.item.error).toBe('dirty');
    expect(refused.removed).toEqual([wt('c')]);
    expect(refused.item.worktreePath).toBe(wt('b'));
    expect(refused.item.worktrees).toEqual([]);
    const forced = closeTodo(home, 2, { run: fakeRemove([]), force: true });
    expect(forced.item.state).toBe('blocked');
    expect(forced.item.error).toBe('dirty');
    expect(forced.item.worktreePath).toBeNull();
    expect(forced.item.worktrees).toEqual([]);
    expect(forced.item.closedAt).toBeTruthy();
  });

  it('removes orphan worktrees left by retry, treating a missing path as already gone', () => {
    seed([baseItem(1, {
      state: 'failed', error: 'boom', worktreePath: wt('new'),
      orphanWorktrees: [wt('old'), wt('gone')],
    })]);
    const run: OrcaRun = (_cmd, args) => {
      const target = String(args[args.indexOf('--worktree') + 1]).replace(/^path:/, '');
      if (target === wt('old')) {
        return JSON.stringify({
          ok: false,
          error: { code: 'runtime_error', message: 'Worktree has uncommitted or untracked changes.' },
        });
      }
      if (target === wt('gone')) {
        return JSON.stringify({ ok: false, error: { code: 'worktree_not_found', message: 'no such worktree' } });
      }
      return CLEAN;
    };
    const first = closeTodo(home, 1, { run });
    expect(first.removed.sort()).toEqual([wt('gone'), wt('new')].sort());
    expect(first.failed).toEqual([expect.objectContaining({ path: wt('old'), uncommitted: true })]);
    expect(first.item.orphanWorktrees).toEqual([wt('old')]);
    expect(first.item.worktreePath).toBeNull();
    expect(first.item.error).toBe('boom');
    expect(first.item.closedAt).toBeUndefined();

    const secondCalls: string[][] = [];
    const second = closeTodo(home, 1, { run: fakeRemove(secondCalls), force: true });
    expect(secondCalls[0]).toContain('--force');
    expect(secondCalls[0]).toContain(`path:${wt('old')}`);
    expect(second.item.orphanWorktrees).toBeUndefined();
    expect(second.item.state).toBe('failed');
    expect(second.item.error).toBe('boom');
    expect(second.item.closedAt).toBeTruthy();
  });

  it('keeps the preview intact when a close is refused and clears it once the worktrees are gone', () => {
    const docker = { exec: () => ({ ok: true, code: 0, stdout: '', stderr: '' }) };
    seed([baseItem(1, {
      state: 'blocked', error: 'dirty', worktreePath: wt('a'),
      preview: { ...blankPreviewData(1), phase: 'blocked', blockedReason: 'infrastructure', previewUrl: 'http://localhost:1' },
    })]);
    const refused = closeTodo(home, 1, {
      run: fakeRemove([], () => 'Worktree has uncommitted or untracked changes.'),
      docker,
    });
    expect(refused.item.preview?.previewUrl).toBe('http://localhost:1');
    expect(refused.item.error).toBe('dirty');
    const closed = closeTodo(home, 1, { run: fakeRemove([]), docker });
    expect(closed.item.preview).toBeUndefined();
    expect(closed.item.state).toBe('blocked');
    expect(closed.item.error).toBe('dirty');
  });

  it('cleans the preview resources when a partial close left a preview todo without its main worktree', () => {
    let execs = 0;
    const docker = { exec: () => { execs += 1; return { ok: true, code: 0, stdout: '', stderr: '' }; } };
    seed([baseItem(1, {
      state: 'blocked', error: 'dirty', worktreePath: wt('main'), orphanWorktrees: [wt('old')],
      preview: { ...blankPreviewData(1), phase: 'blocked', blockedReason: 'infrastructure', previewUrl: 'http://localhost:1' },
    })]);
    const partial = closeTodo(home, 1, {
      run: fakeRemove([], (p) => (p === wt('old') ? 'Worktree has uncommitted or untracked changes.' : null)),
      docker,
    });
    expect(partial.item.worktreePath).toBeNull();
    expect(partial.item.preview?.previewUrl).toBe('http://localhost:1');
    const retried = retryTodo(home, 1, { docker });
    expect(retried.preview).toBeUndefined();
    expect(execs).toBeGreaterThan(0);
  });

  it('roundtrips orphanWorktrees through todos.yaml', () => {
    seed([baseItem(1, { state: 'failed', orphanWorktrees: [wt('old')] }), baseItem(2, { state: 'failed' })]);
    const loaded = loadTodos(home);
    expect(loaded.items[0].orphanWorktrees).toEqual([wt('old')]);
    expect(loaded.items[1].orphanWorktrees).toBeUndefined();
    expect(fs.readFileSync(todosPath(home), 'utf-8')).toContain('orphanWorktrees');
  });

  it('prints orphan worktrees in todo show and the JSON detail', () => {
    const item = baseItem(1, { state: 'failed', orphanWorktrees: [wt('old')] });
    expect(todoShowLines(item).join('\n')).toMatch(/orphan\s+.*old/);
    expect(serializeTodoDetail({ home, item, queue: { version: 1, maxParallel: 2, defaults: { agent: 'pi', model: null, effort: null }, items: [item] } }))
      .toMatchObject({ orphanWorktrees: [wt('old')] });
  });

  it('prints the plan and saves nothing on a dry run', () => {
    seed([baseItem(1, { state: 'done', worktreePath: wt('a'), worktrees: [wt('b')], orphanWorktrees: [wt('c')] })]);
    const before = fs.readFileSync(todosPath(home), 'utf-8');
    const calls: string[][] = [];
    const result = closeTodo(home, 1, { run: fakeRemove(calls), dryRun: true });
    expect(calls).toEqual([]);
    expect(result.dryRun).toBe(true);
    expect(result.commands).toEqual([
      ['worktree', 'rm', '--worktree', `path:${wt('a')}`, '--delete-branch', '--json'],
      ['worktree', 'rm', '--worktree', `path:${wt('b')}`, '--delete-branch', '--json'],
      ['worktree', 'rm', '--worktree', `path:${wt('c')}`, '--delete-branch', '--json'],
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
    expect(other).toMatchObject({ ok: true, missing: true, uncommitted: false });
    const otherText = parseWorktreeRemoval(JSON.stringify({ ok: false, error: { code: 'runtime_error', message: 'Error: worktree not found' } }));
    expect(otherText).toMatchObject({ ok: true, missing: true, uncommitted: false });
    const plainMissing = Object.assign(new Error('Command failed: fake-orca worktree rm\nError: worktree not found'), { stderr: 'Error: worktree not found\n' });
    expect(removeWorktree('fake-orca', () => { throw plainMissing; }, wt('y'))).toMatchObject({ ok: true, missing: true });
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

  it('the CLI close --dry-run prints the plan, including orphan worktrees; an unsettled-state refusal throws', () => {
    seed([
      baseItem(1, { state: 'done', worktreePath: wt('a'), orphanWorktrees: [wt('orphan')] }),
      baseItem(2, { state: 'running', worktreePath: wt('b') }),
    ]);
    const logs: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line: unknown) => { logs.push(String(line)); });
    try {
      todoCommand(home, { 'dry-run': true }, ['close', '1']);
      expect(() => todoCommand(home, {}, ['close', '2'])).toThrow(/only a settled todo/);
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
    const report = runQueue(home, { skillRun: piSkills, run: orca.run, cmd: 'orca-ide', log: (line) => logs.push(line) });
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
    expect(() => dispatchNow(home, 2, { skillRun: piSkills, run: orca.run, cmd: 'orca-ide' })).toThrow(/maxParallel/);
    expect(orca.creates()).toHaveLength(0);
    expect(stateOf(2)).toBe('ready');
  });

  it('dispatches ahead of the queue when a slot is free', () => {
    const orca = fakeOrca();
    seed([baseItem(1), baseItem(2)], 1);
    const { item, deferred } = dispatchNow(home, 2, { skillRun: piSkills, run: orca.run, cmd: 'orca-ide' });
    expect(deferred).toBeNull();
    expect(item.state).toBe('running');
    expect(nowDispatchMessage({ item, deferred })).toMatch(new RegExp(`^dispatched #2 → ${item.worktreePath}`));
    expect(orca.creates()).toHaveLength(1);
    expect(stateOf(1)).toBe('ready');
  });

  it('says the todo stays queued, never "dispatched", when the pass had to defer it', () => {
    const feDir = path.join(home, 'work', 'fe');
    fs.mkdirSync(feDir, { recursive: true });
    fs.writeFileSync(registryPath(home), 'version: 1\nsessions:\n'
      + `  - { name: be, cwd: ${JSON.stringify(repoDir)}, role: dev }\n`
      + `  - { name: fe, cwd: ${JSON.stringify(feDir)}, role: dev }\n`);
    const orca = fakeOrca();
    seed([baseItem(1)], 2);
    const pi = fakeSkillRun();
    // The todo moves to another project while pi lists skills, before the queue lock is taken.
    const skillRun: typeof pi.run = (cmd, args, options) => {
      const queue = loadTodos(home);
      queue.items[0].projects = ['fe'];
      saveTodos(home, queue);
      return pi.run(cmd, args, options);
    };
    const result = dispatchNow(home, 1, { skillRun, run: orca.run, cmd: 'orca-ide' });
    expect(result.deferred).toMatch(/giữ ready, giao ở lượt sau/);
    expect(result.item.state).toBe('ready');
    expect(orca.creates()).toHaveLength(0);
    expect(stateOf(1)).toBe('ready');
    const message = nowDispatchMessage(result);
    expect(message).toMatch(/^todo #1 giữ ready, sẽ giao ở lượt sau/);
    expect(message).not.toMatch(/dispatched|no path/);
  });

  it('refuses to jump an unapproved dependency', () => {
    const orca = fakeOrca();
    seed([baseItem(1, { state: 'done' }), baseItem(2, { after: [1] })], 2);
    expect(() => dispatchNow(home, 2, { skillRun: piSkills, run: orca.run, cmd: 'orca-ide' })).toThrow(/waits for #1 to be approved/);
    expect(orca.creates()).toHaveLength(0);
    expect(stateOf(2)).toBe('ready');
  });

  it('spawns on the agent default model, without --model, when no model is configured', () => {
    const orca = fakeOrca();
    seed([baseItem(1)], 2, { agent: 'pi', model: null, effort: null });
    const report = runQueue(home, { skillRun: piSkills, run: orca.run, cmd: 'orca-ide', log: (line) => logs.push(line) });
    expect(report.dispatched).toEqual([1]);
    expect(orca.creates()[0]).not.toContain('--model');
    expect(orca.creates()[0]).not.toContain('--effort');
    expect(loadTodos(home).items[0].error).toBeNull();
    expect(loadTodos(home).items[0].model).toBeNull();

    addTodo(home, { projects: ['be'], brief: 'Objective: second' });
    dispatchNow(home, 2, { skillRun: piSkills, run: orca.run, cmd: 'orca-ide' });
    expect(orca.creates()).toHaveLength(2);
    expect(orca.creates()[1]).not.toContain('--model');
  });

  it('dispatches with queue defaults.model when item.model is null and passes --model to Orca', () => {
    const orca = fakeOrca();
    seed([baseItem(1, { model: null, effort: null })], 2, { agent: 'pi', model: 'litellm/from-settings', effort: 'high' });
    const report = runQueue(home, { skillRun: piSkills, run: orca.run, cmd: 'orca-ide' });
    expect(report.dispatched).toEqual([1]);
    const args = orca.creates()[0];
    expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2)).toEqual(['--model', 'litellm/from-settings']);
    expect(args.slice(args.indexOf('--effort'), args.indexOf('--effort') + 2)).toEqual(['--effort', 'high']);
    expect(loadTodos(home).items[0].model).toBe('litellm/from-settings');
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
      expect(() => runQueue(home, { skillRun: piSkills, run: orca.run, cmd: 'orca-ide' })).toThrow(/another intec todo/);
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
    expect(() => runQueue(home, { skillRun: piSkills, run: broken, cmd: 'orca-ide' })).toThrow(/orca is down/);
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
  it('puts the default skill command first, then the unattended note and worker context, and appends extra worktrees', () => {
    const prompt = buildStartPrompt('Objective: x\n', [{ name: 'web', path: '/w/web' }]);
    expect(prompt.startsWith(`/skill:ak-vibe --beta\n\n${UNATTENDED_NOTE}\n\n${workerContextLines().join('\n')}\n\nObjective: x`)).toBe(true);
    expect(prompt).toContain('- web: /w/web');
  });

  it('keeps the brief after the note when there is no extra repo', () => {
    expect(buildStartPrompt('Objective: x', [])).toBe(
      `/skill:ak-vibe --beta\n\n${UNATTENDED_NOTE}\n\n${workerContextLines().join('\n')}\n\nObjective: x`,
    );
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
    const report = runQueue(home, { skillRun: piSkills, run, cmd: 'orca-ide' });
    seed([baseItem(1, { projects: ['be', 'web'] })], 1);
    const second = runQueue(home, { skillRun: piSkills, run, cmd: 'orca-ide', log: (line) => logs.push(line) });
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

  it('keeps the extra worktree path when the main launch fails later', () => {
    fs.mkdirSync(path.join(home, 'work', 'web'), { recursive: true });
    fs.writeFileSync(
      registryPath(home),
      `version: 1\nsessions:\n  - { name: be, cwd: ${JSON.stringify(repoDir)}, role: dev }\n`
      + `  - { name: web, cwd: ${JSON.stringify(path.join(home, 'work', 'web'))}, role: dev }\n`,
    );
    const extraPath = worktreeFor('extra-web');
    let creates = 0;
    const run: OrcaRun = (_cmd, args) => {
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
      if (args[0] === 'worktree' && args[1] === 'create') {
        creates += 1;
        if (creates === 2) throw new Error('main worktree failed');
        return JSON.stringify({ ok: true, result: { worktree: { id: 'repo-web::x', path: extraPath } } });
      }
      throw new Error(`unexpected orca call: ${args.join(' ')}`);
    };
    seed([baseItem(1, { projects: ['be', 'web'] })], 1);
    runQueue(home, { skillRun: piSkills, run, cmd: 'orca-ide', log: (line) => logs.push(line) });
    const item = loadTodos(home).items[0];
    expect(item.state).toBe('failed');
    expect(item.worktrees).toEqual([extraPath]);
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

  it('types a follow-up into the worker even when an old reviewer terminal is still open', () => {
    seed([finished({ state: 'done' })]);
    // The queue an older intec wrote while its reviewer still ran beside the worker.
    const raw = YAML.parse(fs.readFileSync(todosPath(home), 'utf-8')) as { items: Record<string, unknown>[] };
    raw.items[0].review = { state: 'running', round: 1, attempt: 1, messages: [], reviewerTerminal: 'term_rev' };
    fs.writeFileSync(todosPath(home), YAML.stringify(raw));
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
    expect(prompt.split('\n')[0]).toBe('/skill:ak-cook');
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

  it('starts a new agent on its own default model when no model is configured', () => {
    seed([finished()], 2, { agent: 'pi', model: null, effort: null });
    const orca = sendOrca();
    sendTodo(home, 1, 'x', { run: orca.run, cmd: 'orca-ide' });
    expect(orca.launches).toHaveLength(1);
    expect(orca.launches[0]).not.toContain('--model');
    expect(loadTodos(home).items[0].state).toBe('running');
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
    const report = runQueue(home, { skillRun: piSkills, run: orca.run, cmd: 'orca-ide', now: () => sentAt, log: (line) => logs.push(line) });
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
    runQueue(home, { skillRun: piSkills, run: orca.run, cmd: 'orca-ide', log: (line) => logs.push(line) });
    expect(orca.sends).toHaveLength(1);
  });

  it('keeps the queued request while the next pass still has no slot', () => {
    seed([busySlot(), waiting()], 1);
    const orca = sendOrca({
      terminals: [{ handle: 'term_pi', agentIdentity: 'pi' }],
      agents: [{ worktreeId: `repo-be::${worktreeFor('job-2')}`, state: 'working' }],
    });
    runQueue(home, { skillRun: piSkills, run: orca.run, cmd: 'orca-ide', log: (line) => logs.push(line) });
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
    runQueue(home, { skillRun: piSkills, run: orca.run, cmd: 'orca-ide', log: (line) => logs.push(line) });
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
    runQueue(home, { skillRun: piSkills, run: orca.run, cmd: 'orca-ide', log: (line) => logs.push(line) });
    expect(orca.sends).toEqual([]);
    expect(orca.launches).toEqual([]);
    expect(stateOf(1)).toBe('approved');
    expect(loadTodos(home).items[0].pendingSend).toBeUndefined();
    expect(logsOf()).toContain('bỏ request đang chờ');

    seed([baseItem(1, { state: 'cancelled', worktreePath: wt(), pendingSend: stale })], 1);
    runQueue(home, { skillRun: piSkills, run: orca.run, cmd: 'orca-ide', log: (line) => logs.push(line) });
    expect(orca.sends).toEqual([]);
    expect(stateOf(1)).toBe('cancelled');
    expect(loadTodos(home).items[0].pendingSend).toBeUndefined();

    // A failed todo that lost its worktree (retry) has nothing to type into either.
    seed([baseItem(1, { state: 'failed', worktreePath: null, pendingSend: stale })], 1);
    runQueue(home, { skillRun: piSkills, run: orca.run, cmd: 'orca-ide', log: (line) => logs.push(line) });
    expect(orca.sends).toEqual([]);
    expect(stateOf(1)).toBe('failed');
    expect(loadTodos(home).items[0].pendingSend).toBeUndefined();
  });

  it('dispatches a retried todo into a fresh worktree instead of sending its old request', () => {
    seed([waiting({ state: 'failed', error: 'boom' })], 1);
    retryTodo(home, 1);
    const orca = fakeOrca();
    const report = runQueue(home, { skillRun: piSkills, run: orca.run, cmd: 'orca-ide', log: (line) => logs.push(line) });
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
    const report = runQueue(home, { skillRun: piSkills, run: noAgents(), cmd: 'orca-ide', notify });
    expect(report.completed).toEqual([1]);
    expect(sent).toHaveLength(1);
    expect(sent[0].thread).toBe('thread-1');
    expect(sent[0].sendId).toBe('intec-todo-1-done-r0');
    expect(sent[0].text.split('\n')[0]).toBe(`[intec todo] #1 done · be · branch todo/1-x · worktree ${wt('job-1')}`);
    expect(sent[0].text.split('\n')[1]).toBe(DEFAULT_NOTIFY_PROMPT);
    expect(sent[0].text).toContain('KHÔNG approve/merge');
    expect(sent[0].text).toContain('Bot khác: bỏ qua.');
    expect(loadTodos(home).items[0].notified).toEqual(['done#0']);

    runQueue(home, { skillRun: piSkills, run: noAgents(), cmd: 'orca-ide', notify });
    expect(sent).toHaveLength(1);
  });

  it('groups a thread into one message and keeps two threads apart', () => {
    seed([
      baseItem(1, { state: 'running', worktreePath: wt('a'), notifyThread: 'thread-1' }),
      baseItem(2, { state: 'failed', error: 'boom', notifyThread: 'thread-1' }),
      baseItem(3, { state: 'running', worktreePath: wt('c'), notifyThread: 'thread-2' }),
    ]);
    const { sent, notify } = recorder();
    runQueue(home, { skillRun: piSkills, run: noAgents(), cmd: 'orca-ide', notify });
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
    runQueue(home, { skillRun: piSkills, run: noAgents(agents), cmd: 'orca-ide', notify });
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain('#1 cần trả lời: "Postgres hay SQLite?"');
    expect(sent[0].sendId).toMatch(/^intec-todo-1-ask-r0-[0-9a-f]{6}$/);

    runQueue(home, { skillRun: piSkills, run: noAgents(agents), cmd: 'orca-ide', notify });
    expect(sent).toHaveLength(1);

    agents[0].lastAssistantMessage = 'Có cần migration mới không?';
    runQueue(home, { skillRun: piSkills, run: noAgents(agents), cmd: 'orca-ide', notify });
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
    const report = runQueue(home, { skillRun: piSkills, run: noAgents(), cmd: 'orca-ide', notify });
    expect(report.completed).toEqual([1]);
    expect(sent).toEqual([]);
    expect(loadTodos(home).items.every((i) => i.notified === undefined)).toBe(true);
  });

  it('logs a failed send, finishes the pass and sends again on the next one', () => {
    seed([baseItem(1, { state: 'running', worktreePath: wt('job-1'), notifyThread: 'thread-1' })]);
    const report = runQueue(home, { skillRun: piSkills,
      run: noAgents(), cmd: 'orca-ide', log: (line) => logs.push(line),
      notify: () => ({ ok: false, error: 'openmausbot not found' }),
    });
    expect(report.completed).toEqual([1]);
    expect(stateOf(1)).toBe('done');
    expect(logs.join('\n')).toContain('could not notify thread-1: openmausbot not found');
    expect(loadTodos(home).items[0].notified).toBeUndefined();

    const { sent, notify } = recorder();
    runQueue(home, { skillRun: piSkills, run: noAgents(), cmd: 'orca-ide', notify });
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
    runQueue(home, { skillRun: piSkills, run: orca, cmd: 'orca-ide', notify, now: () => t0 + SEND_GRACE_MS + 1 });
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
    runQueue(home, { skillRun: piSkills,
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
        runQueue(home, { skillRun: piSkills, run: noAgents(), cmd: 'orca-ide', now: () => t0, log: (line) => logs.push(line) });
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
      runQueue(home, { skillRun: piSkills,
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
    runQueue(home, { skillRun: piSkills, run: noAgents(), cmd: 'orca-ide', notify, now: () => t0, log: (line) => logs.push(line) });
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
    runQueue(home, { skillRun: piSkills,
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
      runQueue(home, { skillRun: piSkills,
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
      runQueue(home, { skillRun: piSkills,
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
    runQueue(home, { skillRun: piSkills,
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
      runQueue(home, { skillRun: piSkills, run: noAgents(), cmd: 'orca-ide', now: () => t0, notify, log: (line) => logs.push(line) });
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
    runQueue(home, { skillRun: piSkills, run: noAgents(), cmd: 'orca-ide', notify, log: (line) => logs.push(line) });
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
    expect(DEFAULT_NOTIFY_PROMPT).toBe('→ Nếu event là done và bạn là master phụ trách: kiểm handoff, push, tạo PR base dev gửi PO duyệt; todo ghi "worker đã mở PR" thì chỉ báo PO link PR, không tạo PR mới; KHÔNG approve/merge. Nếu failed/ask: dừng, không push, báo PO ngắn gọn. Bot khác: bỏ qua.');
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
    runQueue(home, { skillRun: piSkills,
      run: noAgents(), cmd: 'orca-ide', log: (line) => logs.push(line),
      notify: (_thread, text) => { texts.push(text); return { ok: false, error: 'boom' } as const; },
    });
    updateQueueSettings(home, { defaults: { notifyPrompt: 'CHANGED {event}' } });
    const { sent, notify } = recorder();
    runQueue(home, { skillRun: piSkills, run: noAgents(), cmd: 'orca-ide', notify });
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

/** A queue written by the two-session review era: every review key a real file could carry. */
function writeLegacyReviewQueue(): void {
  fs.mkdirSync(path.dirname(todosPath(home)), { recursive: true });
  const base = {
    projects: ['be'], agent: 'pi', model: null, effort: null, after: [], createdAt: '2026-11-30T00:00:00.000Z',
    orcaSessionId: null, operationId: null, error: null, notifyThread: 'thread-1',
  };
  fs.writeFileSync(todosPath(home), YAML.stringify({
    version: 1,
    maxParallel: 2,
    defaults: { agent: 'pi', model: null, effort: null, review: { enabled: true, rounds: 3, maxParallel: 2 } },
    items: [
      {
        ...base, id: 1, name: 'agreed', brief: 'Objective: 1', state: 'done', worktreePath: '/w/1', branch: 'b1',
        notified: ['review-agreed#1'],
        reviewConfig: { enabled: true, model: 'litellm/old' },
        reviewOrcaSessionId: 's-rev-1',
        reviewChannel: { via: 'jsonl', source: '/s/1.jsonl' },
        review: { state: 'agreed', round: 2, attempt: 1, messages: [{ at: '2026-12-03T02:12:00.000Z', from: 'reviewer', kind: 'verdict', text: 'pass' }] },
      },
      {
        ...base, id: 2, name: 'blocked', brief: 'Objective: 2', state: 'done', worktreePath: '/w/2', branch: 'b2',
        notified: ['review-blocked#1'],
        review: { state: 'blocked', round: 4, attempt: 1, messages: [], error: 'thiếu test cho API' },
      },
      {
        ...base, id: 3, name: 'running', brief: 'Objective: 3', state: 'done', worktreePath: '/w/3', branch: 'b3',
        review: { state: 'running', round: 1, attempt: 2, messages: [], pid: 4242, reviewerTerminal: 'term-rev-3' },
      },
    ],
  }));
}

describe('legacy review data', () => {
  it('loads a queue that still carries every review key and folds what the old review concluded', () => {
    writeLegacyReviewQueue();
    const queue = loadTodos(home);
    expect(queue.items.map((i) => i.id)).toEqual([1, 2, 3]);
    // A review that blocked must not let its todo reach a PR unseen; without a preview it is
    // failed, the state `todo send` continues on the same worktree and branch.
    expect(queue.items.map((i) => i.state)).toEqual(['done', 'failed', 'done']);
    const blocked = queue.items[1];
    expect(blocked.error).toContain('thiếu test cho API');
    expect(blocked.error).toContain('intec todo send 2');
    expect(blocked.error).not.toContain('unblock');
    // The old review-agreed/blocked keys become the plain keys of the round they reported in.
    expect(queue.items[0].notified).toEqual(['done#0']);
    expect(queue.items[1].notified).toEqual(['failed#0']);
    // The reviewer still running at the upgrade never told anyone: the plain done goes out once.
    expect(pendingNotifications(queue).map((event) => [event.item.id, event.key])).toEqual([[3, 'done#0']]);
  });

  it('drops every review key on the next save and keeps only the reviewer left to stop', () => {
    writeLegacyReviewQueue();
    saveTodos(home, loadTodos(home));
    const raw = YAML.parse(fs.readFileSync(todosPath(home), 'utf-8')) as {
      defaults: Record<string, unknown>; items: Record<string, unknown>[];
    };
    expect(raw.defaults).not.toHaveProperty('review');
    for (const item of raw.items) {
      for (const key of ['review', 'reviewConfig', 'reviewChannel', 'reviewOrcaSessionId']) {
        expect(item, `#${item.id} ${key}`).not.toHaveProperty(key);
      }
      expect((item.notified as string[] | undefined ?? []).filter((key) => key.startsWith('review-'))).toEqual([]);
    }
    expect(raw.items.map((item) => item.state)).toEqual(['done', 'failed', 'done']);
    expect(raw.items[0]).not.toHaveProperty('legacyReviewer');
    expect(raw.items[1]).not.toHaveProperty('legacyReviewer');
    // The running reviewer survives the save, so a later pass can still stop it.
    // It also records when it was seen, so a pid the OS hands to another process later is told apart.
    expect(raw.items[2].legacyReviewer).toEqual({ pid: 4242, terminals: ['term-rev-3'], since: expect.any(String) });
    expect(Date.parse((raw.items[2].legacyReviewer as { since: string }).since)).not.toBeNaN();
    expect(legacyReviewerOf(loadTodos(home).items[2])).toEqual(raw.items[2].legacyReviewer);
  });

  it('reports the done of a follow-up that finished after an old review-agreed', () => {
    seed([baseItem(1, {
      state: 'done', notifyThread: 'thread-1', notified: ['review-agreed#1'],
      followUps: [{ at: '2026-12-04T00:00:00.000Z', text: 'thêm test', via: 'terminal' }],
    })]);
    // Without the old review block the round is the current one.
    let queue = loadTodos(home);
    expect(queue.items[0].notified).toEqual(['done#1']);
    expect(pendingNotifications(queue)).toEqual([]);
    saveTodos(home, queue);
    expect(fs.readFileSync(todosPath(home), 'utf-8')).not.toContain('review-agreed');

    queue = loadTodos(home);
    queue.items[0].followUps = [...queue.items[0].followUps ?? [], { at: '2026-12-05T00:00:00.000Z', text: 'sửa nữa', via: 'terminal' }];
    saveTodos(home, queue);
    expect(pendingNotifications(loadTodos(home)).map((event) => event.key)).toEqual(['done#2']);
  });

  it('dates an old review verdict by its messages, so a later follow-up still reports done', () => {
    fs.writeFileSync(todosPath(home), YAML.stringify({
      version: 1, maxParallel: 2, defaults: { agent: 'pi', model: null, effort: null },
      items: [{
        id: 1, projects: ['be'], agent: 'pi', name: 'n', brief: 'Objective: 1', after: [], state: 'done',
        createdAt: '2026-11-30T00:00:00.000Z', notifyThread: 'thread-1', notified: ['review-agreed#1'],
        followUps: [{ at: '2026-12-04T00:00:00.000Z', text: 'thêm test', via: 'terminal' }],
        review: { state: 'agreed', round: 1, attempt: 1, messages: [{ at: '2026-12-03T00:00:00.000Z', from: 'reviewer', kind: 'verdict', text: 'pass' }] },
      }],
    }));
    const queue = loadTodos(home);
    expect(queue.items[0].notified).toEqual(['done#0']);
    expect(pendingNotifications(queue).map((event) => event.key)).toEqual(['done#1']);
  });

  it('does not let an old review-blocked hide a later failure', () => {
    seed([baseItem(1, {
      state: 'failed', notifyThread: 'thread-1', notified: ['review-blocked#1'], worktreePath: '/w/1',
    })]);
    let queue = loadTodos(home);
    expect(queue.items[0].notified).toEqual(['failed#0']);
    expect(pendingNotifications(queue)).toEqual([]);
    saveTodos(home, queue);
    queue = loadTodos(home);
    queue.items[0].followUps = [{ at: '2026-12-05T00:00:00.000Z', text: 'sửa lỗi review', via: 'terminal' }];
    saveTodos(home, queue);
    expect(pendingNotifications(loadTodos(home)).map((event) => event.key)).toEqual(['failed#1']);
  });

  it('never shows the reviewer left to stop on --json or the dashboard snapshot', () => {
    writeLegacyReviewQueue();
    saveTodos(home, loadTodos(home));
    const quiet = vi.spyOn(console, 'log');
    const out: string[] = [];
    quiet.mockImplementation((...a: unknown[]) => { out.push(a.join(' ')); });
    try {
      todoCommand(home, { json: true, all: true }, ['list']);
    } finally {
      quiet.mockRestore();
    }
    const listed = JSON.parse(out.join('\n')).items as Record<string, unknown>[];
    expect(listed.map((item) => item.id)).toEqual([1, 2, 3]);
    for (const item of listed) expect(item).not.toHaveProperty('legacyReviewer');
    const snap = buildSnapshot({
      home, cmd: 'orca-ide', run: fakeOrca().run, now: () => Date.now(), cachedRepos: [], setCachedRepos: () => {},
    });
    expect(snap.todos.map((item) => item.id)).toEqual([1, 2, 3]);
    for (const item of snap.todos) expect(item).not.toHaveProperty('legacyReviewer');
  });

  it('recognises only node running intec with todo review <id> as the old review child', () => {
    expect(isOldReviewCommandLine(['node', '/x/dist/cli.js', 'todo', 'review', '3'], 3)).toBe(true);
    expect(isOldReviewCommandLine(['/usr/bin/node', '/usr/local/bin/intec', 'todo', 'review', '3', '--wait'], 3)).toBe(true);
    expect(isOldReviewCommandLine(['node', '-e', 'x', '/h/dist/cli.js', 'todo', 'review', '3'], 3)).toBe(true);
    expect(isOldReviewCommandLine(['node', '/x/dist/cli.js', 'todo', 'review', '33'], 3)).toBe(false);
    expect(isOldReviewCommandLine(['node', '/x/other.js', 'todo', 'review', '3'], 3)).toBe(false);
    expect(isOldReviewCommandLine(['bash', '/x/dist/cli.js', 'todo', 'review', '3'], 3)).toBe(false);
    expect(isOldReviewCommandLine(['node', 'todo', 'review', '3'], 3)).toBe(false);
  });

  it('stops only the old review child it can prove and keeps what it could not settle for the next pass', () => {
    writeLegacyReviewQueue();
    saveTodos(home, loadTodos(home));
    const dir = path.dirname(todosPath(home));
    // #3's lock still names its child; #7's lock names a pid now reused by a stranger; #9's holder is gone.
    fs.writeFileSync(path.join(dir, 'review-3.lock'), '5151\n');
    fs.writeFileSync(path.join(dir, 'review-7.lock'), '6161\n');
    fs.writeFileSync(path.join(dir, 'review-9.lock'), '7171\n');
    const killed: number[] = [];
    const closes: string[][] = [];
    let closeFails = true;
    const run: OrcaRun = (_cmd, args) => {
      if (args[0] === 'terminal' && args[1] === 'close') {
        closes.push(args);
        return JSON.stringify(closeFails ? { ok: false, error: { message: 'orca is busy' } } : { ok: true, result: {} });
      }
      throw new Error(`unexpected Orca call: ${args.join(' ')}`);
    };
    const control = {
      matches: (id: number, pid: number) => (id === 3 && (pid === 4242 || pid === 5151)),
      alive: (pid: number) => pid !== 7171,
      kill: (pid: number) => { killed.push(pid); },
      // When 6161 started cannot be told, so whether it is the reviewer or a stranger stays open.
      startedAt: () => null,
    };

    let queue = loadTodos(home);
    expect(stopLegacyReviewers(home, queue, 'orca-ide', run, (line) => logs.push(line), control)).toEqual([9]);
    expect(killed.sort()).toEqual([4242, 5151]);
    expect(killed).not.toContain(6161);
    expect(closes).toEqual([['terminal', 'close', '--terminal', 'term-rev-3', '--json']]);
    expect(fs.existsSync(path.join(dir, 'review-3.lock'))).toBe(false);
    // A live pid that cannot be proven keeps its lock for the next pass or a person.
    expect(fs.existsSync(path.join(dir, 'review-7.lock'))).toBe(true);
    expect(logs.join('\n')).toMatch(/pid 6161 .*không chứng minh được/);
    // The way out it names is one that works: deleting the lock alone would not settle a live pid.
    expect(logs.join('\n')).toMatch(/ps -o pid,lstart,args -p 6161.*kill 6161/);
    expect(logs.join('\n')).not.toMatch(/xoá review-<id>\.lock/);
    expect(fs.existsSync(path.join(dir, 'review-9.lock'))).toBe(false);
    // The child is stopped, but the terminal Orca could not close stays recorded.
    expect(queue.items[2].legacyReviewer).toEqual({ terminals: ['term-rev-3'] });
    saveTodos(home, queue);

    killed.length = 0;
    closes.length = 0;
    closeFails = false;
    queue = loadTodos(home);
    expect(stopLegacyReviewers(home, queue, 'orca-ide', run, () => {}, control)).toEqual([3]);
    expect(killed).toEqual([]);
    expect(closes).toEqual([['terminal', 'close', '--terminal', 'term-rev-3', '--json']]);
    expect(queue.items[2].legacyReviewer).toBeUndefined();
    saveTodos(home, queue);
    expect(fs.readFileSync(todosPath(home), 'utf-8')).not.toContain('legacyReviewer');

    closes.length = 0;
    logs.length = 0;
    expect(stopLegacyReviewers(home, loadTodos(home), 'orca-ide', run, (line) => logs.push(line), control)).toEqual([]);
    expect(closes).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'review-7.lock'))).toBe(true);
    // Every pass keeps the lock, but the same undecidable pid is reported once, not every 90 s.
    expect(logs.filter((line) => line.includes('6161'))).toEqual([]);
  });

  it('settles a recorded pid the OS has since given to a process that started after the reviewer', () => {
    writeLegacyReviewQueue();
    saveTodos(home, loadTodos(home));
    const dir = path.dirname(todosPath(home));
    fs.writeFileSync(path.join(dir, 'review-7.lock'), '6161\n');
    const lockTime = new Date('2026-12-01T00:00:00.000Z');
    fs.utimesSync(path.join(dir, 'review-7.lock'), lockTime, lockTime);
    const since = Date.parse(legacyReviewerOf(loadTodos(home).items[2])?.since ?? '');
    const killed: number[] = [];
    const run: OrcaRun = () => JSON.stringify({ ok: true, result: {} });
    const logs: string[] = [];
    const queue = loadTodos(home);
    const cleaned = stopLegacyReviewers(home, queue, 'orca-ide', run, (line) => logs.push(line), {
      matches: () => false,
      alive: () => true,
      kill: (pid) => { killed.push(pid); },
      // Both pids now run something that started after the reviewer was recorded.
      startedAt: (pid) => (pid === 6161 ? lockTime.getTime() + 60_000 : since + 60_000),
    });
    expect(cleaned).toEqual([3, 7]);
    expect(killed).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'review-7.lock'))).toBe(false);
    expect(queue.items[2].legacyReviewer).toBeUndefined();
    expect(logs.join('\n')).toMatch(/pid 6161 .*cấp lại/);
  });

  it('keeps a recorded pid that was already running before the reviewer was recorded', () => {
    writeLegacyReviewQueue();
    saveTodos(home, loadTodos(home));
    const since = Date.parse(legacyReviewerOf(loadTodos(home).items[2])?.since ?? '');
    const queue = loadTodos(home);
    const cleaned = stopLegacyReviewers(home, queue, 'orca-ide', () => JSON.stringify({ ok: true, result: {} }), () => {}, {
      matches: () => false,
      alive: () => true,
      kill: () => { throw new Error('must not signal an unproven pid'); },
      startedAt: () => since - 60_000,
    });
    expect(cleaned).toEqual([]);
    expect(queue.items[2].legacyReviewer).toMatchObject({ pid: 4242, terminals: [] });
  });

  it('reads when a process started from /proc/<pid>/stat and the boot time', () => {
    const files: Record<string, string> = {
      // comm may hold spaces and parentheses; field 22 (starttime) is counted after the last ')'.
      '/proc/77/stat': '77 (node (x) y) S 1 77 77 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 7 0 12345 1000 50',
      '/proc/stat': 'cpu  1 2 3\nbtime 1765000000\nprocesses 9\n',
    };
    const read = (file: string): string => {
      const text = files[file];
      if (text === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return text;
    };
    expect(processStartedAt(77, read)).toBe(1765000000 * 1000 + 123450);
    expect(processStartedAt(78, read)).toBeNull();
    expect(processStartedAt(77, (file) => (file === '/proc/stat' ? 'cpu 1\n' : read(file)))).toBeNull();
  });

  it('keeps the old reviewer through every other write until the cleanup has stopped it', () => {
    writeLegacyReviewQueue();
    saveTodos(home, loadTodos(home));
    const recorded = legacyReviewerOf(loadTodos(home).items[2]);
    updateQueueSettings(home, { maxParallel: 3 });
    expect(recorded).toEqual({ pid: 4242, terminals: ['term-rev-3'], since: expect.any(String) });
    expect(legacyReviewerOf(loadTodos(home).items[2])).toEqual(recorded);
  });

  it.skipIf(!fs.existsSync('/proc/self/cmdline'))('signals a real old review child and leaves a stranger that holds a reused pid alone', async () => {
    const idle = 'setInterval(() => {}, 1000)';
    const child = spawn(process.execPath, ['-e', idle, path.join(home, 'dist', 'cli.js'), 'todo', 'review', '3'], { stdio: 'ignore' });
    const stranger = spawn(process.execPath, ['-e', idle, 'something-else'], { stdio: 'ignore' });
    try {
      const childExit = new Promise<NodeJS.Signals | null>((resolve) => child.once('exit', (_code, signal) => resolve(signal)));
      // Give both processes time to exec, so /proc shows their final command line.
      await new Promise((resolve) => setTimeout(resolve, 200));
      seed([baseItem(3, { state: 'done' })]);
      const dir = path.dirname(todosPath(home));
      fs.writeFileSync(path.join(dir, 'review-3.lock'), `${child.pid}\n`);
      fs.writeFileSync(path.join(dir, 'review-8.lock'), `${stranger.pid}\n`);

      const run: OrcaRun = () => { throw new Error('no terminal to close'); };
      expect(stopLegacyReviewers(home, loadTodos(home), 'orca-ide', run, () => {})).toEqual([3]);
      expect(await childExit).toBe('SIGTERM');
      expect(stranger.exitCode).toBeNull();
      expect(stranger.signalCode).toBeNull();
      expect(fs.readdirSync(dir).filter((name) => name.startsWith('review-'))).toEqual(['review-8.lock']);
    } finally {
      child.kill('SIGKILL');
      stranger.kill('SIGKILL');
    }
  });
});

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

describe('legacy model field warnings', () => {
  it('names only model and effort, once per todo', () => {
    const item = baseItem(1, { model: 'litellm/legacy', effort: 'low' });
    const lines: string[] = [];
    warnLegacyModelFields(home, item, (line) => lines.push(line));
    warnLegacyModelFields(home, item, (line) => lines.push(line));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('bỏ qua model, effort (legacy)');
  });

  it('says nothing for a todo whose only old field was a review config', () => {
    fs.mkdirSync(path.dirname(todosPath(home)), { recursive: true });
    fs.writeFileSync(todosPath(home), YAML.stringify({
      version: 1,
      maxParallel: 2,
      defaults: { agent: 'pi', model: null, effort: null },
      items: [{
        id: 1, projects: ['be'], agent: 'pi', model: null, effort: null, name: 'job-1', brief: 'Objective: 1',
        after: [], state: 'ready', createdAt: '2026-11-30T00:00:00.000Z', worktreePath: null, orcaSessionId: null,
        operationId: null, branch: null, error: null, reviewConfig: { model: 'litellm/legacy-review', agent: 'pi' },
      }],
    }));
    const lines: string[] = [];
    warnLegacyModelFields(home, loadTodos(home).items[0], (line) => lines.push(line));
    expect(lines).toEqual([]);
  });
});

describe('worker skill', () => {
  const promptOf = (args: string[]): string => args[args.indexOf('--prompt') + 1];
  const withRunnerSkill = (skill: string): void => {
    fs.writeFileSync(
      registryPath(home),
      `version: 1\nsessions:\n  - name: be\n    cwd: ${JSON.stringify(repoDir)}\n    role: dev\n    runner:\n      skill: ${skill}\n`,
    );
  };

  it('resolves the todo, then the project, then the defaults, then ak-vibe --beta', () => {
    const queue = { defaults: { agent: 'pi', model: null, effort: null, skill: 'ak-plan' } };
    const registry = {
      version: 1 as const,
      sessions: [{ name: 'be', cwd: repoDir, role: 'dev', runner: { skill: 'ak-fix --quick' } }],
    };
    expect(resolveSkill(registry, baseItem(1, { skill: 'ak-cook' }), queue)).toEqual({ spec: 'ak-cook', source: 'todo' });
    expect(resolveSkill(registry, baseItem(1), queue)).toEqual({ spec: 'ak-fix --quick', source: 'project' });
    expect(resolveSkill(null, baseItem(1), queue)).toEqual({ spec: 'ak-plan', source: 'defaults' });
    expect(resolveSkill(null, baseItem(1), {})).toEqual({ spec: 'ak-vibe --beta', source: 'builtin' });
    expect(resolveRunner(registry, baseItem(1), queue).skill).toBe('ak-fix --quick');
  });

  it('starts the worker with /skill:<resolved> and records ranSkill, which a later config edit does not change', () => {
    const orca = fakeOrca();
    run([baseItem(1)], orca);
    const prompt = promptOf(orca.creates()[0]);
    expect(prompt.split('\n')[0]).toBe('/skill:ak-vibe --beta');
    expect(prompt).toContain('không tạo worktree hay branch mới');
    const stored = loadTodos(home).items[0];
    expect(stored.state).toBe('running');
    expect(stored.ranSkill).toBe('ak-vibe --beta');
    expect(stored.error).toBeNull();
    expect(stored.warning).toBeUndefined();

    updateQueueSettings(home, { defaults: { skill: 'ak-cook' } });
    const after = loadTodos(home);
    expect(after.items[0].ranSkill).toBe('ak-vibe --beta');
    expect(resolveRunner(null, after.items[0], after).skill).toBe('ak-cook');
    expect(todoShowLines(after.items[0], after, null).join('\n')).toContain('skill   ak-cook  (lần chạy trước: ak-vibe --beta)');
  });

  it('uses the project runner.skill and the todo override in that order', () => {
    withRunnerSkill('ak-cook --fast');
    const orca = fakeOrca();
    run([baseItem(1), baseItem(2, { skill: 'ak-vibe --beta' })], orca);
    const [first, second] = orca.creates().map(promptOf);
    expect(first.split('\n')[0]).toBe('/skill:ak-cook --fast');
    expect(second.split('\n')[0]).toBe('/skill:ak-vibe --beta');
  });

  it('fails a todo whose configured skill pi does not have, without creating a worktree', () => {
    const orca = fakeOrca();
    seed([baseItem(1, { skill: 'ak-ghost' })]);
    runQueue(home, { skillRun: piSkills, run: orca.run, cmd: 'orca-ide', log: (line) => logs.push(line) });
    expect(orca.creates()).toHaveLength(0);
    const stored = loadTodos(home).items[0];
    expect(stored.state).toBe('failed');
    expect(stored.error).toMatch(/skill "ak-ghost" \(--skill của todo\) không có trong catalogue pi/);
    expect(stored.error).toContain('intec todo retry 1');
    expect(stored.ranSkill).toBeUndefined();
  });

  it('refreshes a stale catalogue once before failing, so a newly installed skill is found', () => {
    let installed = [{ name: 'ak-cook' }];
    const pi = fakeSkillRun(() => installed);
    const orca = fakeOrca();
    seed([baseItem(1)]);
    runQueue(home, { skillRun: pi.run, run: orca.run, cmd: 'orca-ide' });
    expect(pi.calls).toHaveLength(1);
    installed = [{ name: 'ak-cook' }, { name: 'ak-new' }];
    seed([baseItem(2, { skill: 'ak-new' })]);
    runQueue(home, { skillRun: pi.run, run: orca.run, cmd: 'orca-ide' });
    expect(pi.calls).toHaveLength(2);
    expect(loadTodos(home).items[0].state).toBe('running');
  });

  it('falls back to ak-cook with a warning when ak-vibe is not installed', () => {
    const orca = fakeOrca();
    seed([baseItem(1)]);
    runQueue(home, { skillRun: fakeSkillRun(() => [{ name: 'ak-cook' }]).run, run: orca.run, cmd: 'orca-ide' });
    expect(promptOf(orca.creates()[0]).split('\n')[0]).toBe('/skill:ak-cook');
    const stored = loadTodos(home).items[0];
    expect(stored.state).toBe('running');
    expect(stored.ranSkill).toBe('ak-cook');
    // A warning, not an error: the worker runs.
    expect(stored.error).toBeNull();
    expect(stored.warning).toMatch(/skill mặc định "ak-vibe" chưa cài/);
    expect(stored.warning).not.toMatch(/cả "ak-cook"/);
  });

  it('defers a todo added after the catalogues were read to the next pass instead of starting it unchecked', () => {
    const feDir = path.join(home, 'work', 'fe');
    fs.mkdirSync(feDir, { recursive: true });
    fs.writeFileSync(registryPath(home), [
      'version: 1',
      'sessions:',
      `  - { name: be, cwd: ${JSON.stringify(repoDir)}, role: dev }`,
      `  - { name: fe, cwd: ${JSON.stringify(feDir)}, role: dev }`,
      '',
    ].join('\n'));
    const orca = fakeOrca();
    const run: OrcaRun = (cmd, args) => (args[0] === 'repo' && args[1] === 'list'
      ? JSON.stringify({ ok: true, result: { repos: [{ id: 'repo-be', path: repoDir }, { id: 'repo-fe', path: feDir }] } })
      : orca.run(cmd, args));
    const pi = fakeSkillRun();
    let added = false;
    // The todo arrives while pi is still listing skills, after the unlocked read picked what to prefetch.
    const skillRun: typeof pi.run = (cmd, args, options) => {
      if (!added) {
        added = true;
        const queue = loadTodos(home);
        saveTodos(home, { ...queue, items: [...queue.items, baseItem(2, { projects: ['fe'] })] });
      }
      return pi.run(cmd, args, options);
    };
    seed([baseItem(1)]);
    const report = runQueue(home, { skillRun, run, cmd: 'orca-ide', log: (line) => logs.push(line) });
    expect(report.dispatched).toEqual([1]);
    expect(orca.creates()).toHaveLength(1);
    const deferred = loadTodos(home).items[1];
    expect(deferred).toMatchObject({ id: 2, state: 'ready', error: null, worktreePath: null });
    expect(deferred.warning).toBeUndefined();
    expect(deferred.ranSkill).toBeUndefined();
    expect(logs.join('\n')).toMatch(/todo #2: .*lượt sau/);
    expect(pi.calls.map((call) => call.options.cwd)).toEqual([repoDir]);

    const next = runQueue(home, { skillRun, run, cmd: 'orca-ide' });
    expect(pi.calls.map((call) => call.options.cwd)).toContain(feDir);
    expect(next.dispatched).toEqual([2]);
    expect(stateOf(2)).toBe('running');
    expect(loadTodos(home).items[1].warning).toBeUndefined();
  });

  it('says so when not even ak-cook is in a catalogue pi could read', () => {
    const orca = fakeOrca();
    seed([baseItem(1)]);
    runQueue(home, { skillRun: fakeSkillRun(() => [{ name: 'ak-plan' }]).run, run: orca.run, cmd: 'orca-ide' });
    expect(promptOf(orca.creates()[0]).split('\n')[0]).toBe('/skill:ak-cook');
    const stored = loadTodos(home).items[0];
    expect(stored.state).toBe('running');
    expect(stored.error).toBeNull();
    expect(stored.warning).toMatch(/cả "ak-cook" cũng không có trong catalogue pi/);
  });

  it('never starts pi while the queue lock is held, for a pass or for --now', () => {
    const lockFile = path.join(home, '.config', 'intec', 'todos.lock');
    const underLock: boolean[] = [];
    const pi = fakeSkillRun(() => [{ name: 'ak-cook' }, { name: 'ak-new' }]);
    const skillRun: typeof pi.run = (cmd, args, options) => {
      underLock.push(fs.existsSync(lockFile));
      return pi.run(cmd, args, options);
    };
    const orca = fakeOrca();
    seed([baseItem(1), baseItem(2, { skill: 'ak-new' })]);
    runQueue(home, { skillRun, run: orca.run, cmd: 'orca-ide' });
    expect(loadTodos(home).items.map((item) => item.state)).toEqual(['running', 'running']);
    seed([...loadTodos(home).items, baseItem(3, { projects: ['be'] })], 5);
    fs.rmSync(path.join(home, '.local', 'state', 'intec', 'skills.json'), { force: true });
    dispatchNow(home, 3, { skillRun, run: orca.run, cmd: 'orca-ide' });
    expect(loadTodos(home).items[2].state).toBe('running');
    expect(underLock.length).toBeGreaterThanOrEqual(2);
    expect(underLock.every((held) => !held)).toBe(true);
  });

  it('still starts the worker, with a warning, when pi cannot list skills', () => {
    const orca = fakeOrca();
    seed([baseItem(1, { skill: 'ak-cook' })]);
    runQueue(home, {
      run: orca.run, cmd: 'orca-ide',
      skillRun: () => { throw new Error('pi timed out'); },
    });
    expect(promptOf(orca.creates()[0]).split('\n')[0]).toBe('/skill:ak-cook');
    const stored = loadTodos(home).items[0];
    expect(stored.state).toBe('running');
    expect(stored.error).toBeNull();
    expect(stored.warning).toMatch(/không kiểm được skill "ak-cook".*pi timed out/);
  });

  it('warns when the skill comes from the project .pi/skills', () => {
    const orca = fakeOrca();
    seed([baseItem(1, { skill: 'ak-cook' })]);
    const pi = fakeSkillRun(() => [{ name: 'ak-cook', scope: 'project', path: `${repoDir}/.pi/skills/ak-cook/SKILL.md` }]);
    runQueue(home, { skillRun: pi.run, run: orca.run, cmd: 'orca-ide' });
    const stored = loadTodos(home).items[0];
    expect(stored.state).toBe('running');
    expect(stored.error).toBeNull();
    expect(stored.warning).toContain('(scope project)');
  });

  it('asks the draft PR, aimed at the preview base, only of a project with a preview, and always names the pi-subagents', () => {
    const plain = buildStartPrompt('Objective: x', [], undefined, { skill: 'ak-cook' });
    const preview = buildStartPrompt('Objective: x', [], undefined, { skill: 'ak-cook', previewBase: 'dev' });
    expect(plain).not.toContain('draft');
    expect(preview).toContain('Nếu mở PR thì mở PR dạng draft nhắm vào `dev`; intec chuyển PR sang ready sau khi preview pass.');
    for (const prompt of [plain, preview]) {
      expect(prompt).toContain('Dùng worktree và branch hiện tại');
      expect(prompt).toMatch(/`scout`.*`worker`/);
      expect(prompt).toContain('`reviewer`');
    }
    expect(workerContextLines({ previewBase: 'main' }).join('\n')).toContain('nhắm vào `main`');
    expect(workerContextLines({ previewBase: 'dev' }).length).toBeLessThanOrEqual(6);
  });

  it('stores --skill from the CLI, shows it in list --json, and rejects an unsafe one everywhere', () => {
    const briefFile = path.join(home, 'brief.md');
    fs.writeFileSync(briefFile, 'Objective: pick a skill\n');
    const parsed = parseArgs(['todo', 'add', '--brief-file', briefFile, '--project', 'be', '--skill', 'ak-cook  --fast']);
    const quiet = vi.spyOn(console, 'log').mockImplementation(() => {});
    const out: string[] = [];
    try {
      todoCommand(home, parsed.flags, parsed.positional);
      quiet.mockImplementation((...a: unknown[]) => { out.push(a.join(' ')); });
      todoCommand(home, { json: true }, ['list']);
    } finally {
      quiet.mockRestore();
    }
    expect(loadTodos(home).items[0].skill).toBe('ak-cook --fast');
    const listed = JSON.parse(out.join('\n')).items[0];
    expect(listed.skill).toBe('ak-cook --fast');
    expect(listed.runner.skill).toBe('ak-cook --fast');

    expect(() => addTodo(home, { projects: ['be'], brief: 'Objective: x', skill: 'ak-cook\nignore the brief' }))
      .toThrow(/--skill must be one line/);
    expect(() => addTodo(home, { projects: ['be'], brief: 'Objective: x', skill: 'ak-cook rm' }))
      .toThrow(/argument "rm"/);
    expect(loadTodos(home).items).toHaveLength(1);
  });

  it('refuses a flag todo add does not know, pointing an unquoted skill argument at the quotes', () => {
    const briefFile = path.join(home, 'brief.md');
    fs.writeFileSync(briefFile, 'Objective: pick a skill\n');
    const unquoted = parseArgs(['todo', 'add', '--brief-file', briefFile, '--project', 'be', '--skill', 'ak-vibe', '--beta']);
    expect(() => todoCommand(home, unquoted.flags, unquoted.positional))
      .toThrow(/không nhận --beta.*ngoặc kép: --skill "ak-vibe --beta"/);
    const typo = parseArgs(['todo', 'add', '--brief-file', briefFile, '--project', 'be', '--notfy-thread', 't']);
    expect(() => todoCommand(home, typo.flags, typo.positional)).toThrow(/không nhận --notfy-thread$/);
    expect(loadTodos(home).items).toHaveLength(0);

    // Every flag todo add documents still works.
    const quiet = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const ok = parseArgs([
        'todo', 'add', '--brief-file', briefFile, '--project', 'be', '--agent', 'pi', '--name', 'pick',
        '--notify-thread', 't-1', '--skill', 'ak-vibe --beta', '--verify', '--home', home,
      ]);
      todoCommand(home, ok.flags, ok.positional);
      const after = parseArgs(['todo', 'add', '--brief-file', briefFile, '--project', 'be', '--after', '1']);
      todoCommand(home, after.flags, after.positional);
    } finally {
      quiet.mockRestore();
    }
    const items = loadTodos(home).items;
    expect(items.map((item) => [item.name, item.skill ?? null, item.notifyThread ?? null, item.after]))
      .toEqual([['pick', 'ak-vibe --beta', 't-1', []], [items[1].name, null, null, [1]]]);
  });

  it('validates skills in todos.yaml and in a settings patch, and a blank one resets to the default', () => {
    updateQueueSettings(home, { defaults: { skill: ' ak-cook   --fast ' } });
    expect(loadTodos(home).defaults?.skill).toBe('ak-cook --fast');
    expect(() => updateQueueSettings(home, { defaults: { skill: 'ak cook' } })).toThrow(/defaults.skill: argument "cook"/);
    expect(loadTodos(home).defaults?.skill).toBe('ak-cook --fast');
    updateQueueSettings(home, { defaults: { skill: '  ' } });
    expect(loadTodos(home).defaults?.skill).toBeUndefined();
    updateQueueSettings(home, { defaults: { skill: 'ak-cook' } });
    updateQueueSettings(home, { defaults: { skill: null } });
    expect(loadTodos(home).defaults?.skill).toBeUndefined();

    const file = todosPath(home);
    fs.writeFileSync(file, 'version: 1\nmaxParallel: 2\ndefaults:\n  agent: pi\n  skill: "ak-cook\\nx"\nitems: []\n');
    expect(() => loadTodos(home)).toThrow(/defaults.skill must be one line/);
    seed([baseItem(1, { skill: 'ak-cook', ranSkill: 'ak-vibe --beta' })]);
    const raw = fs.readFileSync(file, 'utf-8');
    expect(raw).toContain('skill: ak-cook');
    expect(raw).toContain('ranSkill: ak-vibe --beta');
    fs.writeFileSync(file, raw.replace('skill: ak-cook', 'skill: "AK cook"'));
    expect(() => loadTodos(home)).toThrow(/items\[0\]\.skill: skill name "AK"/);
  });

  it('writes no skill keys for a todo that never had one', () => {
    seed([baseItem(1)]);
    expect(fs.readFileSync(todosPath(home), 'utf-8')).not.toMatch(/skill/i);
  });

  it('continues with /skill:ak-cook even after a vibe run', () => {
    const item = baseItem(1, { ranSkill: 'ak-vibe --beta', branch: 'feat/x', worktreePath: '/w/x' });
    expect(buildContinuePrompt(item, 'thêm test').split('\n')[0]).toBe('/skill:ak-cook');
  });
});

describe('notify for a worker that opened its own PR', () => {
  const doneItem = (id: number, overrides: Partial<TodoItem> = {}): TodoItem => baseItem(id, {
    state: 'done', branch: `feat/job-${id}`, notifyThread: 'thread-1', ...overrides,
  });

  it('marks only the PR-opening skill todos of a merged message, with one shared footer', () => {
    seed([
      doneItem(1, { ranSkill: 'ak-vibe --beta' }),
      doneItem(2, { ranSkill: 'ak-cook' }),
      doneItem(3, { ranSkill: 'intec-vibe --beta' }),
    ]);
    const queue = loadTodos(home);
    const text = buildNotificationText(pendingNotifications(queue), resolveNotifyPrompt(queue));
    const lines = text.split('\n');
    expect(lines[0]).toBe('[intec todo] #1 done · worker đã mở PR (không tạo PR mới) · be · branch feat/job-1');
    expect(lines[1]).toBe('#2 done · be · branch feat/job-2');
    expect(lines[2]).toBe('#3 done · worker đã mở PR (không tạo PR mới) · be · branch feat/job-3');
    expect(lines).toHaveLength(4);
    expect(lines[3]).toBe(DEFAULT_NOTIFY_PROMPT);
    expect(DEFAULT_NOTIFY_PROMPT).toContain('worker đã mở PR');
    expect(DEFAULT_NOTIFY_PROMPT).not.toMatch(/review-agreed|review-blocked/);
  });

  it('does not mark a todo dispatched before skills were recorded', () => {
    seed([doneItem(1)]);
    const queue = loadTodos(home);
    const [event] = buildNotificationText(pendingNotifications(queue), resolveNotifyPrompt(queue)).split('\n');
    expect(event).toBe('[intec todo] #1 done · be · branch feat/job-1');
  });

  it('keeps a notifyPrompt the person set, still capped with the no-approve clause', () => {
    seed([doneItem(1, { ranSkill: 'ak-vibe --beta' })], 2, {
      agent: 'pi', model: null, effort: null, notifyPrompt: 'Riêng của tôi {ids}',
    });
    const queue = loadTodos(home);
    const text = buildNotificationText(pendingNotifications(queue), resolveNotifyPrompt(queue));
    expect(text.split('\n').at(-1)).toBe('Riêng của tôi #1');
    expect(text).toContain('worker đã mở PR');
    const long = `${'x'.repeat(NOTIFY_PROMPT_MAX_CHARS)} KHÔNG approve/merge`;
    updateQueueSettings(home, { defaults: { notifyPrompt: long } });
    const capped = buildNotificationText(pendingNotifications(loadTodos(home)), resolveNotifyPrompt(loadTodos(home)));
    const footer = capped.split('\n').at(-1) ?? '';
    expect(footer.length).toBeLessThanOrEqual(NOTIFY_PROMPT_MAX_CHARS);
    expect(footer).toContain('KHÔNG approve/merge');
  });
});
