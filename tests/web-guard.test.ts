import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  checkBash, checkWritePath, allowedRoots, bashWriteTargets, isInside, loadRunForCwd, patchRun, realPath,
  MAX_REMINDERS,
} from '../extensions/intec-guard/index.js';
import {
  blankRun, checklistFromEntries, detectTodo, activityLabel, mergeRun, modelLabel, assistantText, runFile,
  stateHome, THROTTLE_MS,
} from '../extensions/intec-status/index.js';
import { readQueue, findTodoForCwd, parseYaml, type TodoSnapshot } from '../extensions/intec-status/todos.js';
import { loadTodos, saveTodos, type TodoQueue } from '../src/todos.js';
import { parseRun, readRun, writeRun, listRuns, isStale, STALE_MINUTES } from '../src/dashboard/runs.js';

let home: string;
let worktree: string;
let outside: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-guard-'));
  worktree = path.join(home, 'wt', 'feat');
  outside = path.join(home, 'elsewhere');
  fs.mkdirSync(worktree, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

const workspace = () => ({ worktreePath: worktree, worktrees: [path.join(home, 'wt', 'extra')] });

describe('path containment', () => {
  it('allows the worktree root and files below it', () => {
    expect(checkWritePath(workspace(), worktree, home).allowed).toBe(true);
    expect(checkWritePath(workspace(), path.join(worktree, 'src', 'a.ts'), home).allowed).toBe(true);
    expect(checkWritePath(workspace(), path.join(home, 'wt', 'extra', 'b.ts'), home).allowed).toBe(true);
  });

  it('blocks a path outside every worktree', () => {
    const verdict = checkWritePath(workspace(), path.join(outside, 'a.ts'), home);
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toMatch(/outside the todo worktree/);
  });

  it('blocks a parent directory and the main checkout', () => {
    expect(checkWritePath(workspace(), path.join(home, 'wt'), home).allowed).toBe(false);
    expect(checkWritePath(workspace(), '/home/vif/tuan-vu/intec-kit/src/cli.ts', home).allowed).toBe(false);
  });

  it('resolves a relative path against the session cwd', () => {
    expect(checkWritePath(workspace(), 'src/a.ts', worktree).allowed).toBe(true);
    expect(checkWritePath(workspace(), '../../elsewhere/a.ts', worktree).allowed).toBe(false);
  });

  it('follows symlinks instead of trusting the literal path', () => {
    const link = path.join(worktree, 'escape');
    fs.symlinkSync(outside, link);
    expect(checkWritePath(workspace(), path.join(link, 'a.ts'), home).allowed).toBe(false);
    const insideLink = path.join(worktree, 'inner');
    fs.symlinkSync(path.join(worktree, 'src'), insideLink);
    fs.mkdirSync(path.join(worktree, 'src'), { recursive: true });
    expect(checkWritePath(workspace(), path.join(insideLink, 'a.ts'), home).allowed).toBe(true);
    expect(realPath(link)).toBe(fs.realpathSync(outside));
  });

  it('treats a sibling name with the same prefix as outside', () => {
    const sibling = `${worktree}-2`;
    fs.mkdirSync(sibling, { recursive: true });
    expect(isInside(realPath(worktree), realPath(sibling))).toBe(false);
    expect(checkWritePath(workspace(), path.join(sibling, 'a.ts'), home).allowed).toBe(false);
  });

  it('blocks everything when no worktree is recorded', () => {
    const verdict = checkWritePath({ worktreePath: null, worktrees: [] }, worktree, home);
    expect(verdict.allowed).toBe(false);
    expect(allowedRoots(undefined)).toEqual([]);
  });
});

describe('bash write detection', () => {
  it('finds redirections, tee, cp/mv destinations and rm operands', () => {
    expect(bashWriteTargets('echo hi > /tmp/a.txt').map((v) => v.path)).toEqual(['/tmp/a.txt']);
    expect(bashWriteTargets('echo hi >> /tmp/a.txt').map((v) => v.path)).toEqual(['/tmp/a.txt']);
    expect(bashWriteTargets('cat x | tee -a /tmp/b.txt').map((v) => v.path)).toEqual(['/tmp/b.txt']);
    expect(bashWriteTargets('cp a.ts /tmp/c.ts').map((v) => v.path)).toEqual(['/tmp/c.ts']);
    expect(bashWriteTargets('mv ./a /tmp/d').map((v) => v.path)).toEqual(['/tmp/d']);
    expect(bashWriteTargets('rm -rf /tmp/e').map((v) => v.path)).toEqual(['/tmp/e']);
  });

  it('ignores descriptor plumbing and /dev/null', () => {
    expect(bashWriteTargets('run 2>&1 > /dev/null')).toEqual([]);
    expect(bashWriteTargets('echo hi >&2')).toEqual([]);
    expect(bashWriteTargets('ls -la | grep x')).toEqual([]);
  });

  it('leaves relative paths to the shell, which already runs inside the worktree', () => {
    expect(bashWriteTargets('echo hi > out.txt')).toEqual([]);
    expect(bashWriteTargets('rm -rf build')).toEqual([]);
  });

  it('blocks a write to an absolute path outside the worktree', () => {
    const target = path.join(outside, 'leak.txt');
    const verdict = checkBash(workspace(), `echo pwned > ${target}`, worktree);
    expect(verdict.allowed).toBe(false);
    expect(verdict.violations[0].path).toBe(target);
  });

  it('allows a write inside the worktree, including a symlink-free absolute path', () => {
    const target = path.join(worktree, 'notes.txt');
    expect(checkBash(workspace(), `echo ok > ${target}`, worktree).allowed).toBe(true);
  });

  it('does not block when the todo has no workspace at all', () => {
    expect(checkBash(undefined, 'echo hi > /tmp/x', worktree).allowed).toBe(true);
  });
});

describe('todo detection by cwd', () => {
  function snapshot(overrides: Partial<TodoSnapshot>): TodoSnapshot {
    return {
      id: 1,
      state: 'running',
      projects: ['fe'],
      agent: 'pi',
      model: null,
      effort: null,
      name: 'job',
      worktreePath: worktree,
      worktrees: [],
      orcaSessionId: null,
      ...overrides,
    };
  }

  it('matches a running todo whose worktree contains the cwd', () => {
    const items = [snapshot({})];
    expect(findTodoForCwd(items, worktree)?.id).toBe(1);
    fs.mkdirSync(path.join(worktree, 'src'), { recursive: true });
    expect(findTodoForCwd(items, path.join(worktree, 'src'))?.id).toBe(1);
  });

  it('matches through a symlinked cwd', () => {
    const link = path.join(home, 'link');
    fs.symlinkSync(worktree, link);
    expect(findTodoForCwd([snapshot({})], link)?.id).toBe(1);
  });

  it('matches an extra worktree of the same todo', () => {
    const extra = path.join(home, 'wt', 'extra');
    fs.mkdirSync(extra, { recursive: true });
    expect(findTodoForCwd([snapshot({ worktrees: [extra] })], extra)?.id).toBe(1);
  });

  it('ignores a todo that is not running and a cwd outside every worktree', () => {
    expect(findTodoForCwd([snapshot({ state: 'ready' })], worktree)).toBeNull();
    expect(findTodoForCwd([snapshot({})], outside)).toBeNull();
  });

  it('prefers the deepest matching root when two todos overlap', () => {
    const inner = path.join(worktree, 'nested');
    fs.mkdirSync(inner, { recursive: true });
    const items = [snapshot({ id: 1 }), snapshot({ id: 2, worktreePath: inner })];
    expect(findTodoForCwd(items, inner)?.id).toBe(2);
  });
});

describe('todos.yaml reader', () => {
  function seedQueue(): TodoQueue {
    const queue: TodoQueue = {
      version: 1,
      maxParallel: 3,
      defaults: { agent: 'pi', model: 'litellm/m', effort: 'high' },
      items: [{
        id: 7,
        projects: ['fe', 'be'],
        agent: 'pi',
        model: null,
        effort: null,
        name: 'them-web',
        brief: '/ak-cook\n\nObjective: thêm web\n\n- ý một\n- ý hai',
        after: [],
        state: 'running',
        createdAt: '2026-11-30T00:00:00.000Z',
        worktreePath: worktree,
        worktrees: [path.join(home, 'wt', 'extra')],
        orcaSessionId: 'abc',
        operationId: null,
        branch: 'feat/x',
        error: null,
      }],
    };
    saveTodos(home, queue);
    return queue;
  }

  it('reads what saveTodos writes, including nested lists and block scalars', () => {
    seedQueue();
    const file = path.join(home, '.config', 'intec', 'todos.yaml');
    const snapshot = readQueue(file);
    expect(snapshot?.maxParallel).toBe(3);
    expect(snapshot?.items).toHaveLength(1);
    expect(snapshot?.items[0]).toMatchObject({
      id: 7,
      state: 'running',
      projects: ['fe', 'be'],
      name: 'them-web',
      worktreePath: worktree,
      orcaSessionId: 'abc',
    });
    expect(snapshot?.items[0].worktrees).toEqual([path.join(home, 'wt', 'extra')]);
  });

  it('agrees with the CLI loader on the same file', () => {
    seedQueue();
    const fromCli = loadTodos(home);
    const fromExtension = readQueue(path.join(home, '.config', 'intec', 'todos.yaml'));
    expect(fromExtension?.items.map((i) => i.id)).toEqual(fromCli.items.map((i) => i.id));
    expect(fromExtension?.items[0].worktreePath).toBe(fromCli.items[0].worktreePath);
    expect(fromExtension?.maxParallel).toBe(fromCli.maxParallel);
  });

  it('reads a hand-written queue with quoted scalars and inline lists', () => {
    fs.mkdirSync(path.dirname(path.join(home, '.config', 'intec', 'todos.yaml')), { recursive: true });
    fs.writeFileSync(path.join(home, '.config', 'intec', 'todos.yaml'), [
      'version: 1',
      'maxParallel: 2',
      'items:',
      "  - id: 1",
      "    projects: [fe]",
      "    agent: pi",
      "    name: 'quoted name'",
      "    state: running",
      `    worktreePath: '${worktree}'`,
      "    after: []",
    ].join('\n'));
    const queue = readQueue(path.join(home, '.config', 'intec', 'todos.yaml'));
    expect(queue?.items[0].name).toBe('quoted name');
    expect(queue?.items[0].worktreePath).toBe(worktree);
  });

  it('returns null when the queue file is absent', () => {
    expect(readQueue(path.join(home, 'nope.yaml'))).toBeNull();
    expect(detectTodo(path.join(home, 'nope.yaml'), worktree)).toBeNull();
  });

  it('parses numbers, booleans and nulls instead of strings', () => {
    const parsed = parseYaml('a: 1\nb: true\nc: null\nd: 1.5\ne: []\n') as Record<string, unknown>;
    expect(parsed).toEqual({ a: 1, b: true, c: null, d: 1.5, e: [] });
  });
});

describe('run state schema', () => {
  function sampleRun() {
    return blankRun({
      id: 3,
      state: 'running',
      projects: ['fe'],
      agent: 'pi',
      model: 'litellm/m',
      effort: 'high',
      name: 'job',
      worktreePath: worktree,
      worktrees: [],
      orcaSessionId: null,
    }, 'sess-1', '2026-11-30T10:00:00.000Z');
  }

  it('accepts the record the status extension writes', () => {
    const run = sampleRun();
    run.phase = 'working';
    run.checklist = [{ key: 'a', subject: 'Đọc code', status: 'in_progress' }];
    run.lastActivity = { type: 'tool', label: 'read', at: '2026-11-30T10:00:05.000Z' };
    run.tokens = { used: 1200, contextWindow: 200000 };
    const file = runFile(home, 3);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(run));
    const parsed = readRun(home, 3);
    expect(parsed?.runner).toBe('pi');
    expect(parsed?.todoId).toBe(3);
    expect(parsed?.workspace.worktreePath).toBe(worktree);
    expect(parsed?.checklist[0].status).toBe('in_progress');
    expect(parsed?.tokens?.contextWindow).toBe(200000);
  });

  it('round-trips through writeRun and listRuns', () => {
    const run = sampleRun();
    writeRun(home, run);
    const { runs, broken } = listRuns(home);
    expect(broken).toEqual([]);
    expect(runs.map((r) => r.todoId)).toEqual([3]);
  });

  it('reports a broken file instead of hiding it', () => {
    fs.mkdirSync(path.join(home, '.local', 'state', 'intec', 'runs'), { recursive: true });
    fs.writeFileSync(path.join(home, '.local', 'state', 'intec', 'runs', '9.json'), '{"version":1}');
    const { runs, broken } = listRuns(home);
    expect(runs).toEqual([]);
    expect(broken).toHaveLength(1);
    expect(broken[0].error).toMatch(/todoId/);
  });

  it('rejects an unknown phase and a missing version', () => {
    expect(() => parseRun({ version: 1, todoId: 1, phase: 'idle' }, 'x')).toThrow(/unknown/);
    expect(() => parseRun({ todoId: 1, phase: 'working' }, 'x')).toThrow(/version/);
    expect(() => parseRun({ version: 1, todoId: 0, phase: 'working' }, 'x')).toThrow(/todoId/);
  });

  it('keeps the guard report and violations when status merges next tick', () => {
    const run = sampleRun();
    const file = runFile(home, 3);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      ...run,
      report: { status: 'done', summary: 'x', doneMeans: [], reportedAt: '2026-11-30T10:05:00.000Z' },
      violations: [{ at: '2026-11-30T10:04:00.000Z', tool: 'write', path: '/etc/x', reason: 'outside' }],
    }));
    const merged = mergeRun(file, { ...run, phase: 'waiting', report: null });
    expect(merged.report).toMatchObject({ status: 'done' });
    expect(merged.violations).toHaveLength(1);
    expect(merged.startedAt).toBe('2026-11-30T10:00:00.000Z');
  });

  it('flags a working run that went quiet as possibly hung', () => {
    const run = sampleRun();
    run.phase = 'working';
    run.lastActivity = { type: 'tool', label: 'read', at: new Date(Date.now() - (STALE_MINUTES + 1) * 60000).toISOString() };
    expect(isStale(run)).toBe(true);
    run.lastActivity.at = new Date().toISOString();
    expect(isStale(run)).toBe(false);
    run.phase = 'waiting';
    run.lastActivity.at = new Date(Date.now() - 60 * 60000).toISOString();
    expect(isStale(run)).toBe(false);
  });

  it('caps the reminder count so a settle loop cannot repeat forever', () => {
    expect(MAX_REMINDERS).toBe(2);
  });
});

describe('extension helpers', () => {
  it('reads the newest pi-todo checklist off the branch', () => {
    const entries = [
      { customType: 'pi-todo-state', data: { tasks: [{ key: 'a', subject: 'A', status: 'pending' }] } },
      { customType: 'other', data: {} },
      { customType: 'pi-todo-state', data: { tasks: [{ key: 'b', subject: 'B', status: 'completed' }] } },
    ];
    expect(checklistFromEntries(entries)).toEqual([{ key: 'b', subject: 'B', status: 'completed' }]);
    expect(checklistFromEntries([])).toEqual([]);
    expect(checklistFromEntries([{ customType: 'pi-todo-state', data: { tasks: 'nope' } }])).toEqual([]);
  });

  it('flattens assistant text and labels activity', () => {
    expect(assistantText([{ type: 'text', text: 'xin chào' }, { type: 'tool' }])).toBe('xin chào');
    expect(assistantText('plain')).toBe('plain');
    expect(activityLabel('tool', 'read')).toBe('read');
    expect(activityLabel('message', 'a\n\nb')).toBe('a b');
    expect(activityLabel('message', 'x'.repeat(200))).toHaveLength(118);
  });

  it('joins provider and id into the model label pi uses', () => {
    expect(modelLabel({ provider: 'litellm', id: 'm' })).toBe('litellm/m');
    expect(modelLabel({})).toBeNull();
    expect(modelLabel(null)).toBeNull();
  });

  it('honours INTEC_HOME so a test never touches the real state dir', () => {
    expect(stateHome({ INTEC_HOME: '/tmp/x' } as NodeJS.ProcessEnv)).toBe('/tmp/x');
    expect(stateHome({} as NodeJS.ProcessEnv)).toBe(os.homedir());
    expect(THROTTLE_MS).toBeGreaterThan(0);
  });

  it('finds the runs file that owns a cwd', () => {
    const run = blankRun({
      id: 5,
      state: 'running',
      projects: ['fe'],
      agent: 'pi',
      model: null,
      effort: null,
      name: 'job',
      worktreePath: worktree,
      worktrees: [],
      orcaSessionId: null,
    }, null, new Date().toISOString());
    const file = runFile(home, 5);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(run));
    expect(loadRunForCwd(home, worktree)?.run.todoId).toBe(5);
    expect(loadRunForCwd(home, outside)).toBeNull();
  });

  it('patches a runs file without dropping other fields', () => {
    const file = runFile(home, 6);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ todoId: 6, phase: 'working', workspace: { worktreePath: worktree, worktrees: [] } }));
    const patched = patchRun(file, { phase: 'unreported', reportMissing: true });
    expect(patched?.phase).toBe('unreported');
    expect(patched?.workspace?.worktreePath).toBe(worktree);
    expect(patched?.updatedAt).toBeTruthy();
    expect(patchRun(path.join(home, 'missing.json'), { phase: 'done' })).toBeNull();
  });
});