import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SKILL_RPC_ARGS, SKILL_RPC_REQUEST, explicitPiAgentDir, loadSkills, parseGetCommands, readSkillCache, skillsCachePath,
  type SkillCatalogue,
} from '../src/dashboard/skills.js';
import { chooseWorkerSkill, parseSkillSpec } from '../src/todos.js';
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

  it('refreshes a cached list that misses the skill before deciding', () => {
    const asked: boolean[] = [];
    const choice = chooseWorkerSkill({ spec: 'ak-new', source: 'todo' }, '/repo', (_cwd, refresh) => {
      asked.push(refresh);
      return refresh ? catalogue([{ name: 'ak-new' }]) : catalogue([{ name: 'ak-cook' }], { cached: true });
    }, 1);
    expect(asked).toEqual([false, true]);
    expect(choice.spec).toBe('ak-new');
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
