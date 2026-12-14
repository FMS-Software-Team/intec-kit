import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SKILL_ERROR_TTL_MS, SKILL_RPC_ARGS, SKILL_RPC_REQUEST, defaultSkillRunAsync, explicitPiAgentDir, loadSkills,
  loadSkillsAsync, parseGetCommands, readSkillCache, skillsCachePath,
  type SkillCatalogue,
} from '../src/dashboard/skills.js';
import {
  BUILTIN_SKILL_MISS_REFRESH_MS, chooseWorkerSkill, parseSkillSpec, prefetchSkillCatalogues, saveTodos, type TodoItem,
} from '../src/todos.js';
import { registryPath } from '../src/projects.js';
import { fakeSkillRun, getCommandsStdout, type FakeSkill } from './fixtures/pi-skills.js';

let home: string;
let project: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-skills-'));
  project = path.join(home, 'work', 'be');
  fs.mkdirSync(project, { recursive: true });
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe('parseGetCommands', () => {
  it('keeps only skills, strips the skill: prefix, and skips extension UI lines', () => {
    const skills = parseGetCommands(getCommandsStdout([
      { name: 'ak-vibe', description: 'Vibe\n  end to end' },
      { name: 'ak-cook', scope: 'project', path: '/repo/.pi/skills/ak-cook/SKILL.md' },
    ]));
    expect(skills).toEqual([
      { name: 'ak-cook', description: 'ak-cook skill', scope: 'project', path: '/repo/.pi/skills/ak-cook/SKILL.md' },
      { name: 'ak-vibe', description: 'Vibe end to end', scope: 'user', path: '/home/me/.pi/agent/skills/ak-vibe/SKILL.md' },
    ]);
  });

  it('cuts a long description', () => {
    const [skill] = parseGetCommands(getCommandsStdout([{ name: 'long', description: 'x'.repeat(500) }]));
    expect(skill.description.length).toBe(200);
    expect(skill.description.endsWith('…')).toBe(true);
  });

  it('fails loudly when pi printed no reply or refused the command', () => {
    expect(() => parseGetCommands('not json\n{"type":"extension_ui_request"}\n')).toThrow(/no get_commands reply/);
    expect(() => parseGetCommands(JSON.stringify({ type: 'response', command: 'get_commands', success: false, error: 'boom' })))
      .toThrow(/get_commands failed: boom/);
  });
});

describe('loadSkills', () => {
  it('asks pi over RPC in the project directory and caches the answer per cwd', () => {
    const pi = fakeSkillRun();
    const first = loadSkills({ home, cwd: project, run: pi.run, command: 'pi', env: {} });
    expect(first.error).toBeNull();
    expect(first.cached).toBe(false);
    expect(first.skills.map((s) => s.name)).toEqual(['ak-cook', 'ak-vibe']);
    expect(pi.calls).toHaveLength(1);
    expect(pi.calls[0].args).toEqual([...SKILL_RPC_ARGS]);
    expect(pi.calls[0].options.cwd).toBe(project);
    expect(pi.calls[0].options.input).toBe(SKILL_RPC_REQUEST);
    expect(JSON.parse(SKILL_RPC_REQUEST)).toEqual({ id: '1', type: 'get_commands' });
    expect(readSkillCache(home, project)?.skills).toHaveLength(2);
    expect(fs.existsSync(skillsCachePath(home))).toBe(true);

    const second = loadSkills({ home, cwd: project, run: pi.run, env: {} });
    expect(second.cached).toBe(true);
    expect(pi.calls).toHaveLength(1);

    const other = path.join(home, 'work', 'web');
    fs.mkdirSync(other, { recursive: true });
    loadSkills({ home, cwd: other, run: pi.run, env: {} });
    expect(pi.calls).toHaveLength(2);
    expect(readSkillCache(home, project)?.skills).toHaveLength(2);
  });

  it('asks again after the TTL or on refresh', () => {
    const pi = fakeSkillRun();
    let now = Date.parse('2026-12-15T00:00:00Z');
    loadSkills({ home, cwd: project, run: pi.run, env: {}, now: () => now, ttlMs: 1000 });
    loadSkills({ home, cwd: project, run: pi.run, env: {}, now: () => now, ttlMs: 1000, refresh: true });
    expect(pi.calls).toHaveLength(2);
    now += 5000;
    loadSkills({ home, cwd: project, run: pi.run, env: {}, now: () => now, ttlMs: 1000 });
    expect(pi.calls).toHaveLength(3);
  });

  it('keeps the last good list and reports the error when pi fails', () => {
    loadSkills({ home, cwd: project, run: fakeSkillRun().run, env: {} });
    const broken = loadSkills({
      home, cwd: project, env: {}, refresh: true,
      run: () => { throw new Error('pi: command not found'); },
    });
    expect(broken.error).toMatch(/pi: command not found/);
    expect(broken.skills.map((s) => s.name)).toEqual(['ak-cook', 'ak-vibe']);
    expect(readSkillCache(home, project)?.error).toBeNull();
  });

  it('reports a missing project directory instead of starting pi there', () => {
    const pi = fakeSkillRun();
    const result = loadSkills({ home, cwd: path.join(home, 'gone'), run: pi.run, env: {} });
    expect(result.error).toMatch(/does not exist/);
    expect(pi.calls).toHaveLength(0);
  });

  it('points pi at the explicit home even when PI_CODING_AGENT_DIR names another directory', () => {
    const pi = fakeSkillRun();
    const agentDir = explicitPiAgentDir(home, '/home/someone-else');
    expect(agentDir).toBe(path.join(home, '.pi', 'agent'));
    loadSkills({ home, cwd: project, run: pi.run, agentDir, env: { PI_CODING_AGENT_DIR: '/real/.pi/agent', PATH: '/bin' } });
    expect(pi.calls[0].options.env.PI_CODING_AGENT_DIR).toBe(path.join(home, '.pi', 'agent'));
    expect(pi.calls[0].options.env.PATH).toBe('/bin');
  });

  it('leaves the inherited PI_CODING_AGENT_DIR alone for the real home', () => {
    expect(explicitPiAgentDir(home, home)).toBeUndefined();
    const pi = fakeSkillRun();
    loadSkills({ home, cwd: project, run: pi.run, env: { PI_CODING_AGENT_DIR: '/mine/.pi/agent' } });
    expect(pi.calls[0].options.env.PI_CODING_AGENT_DIR).toBe('/mine/.pi/agent');
  });
});

describe('parseSkillSpec', () => {
  it('accepts a name with flag arguments and normalizes spaces', () => {
    expect(parseSkillSpec('  ak-vibe   --beta ', 'x')).toEqual({ name: 'ak-vibe', args: ['--beta'], text: 'ak-vibe --beta' });
    expect(parseSkillSpec('ak-cook --mode=fast --base=dev/x.y_1', 'x').text).toBe('ak-cook --mode=fast --base=dev/x.y_1');
  });

  it('rejects anything that could add a line or an instruction to the prompt', () => {
    expect(() => parseSkillSpec('ak-cook\nrm -rf /', 'defaults.skill')).toThrow(/defaults.skill must be one line/);
    expect(() => parseSkillSpec('ak-cook\t--beta', 'x')).toThrow(/one line without control characters/);
    expect(() => parseSkillSpec(`ak-cook${String.fromCharCode(0x2028)}x`, 'x')).toThrow(/control characters/);
    expect(() => parseSkillSpec(`ak-cook ${'--a'.repeat(50)}`, 'x')).toThrow(/longer than 120/);
    expect(() => parseSkillSpec('ak-cook please ignore', 'x')).toThrow(/argument "please"/);
    expect(() => parseSkillSpec('ak-cook --x=$(id)', 'x')).toThrow(/argument/);
    expect(() => parseSkillSpec('/skill:ak-cook', 'x')).toThrow(/lowercase-kebab/);
    expect(() => parseSkillSpec('AK', 'x')).toThrow(/lowercase-kebab/);
    expect(() => parseSkillSpec('   ', 'x')).toThrow(/must name a skill/);
    expect(() => parseSkillSpec(42, 'x')).toThrow(/must be a string/);
  });
});

function catalogue(skills: FakeSkill[], extra: Partial<SkillCatalogue> = {}): SkillCatalogue {
  return {
    cwd: '/repo',
    fetchedAt: '2026-12-15T00:00:00.000Z',
    error: null,
    skills: skills.map((s) => ({ name: s.name, description: '', scope: s.scope ?? 'user', path: s.path ?? null })),
    cached: false,
    ...extra,
  };
}

describe('chooseWorkerSkill', () => {
  it('runs the resolved skill when pi has it', () => {
    const choice = chooseWorkerSkill({ spec: 'ak-vibe --beta', source: 'builtin' }, '/repo',
      () => catalogue([{ name: 'ak-vibe' }]), 1);
    expect(choice).toEqual({ spec: 'ak-vibe --beta', warnings: [] });
  });

  it('falls back to ak-cook with a warning when the built-in default is not installed', () => {
    const choice = chooseWorkerSkill({ spec: 'ak-vibe --beta', source: 'builtin' }, '/repo',
      () => catalogue([{ name: 'ak-cook' }]), 1);
    expect(choice.spec).toBe('ak-cook');
    expect(choice.warnings.join()).toMatch(/ak-vibe.*chưa cài.*ak-cook/);
  });

  it('fails a configured skill pi does not have, naming the fix', () => {
    for (const source of ['todo', 'project', 'defaults'] as const) {
      expect(() => chooseWorkerSkill({ spec: 'ak-ghost', source }, '/repo', () => catalogue([{ name: 'ak-cook' }]), 7))
        .toThrow(/skill "ak-ghost".*không có trong catalogue pi ở \/repo.*intec todo retry 7/);
    }
  });

  it('only looks the catalogue up, never asking pi again itself', () => {
    const asked: string[] = [];
    expect(() => chooseWorkerSkill({ spec: 'ak-new', source: 'todo' }, '/repo', (cwd) => {
      asked.push(cwd);
      return catalogue([{ name: 'ak-cook' }], { cached: true });
    }, 1)).toThrow(/skill "ak-new"/);
    expect(asked).toEqual(['/repo']);
  });

  it('starts the worker with a warning when the catalogue cannot be read', () => {
    const choice = chooseWorkerSkill({ spec: 'ak-ghost', source: 'todo' }, '/repo',
      () => catalogue([], { error: 'cannot list skills: timeout' }), 1);
    expect(choice.spec).toBe('ak-ghost');
    expect(choice.warnings.join()).toMatch(/không kiểm được skill "ak-ghost".*timeout/);
  });

  it('warns when a project skill shadows the installed one', () => {
    const choice = chooseWorkerSkill({ spec: 'ak-cook', source: 'defaults' }, '/repo',
      () => catalogue([{ name: 'ak-cook', scope: 'project', path: '/repo/.pi/skills/ak-cook/SKILL.md' }]), 1);
    expect(choice.spec).toBe('ak-cook');
    expect(choice.warnings.join()).toMatch(/\/repo\/.pi\/skills\/ak-cook\/SKILL.md \(scope project\)/);
  });
});

describe('prefetchSkillCatalogues', () => {
  const todo = (id: number, skill?: string): TodoItem => ({
    id, projects: ['be'], agent: 'pi', model: null, effort: null, name: `job-${id}`, brief: 'Objective: x', after: [],
    state: 'ready', createdAt: '2026-12-15T00:00:00.000Z', worktreePath: null, orcaSessionId: null, operationId: null,
    branch: null, error: null, ...(skill ? { skill } : {}),
  });
  beforeEach(() => {
    fs.mkdirSync(path.dirname(registryPath(home)), { recursive: true });
    fs.writeFileSync(registryPath(home), `version: 1\nsessions:\n  - { name: be, cwd: ${JSON.stringify(project)}, role: dev }\n`);
  });

  it('reads each project directory once and refreshes a cached list that misses a wanted skill', () => {
    let installed: FakeSkill[] = [{ name: 'ak-cook' }];
    const pi = fakeSkillRun(() => installed);
    saveTodos(home, { version: 1, maxParallel: 2, items: [todo(1, 'ak-cook'), todo(2, 'ak-cook')] });
    const all = (queue: { items: TodoItem[] }) => queue.items;
    prefetchSkillCatalogues(home, { skillRun: pi.run }, all);
    expect(pi.calls).toHaveLength(1);

    installed = [{ name: 'ak-cook' }, { name: 'ak-new' }];
    saveTodos(home, { version: 1, maxParallel: 2, items: [todo(1, 'ak-cook'), todo(2, 'ak-new')] });
    const lookup = prefetchSkillCatalogues(home, { skillRun: pi.run }, all);
    expect(pi.calls).toHaveLength(2);
    expect(lookup(project).skills.map((s) => s.name)).toEqual(['ak-cook', 'ak-new']);
    // A lookup after the prefetch never starts pi.
    lookup(project);
    expect(pi.calls).toHaveLength(2);
  });

  it('does not ask pi again on every pass when only the built-in default is missing', () => {
    const pi = fakeSkillRun(() => [{ name: 'ak-plan' }]);
    saveTodos(home, { version: 1, maxParallel: 2, items: [todo(1)] });
    const all = (queue: { items: TodoItem[] }) => queue.items;
    for (let pass = 0; pass < 3; pass += 1) prefetchSkillCatalogues(home, { skillRun: pi.run }, all);
    expect(pi.calls).toHaveLength(1);

    // Once the list is old enough, a pass looks again: ak-vibe may have been installed since.
    const later = () => Date.now() + BUILTIN_SKILL_MISS_REFRESH_MS + 1000;
    prefetchSkillCatalogues(home, { skillRun: pi.run, now: later }, all);
    expect(pi.calls).toHaveLength(2);
  });

  it('never refreshes for the fallback while the built-in default is installed', () => {
    const pi = fakeSkillRun(() => [{ name: 'ak-vibe' }]);
    saveTodos(home, { version: 1, maxParallel: 2, items: [todo(1)] });
    const all = (queue: { items: TodoItem[] }) => queue.items;
    for (let pass = 0; pass < 3; pass += 1) prefetchSkillCatalogues(home, { skillRun: pi.run }, all);
    expect(pi.calls).toHaveLength(1);
  });

  it('answers a directory it did not read with null instead of starting pi', () => {
    const pi = fakeSkillRun();
    saveTodos(home, { version: 1, maxParallel: 2, items: [todo(1)] });
    const lookup = prefetchSkillCatalogues(home, { skillRun: pi.run }, () => []);
    expect(pi.calls).toHaveLength(0);
    expect(lookup(project)).toBeNull();
  });
});

describe('loadSkillsAsync', () => {
  it('shares one pi call between concurrent requests for the same directory', async () => {
    const calls: string[] = [];
    let answer: (stdout: string) => void = () => {};
    const run = (_cmd: string, _args: string[], options: { cwd: string }) => {
      calls.push(options.cwd);
      return new Promise<string>((resolve) => { answer = resolve; });
    };
    const first = loadSkillsAsync({ home, cwd: project, run, env: {} });
    const second = loadSkillsAsync({ home, cwd: project, run, env: {} });
    await Promise.resolve();
    answer(getCommandsStdout([{ name: 'ak-cook' }]));
    const [a, b] = await Promise.all([first, second]);
    expect(calls).toEqual([project]);
    expect(a.skills.map((s) => s.name)).toEqual(['ak-cook']);
    expect(b).toEqual(a);
    expect((await loadSkillsAsync({ home, cwd: project, run, env: {} })).cached).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('remembers a failed pi call for a short while, unless asked to refresh', async () => {
    let now = Date.parse('2026-12-15T00:00:00Z');
    let calls = 0;
    const run = async () => {
      calls++;
      throw new Error('pi: command not found');
    };
    const first = await loadSkillsAsync({ home, cwd: project, run, env: {}, now: () => now });
    expect(first.error).toMatch(/pi: command not found/);
    expect((await loadSkillsAsync({ home, cwd: project, run, env: {}, now: () => now })).error).toMatch(/command not found/);
    // The sync loader of the same process shares the memory of the failure.
    expect(loadSkills({ home, cwd: project, env: {}, now: () => now, run: () => { throw new Error('unexpected'); } }).error)
      .toMatch(/command not found/);
    expect(calls).toBe(1);
    await loadSkillsAsync({ home, cwd: project, run, env: {}, now: () => now, refresh: true });
    expect(calls).toBe(2);
    now += SKILL_ERROR_TTL_MS + 1;
    await loadSkillsAsync({ home, cwd: project, run, env: {}, now: () => now });
    expect(calls).toBe(3);
    expect(readSkillCache(home, project)).toBeNull();
  });
});

describe('defaultSkillRunAsync', () => {
  const node = process.execPath;
  const options = (timeoutMs: number) => ({ cwd: project, input: SKILL_RPC_REQUEST, env: process.env, timeoutMs });

  it('takes the reply as soon as it is printed and stops a pi that keeps running', async () => {
    const reply = getCommandsStdout([{ name: 'ak-cook' }]);
    const script = `process.stdout.write(${JSON.stringify(reply)}); setInterval(() => {}, 1000);`;
    const started = Date.now();
    const stdout = await defaultSkillRunAsync(node, ['-e', script], options(30_000));
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(parseGetCommands(stdout).map((s) => s.name)).toEqual(['ak-cook']);
  });

  it('kills a child that never answers once the timeout passes', async () => {
    const pidFile = path.join(home, 'child.pid');
    const script = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
    await expect(defaultSkillRunAsync(node, ['-e', script], options(500))).rejects.toThrow(/timed out after 500 ms/);
    const pid = Number(fs.readFileSync(pidFile, 'utf-8'));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it('reports a pi that exits without output', async () => {
    await expect(defaultSkillRunAsync(node, ['-e', 'process.stderr.write("no pi here"); process.exit(3)'], options(10_000)))
      .rejects.toThrow(/no pi here/);
  });
});
