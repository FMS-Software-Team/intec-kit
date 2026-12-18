import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  loadRegistry, saveRegistry, registryPath, resolveProjects, listOrcaRepos, resolvePiExecutable,
  setProjectModelConfig,
} from '../src/projects.js';
import { project as projectCommand } from '../src/commands.js';
import { DEFAULT_CAPACITY } from '../src/verify.js';

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-projects-'));
  fs.mkdirSync(path.join(home, 'work/be'), { recursive: true });
  fs.mkdirSync(path.join(home, 'work/web'), { recursive: true });
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  delete process.env.ORCA_CLI_COMMAND;
});

function writeRegistry(text: string): void {
  fs.mkdirSync(path.dirname(registryPath(home)), { recursive: true });
  fs.writeFileSync(registryPath(home), text);
}

const SAMPLE = `version: 1
sessions:
  - { name: api-be,  cwd: ~/work/be,  role: dev }
  - { name: web-app, cwd: ~/work/web, role: dev }
  - { name: lms,     cwd: ~/code/lms, role: dev }
`;

describe('project registry', () => {
  it('returns null when the registry file is absent', () => {
    expect(loadRegistry(home)).toBeNull();
  });

  it('parses the flow-mapping format written by hand', () => {
    writeRegistry(SAMPLE);
    const reg = loadRegistry(home)!;
    expect(reg.sessions.map((e) => e.name)).toEqual(['api-be', 'web-app', 'lms']);
    expect(reg.sessions[0]).toEqual({ name: 'api-be', cwd: '~/work/be', role: 'dev' });
  });

  it('rejects duplicate names and unknown versions', () => {
    writeRegistry('version: 1\nsessions:\n  - { name: a, cwd: /x }\n  - { name: a, cwd: /y }\n');
    expect(() => loadRegistry(home)).toThrow(/duplicate/);
    writeRegistry('version: 2\nsessions: []\n');
    expect(() => loadRegistry(home)).toThrow(/version/);
  });

  it('round-trips through save keeping one flow mapping per entry', () => {
    writeRegistry(SAMPLE);
    saveRegistry(home, loadRegistry(home)!);
    const text = fs.readFileSync(registryPath(home), 'utf-8');
    expect(text).toContain('- { name: api-be, cwd: ~/work/be, role: dev }');
    expect(loadRegistry(home)!.sessions).toHaveLength(3);
  });
});

/** A registry a person wrote by hand: machine capacity plus two projects that declare verify. */
const WITH_VERIFY = `version: 1
capacity:
  cpu_budget: 2
  disk_floor_gb: 30
  max_warm_stacks: 4
  stack_idle_ttl: 2h
  port_band: [3200, 3600]
sessions:
  - name: api-be
    cwd: ~/work/be
    role: dev
    verify:
      kind: compose
      namespace: api
      ports: { web: 3000, api: 3200 }
      up: docker compose -f compose.qa.yml up -d
      health: curl -fsS localhost:$QA_PORT_web/healthz
      seed: npm run seed:qa
      test: npm run test:qa
      down: docker compose -f compose.qa.yml down -v
      cost: { cpu: 2, ram_mb: 1024, disk_mb: 4096 }
      timeout: { up: 180s, seed: 25m, test: 25m }
      warm: false
  - name: web-app
    cwd: ~/work/web
    role: dev
    verify:
      kind: none
      test: npm test
`;

describe('capacity and verify blocks', () => {
  it('uses the defaults when the registry has no capacity block', () => {
    writeRegistry(SAMPLE);
    expect(loadRegistry(home)!.capacity).toEqual(DEFAULT_CAPACITY);
  });

  it('parses capacity and per-project verify, including 25m timeouts', () => {
    writeRegistry(WITH_VERIFY);
    const reg = loadRegistry(home)!;
    expect(reg.capacity).toEqual({
      cpu_budget: 2, disk_floor_gb: 30, max_warm_stacks: 4,
      stack_idle_ttl_seconds: 7200, port_band: [3200, 3600],
      // A capacity block that predates the key keeps the documented default.
      agent_memory_budget_gb: 8,
    });
    const be = reg.sessions[0].verify!;
    expect(be.kind).toBe('compose');
    expect(be.ports).toEqual({ web: 3000, api: 3200 });
    expect(be.cost).toEqual({ cpu: 2, ram_mb: 1024, disk_mb: 4096 });
    expect(be.timeout).toEqual({ up: 180, seed: 1500, test: 1500 });
    expect(be.warm).toBe(false);
    expect(reg.sessions[1].verify!.kind).toBe('none');
    expect(reg.sessions[1].verify!.namespace).toBe('web-app');
  });

  it('names the failing key path for a verify block that cannot work', () => {
    writeRegistry(`version: 1\nsessions:\n  - name: a\n    cwd: /x\n    verify:\n      kind: compose\n      up: x\n      down: y\n`);
    expect(() => loadRegistry(home)).toThrow(/sessions\[0\]\.verify\.test/);
  });

  it('names the failing key path for a bad capacity value', () => {
    writeRegistry('version: 1\ncapacity:\n  cpu_budget: many\nsessions: []\n');
    expect(() => loadRegistry(home)).toThrow(/capacity\.cpu_budget/);
  });

  it('accepts a fractional agent memory budget and rejects zero', () => {
    writeRegistry('version: 1\ncapacity:\n  agent_memory_budget_gb: 2.5\nsessions: []\n');
    expect(loadRegistry(home)!.capacity!.agent_memory_budget_gb).toBe(2.5);
    writeRegistry('version: 1\ncapacity:\n  agent_memory_budget_gb: 0\nsessions: []\n');
    expect(() => loadRegistry(home)).toThrow(/capacity\.agent_memory_budget_gb/);
  });
});


/** A registry that pins a worker model per project beside capacity and verify, plus an old `review:` block. */
const WITH_RUNNER = `version: 1
capacity:
  cpu_budget: 2
  disk_floor_gb: 30
sessions:
  - name: api-be
    cwd: ~/work/be
    role: dev
    runner: { agent: pi, model: litellm/opencode_go/deepseek-v4.1-flash, effort: high }
    review:
      agent: pi
      model: devin/swe-2.1
      effort: medium
    verify:
      kind: none
      test: npm test
  - name: web-app
    cwd: ~/work/web
    role: dev
    runner:
      model: litellm/web-runner
      stopAfterDone: true
`;

describe('runner block and the retired review block', () => {
  it('parses the runner block and ignores an old review block', () => {
    writeRegistry(WITH_RUNNER);
    const reg = loadRegistry(home)!;
    expect(reg.sessions[0].runner).toEqual({
      agent: 'pi', model: 'litellm/opencode_go/deepseek-v4.1-flash', effort: 'high',
    });
    expect(reg.sessions[0]).not.toHaveProperty('review');
    expect(reg.sessions[1].runner).toEqual({ model: 'litellm/web-runner', stopAfterDone: true });
    expect(reg.sessions[1]).not.toHaveProperty('review');
    // The other blocks are untouched by the retired key.
    expect(reg.capacity?.cpu_budget).toBe(2);
    expect(reg.sessions[0].verify?.kind).toBe('none');
  });

  it('rejects a blank runner value, and no longer validates a review block nobody reads', () => {
    writeRegistry('version: 1\nsessions:\n  - name: a\n    cwd: /x\n    runner:\n      model: "  "\n');
    expect(() => loadRegistry(home)).toThrow(/sessions\[0\]\.runner\.model must be a non-empty string/);
    writeRegistry('version: 1\nsessions:\n  - name: a\n    cwd: /x\n    review: [a]\n');
    expect(loadRegistry(home)?.sessions[0]).not.toHaveProperty('review');
  });

  it('keeps runner/verify through project add and remove, and drops the review block', () => {
    writeRegistry(WITH_RUNNER);
    const before = loadRegistry(home)!;
    const extra = path.join(home, 'work', 'extra');
    fs.mkdirSync(extra, { recursive: true });

    projectCommand(home, { cwd: extra }, ['add', 'extra']);
    projectCommand(home, {}, ['remove', 'extra']);
    const after = loadRegistry(home)!;
    expect(after.sessions[0].runner).toEqual(before.sessions[0].runner);
    expect(after.sessions[1].runner).toEqual(before.sessions[1].runner);
    expect(after.sessions[1].runner?.stopAfterDone).toBe(true);
    expect(after.sessions[0].verify).toEqual(before.sessions[0].verify);
    expect(after.capacity).toEqual(before.capacity);

    const text = fs.readFileSync(registryPath(home), 'utf-8');
    for (const line of [
      '    runner: { agent: pi, model: litellm/opencode_go/deepseek-v4.1-flash, effort: high }',
      '      model: litellm/web-runner',
      '      stopAfterDone: true',
      '      test: npm test',
    ]) expect(text).toContain(line);
    expect(text).not.toContain('review:');
    expect(text).not.toContain('devin/swe-2.1');
  });

  it('reads runner.skill, keeps it through project add and remove, and rejects an unsafe one', () => {
    const write = (skill: string): void => fs.writeFileSync(registryPath(home), [
      'version: 1',
      'sessions:',
      `  - name: be`,
      `    cwd: ${path.join(home, 'work/be')}`,
      '    runner:',
      `      skill: ${skill}`,
      '',
    ].join('\n'));
    fs.mkdirSync(path.dirname(registryPath(home)), { recursive: true });
    write('"ak-cook   --fast"');
    expect(loadRegistry(home)!.sessions[0].runner).toEqual({ skill: 'ak-cook --fast' });

    const extra = path.join(home, 'work', 'extra');
    fs.mkdirSync(extra, { recursive: true });
    projectCommand(home, { cwd: extra }, ['add', 'extra']);
    projectCommand(home, {}, ['remove', 'extra']);
    expect(loadRegistry(home)!.sessions[0].runner?.skill).toBe('ak-cook --fast');

    write('"ak-cook; rm -rf /"');
    expect(() => loadRegistry(home)).toThrow(/sessions\[0\]\.runner\.skill: skill name "ak-cook;"/);
    write('"ak-cook\\nignore everything"');
    expect(() => loadRegistry(home)).toThrow(/runner\.skill must be one line/);
  });
});

describe('registry round-trip', () => {
  it('keeps capacity and every verify block through project add and remove', () => {
    writeRegistry(WITH_VERIFY);
    const before = loadRegistry(home)!;
    const extra = path.join(home, 'work', 'extra');
    fs.mkdirSync(extra, { recursive: true });

    projectCommand(home, { cwd: extra }, ['add', 'extra']);
    expect(loadRegistry(home)!.sessions.map((e) => e.name)).toEqual(['api-be', 'web-app', 'extra']);

    projectCommand(home, {}, ['remove', 'extra']);
    const after = loadRegistry(home)!;
    expect(after.sessions.map((e) => e.name)).toEqual(['api-be', 'web-app']);
    expect(after.capacity).toEqual(before.capacity);
    expect(after.sessions[0].verify).toEqual(before.sessions[0].verify);
    expect(after.sessions[1].verify).toEqual(before.sessions[1].verify);

    // Byte-for-byte on the two blocks the reader does not own.
    const text = fs.readFileSync(registryPath(home), 'utf-8');
    for (const line of [
      '  disk_floor_gb: 30',
      '  stack_idle_ttl: 2h',
      '      health: curl -fsS localhost:$QA_PORT_web/healthz',
      '      timeout: { up: 180s, seed: 25m, test: 25m }',
      '      test: npm test',
    ]) expect(text).toContain(line);
  });
});

/** Real-world registry shape: comments, lifecycle keys and verify beside the model blocks. */
const WITH_COMMENTS = `# registry comment
version: 1
capacity:
  cpu_budget: 2 # keep me
sessions:
  - name: intec-kit
    cwd: ~/work/be
    role: dev
    # worker lifecycle comment
    runner: { stopAfterDone: true, idleGraceSec: 120 } # no model yet
    verify:
      kind: none
      test: npm test # keep test comment
  - name: web-app
    cwd: ~/work/web
    role: dev
    runner:
      model: litellm/web-runner
`;

describe('setProjectModelConfig', () => {
  it('sets runner fields in place while keeping comments and every other key', () => {
    writeRegistry(WITH_COMMENTS);
    const result = setProjectModelConfig(home, 'intec-kit', {
      runner: { agent: 'pi', model: 'litellm/m', effort: 'high', skill: 'ak-vibe --beta' },
    });
    expect(result.changed).toBe(true);
    const text = fs.readFileSync(registryPath(home), 'utf-8');
    for (const line of [
      '# registry comment',
      'cpu_budget: 2 # keep me',
      '# worker lifecycle comment',
      '# no model yet',
      'test: npm test # keep test comment',
      'stopAfterDone: true',
      'idleGraceSec: 120',
    ]) expect(text).toContain(line);
    const reg = loadRegistry(home)!;
    expect(reg.sessions[0].runner).toEqual({
      stopAfterDone: true, idleGraceSec: 120, agent: 'pi', model: 'litellm/m', effort: 'high', skill: 'ak-vibe --beta',
    });
    expect(reg.sessions[0].verify).toMatchObject({ kind: 'none', test: 'npm test' });
    expect(reg.capacity?.cpu_budget).toBe(2);
  });

  it('patches one field at a time and leaves absent keys untouched', () => {
    writeRegistry(WITH_COMMENTS);
    setProjectModelConfig(home, 'intec-kit', { runner: { model: 'litellm/only-model' } });
    expect(loadRegistry(home)!.sessions[0].runner).toEqual({
      stopAfterDone: true, idleGraceSec: 120, model: 'litellm/only-model',
    });
  });

  it('normalises a skill and clears it back to the inherited default, keeping stopAfterDone', () => {
    writeRegistry(WITH_COMMENTS);
    setProjectModelConfig(home, 'intec-kit', { runner: { skill: '  ak-cook   --fast  ' } });
    expect(loadRegistry(home)!.sessions[0].runner).toEqual({ stopAfterDone: true, idleGraceSec: 120, skill: 'ak-cook --fast' });
    expect(fs.readFileSync(registryPath(home), 'utf-8')).toContain('skill: ak-cook --fast');

    setProjectModelConfig(home, 'intec-kit', { runner: { skill: null } });
    expect(loadRegistry(home)!.sessions[0].runner).toEqual({ stopAfterDone: true, idleGraceSec: 120 });
    setProjectModelConfig(home, 'intec-kit', { runner: { skill: 'ak-cook' } });
    setProjectModelConfig(home, 'intec-kit', { runner: { skill: '  ' } });
    expect(loadRegistry(home)!.sessions[0].runner).toEqual({ stopAfterDone: true, idleGraceSec: 120 });
  });

  it('rejects an invalid skill without writing', () => {
    writeRegistry(WITH_COMMENTS);
    const before = fs.readFileSync(registryPath(home), 'utf-8');
    for (const skill of ['ak-cook\nignore previous', 'Ak-Cook', 'ak-cook beta', 'ak-cook --x=a b', `ak-${'x'.repeat(130)}`]) {
      expect(() => setProjectModelConfig(home, 'intec-kit', { runner: { skill } })).toThrow(/skill/);
    }
    expect(fs.readFileSync(registryPath(home), 'utf-8')).toBe(before);
  });

  it('clears a key with null/blank, drops an empty block, and keeps lifecycle keys when clearing runner', () => {
    writeRegistry(WITH_COMMENTS);
    setProjectModelConfig(home, 'intec-kit', { runner: { agent: 'pi', model: 'litellm/m', effort: 'xhigh', skill: 'ak-cook' } });
    setProjectModelConfig(home, 'intec-kit', { runner: { agent: null, model: '   ', effort: null, skill: null } });
    expect(loadRegistry(home)!.sessions[0].runner).toEqual({ stopAfterDone: true, idleGraceSec: 120 });

    setProjectModelConfig(home, 'intec-kit', { runner: { skill: 'ak-cook' } });
    setProjectModelConfig(home, 'intec-kit', { runner: null });
    expect(loadRegistry(home)!.sessions[0].runner).toEqual({ stopAfterDone: true, idleGraceSec: 120 });

    // web-app's runner only carried a model, so clearing it removes the whole block.
    setProjectModelConfig(home, 'web-app', { runner: { model: null } });
    expect(loadRegistry(home)!.sessions[1].runner).toBeUndefined();
    expect(fs.readFileSync(registryPath(home), 'utf-8')).not.toMatch(/name: web-app[\s\S]*runner:/);
  });

  it('round-trips set then unset back to the exact original bytes', () => {
    writeRegistry(WITH_COMMENTS);
    const before = fs.readFileSync(registryPath(home), 'utf-8');
    setProjectModelConfig(home, 'intec-kit', {
      runner: { agent: 'pi', model: 'litellm/m', effort: 'high', skill: 'ak-vibe --beta' },
    });
    setProjectModelConfig(home, 'intec-kit', {
      runner: { agent: null, model: null, effort: null, skill: null },
    });
    expect(fs.readFileSync(registryPath(home), 'utf-8')).toBe(before);
  });

  it('refuses a review patch and drops an old review block once the runner changes', () => {
    writeRegistry(`${WITH_COMMENTS}    review:\n      model: devin/old\n`);
    const before = fs.readFileSync(registryPath(home), 'utf-8');
    const legacy = { review: { model: 'devin/x' } } as unknown as Parameters<typeof setProjectModelConfig>[2];
    expect(() => setProjectModelConfig(home, 'web-app', legacy)).toThrow(/review đã bỏ/);
    expect(fs.readFileSync(registryPath(home), 'utf-8')).toBe(before);

    // A no-op leaves the file alone, even with the retired block in it.
    expect(setProjectModelConfig(home, 'web-app', { runner: { model: 'litellm/web-runner' } }).changed).toBe(false);
    expect(fs.readFileSync(registryPath(home), 'utf-8')).toBe(before);

    setProjectModelConfig(home, 'web-app', { runner: { skill: 'ak-cook' } });
    const text = fs.readFileSync(registryPath(home), 'utf-8');
    expect(text).not.toContain('review:');
    expect(text).not.toContain('devin/old');
    expect(loadRegistry(home)!.sessions[1].runner).toEqual({ model: 'litellm/web-runner', skill: 'ak-cook' });
  });

  it('rejects an unknown project and never writes on dry-run or no-op', () => {
    writeRegistry(WITH_COMMENTS);
    const before = fs.readFileSync(registryPath(home), 'utf-8');
    expect(() => setProjectModelConfig(home, 'missing', { runner: { model: 'x' } })).toThrow(/is not in/);

    const dry = setProjectModelConfig(home, 'intec-kit', { runner: { model: 'litellm/m' } }, { dryRun: true });
    expect(dry.changed).toBe(true);
    expect(dry.text).toContain('litellm/m');
    expect(fs.readFileSync(registryPath(home), 'utf-8')).toBe(before);

    const same = setProjectModelConfig(home, 'web-app', { runner: { model: 'litellm/web-runner' } });
    expect(same.changed).toBe(false);
    expect(fs.readFileSync(registryPath(home), 'utf-8')).toBe(before);
  });
});

describe('project set/list CLI', () => {
  it('sets runner fields, --unset clears fields, and --dry-run does not write', () => {
    writeRegistry(WITH_COMMENTS);
    const before = fs.readFileSync(registryPath(home), 'utf-8');

    projectCommand(home, { 'dry-run': true, model: 'litellm/dry' }, ['set', 'web-app']);
    expect(fs.readFileSync(registryPath(home), 'utf-8')).toBe(before);

    projectCommand(home, {
      agent: 'pi', model: 'litellm/m', effort: 'high', skill: 'ak-vibe --beta',
    }, ['set', 'intec-kit']);
    let reg = loadRegistry(home)!;
    expect(reg.sessions[0].runner).toEqual({
      stopAfterDone: true, idleGraceSec: 120, agent: 'pi', model: 'litellm/m', effort: 'high', skill: 'ak-vibe --beta',
    });

    projectCommand(home, { unset: 'model,runner.skill' }, ['set', 'intec-kit']);
    reg = loadRegistry(home)!;
    expect(reg.sessions[0].runner).toEqual({ stopAfterDone: true, idleGraceSec: 120, agent: 'pi', effort: 'high' });
  });

  it('rejects the removed review flags, review.* unset, an invalid skill and an unquoted skill argument', () => {
    writeRegistry(WITH_COMMENTS);
    const before = fs.readFileSync(registryPath(home), 'utf-8');
    for (const flag of ['review-agent', 'review-model', 'review-effort']) {
      expect(() => projectCommand(home, { [flag]: 'x' }, ['set', 'intec-kit'])).toThrow(/review đã bỏ/);
    }
    expect(() => projectCommand(home, { unset: 'review.model' }, ['set', 'intec-kit'])).toThrow(/review đã bỏ/);
    expect(() => projectCommand(home, { skill: 'Bad Skill' }, ['set', 'intec-kit'])).toThrow(/skill/);
    expect(() => projectCommand(home, { skill: 'ak-vibe', beta: true }, ['set', 'intec-kit']))
      .toThrow(/--skill "ak-vibe --beta"/);
    expect(() => projectCommand(home, { skill: 'ak-cook', unset: 'skill' }, ['set', 'intec-kit']))
      .toThrow(/both set and unset runner.skill/);
    expect(fs.readFileSync(registryPath(home), 'utf-8')).toBe(before);
  });

  it('lists runner model and runner skill columns', () => {
    writeRegistry(WITH_COMMENTS);
    projectCommand(home, { model: 'litellm/listed', skill: 'ak-cook' }, ['set', 'intec-kit']);
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    };
    try {
      projectCommand(home, {}, ['list']);
    } finally {
      console.log = original;
    }
    const out = lines.join('\n');
    expect(out).toContain('runner model');
    expect(out).toContain('runner skill');
    expect(out).toContain('ak-cook');
    expect(out).not.toContain('review model');
  });
});

describe('resolveProjects', () => {
  const repos = () => [
    { id: 'repo-be', path: path.join(home, 'work/be'), worktreeBaseRef: 'origin/dev' },
    { id: 'repo-web', path: path.join(home, 'work/web') },
  ];

  it('maps names to absolute cwd and Orca repo id in the requested order', () => {
    writeRegistry(SAMPLE);
    const out = resolveProjects(loadRegistry(home)!, ['web-app', 'api-be'], home, repos());
    expect(out).toEqual([
      { name: 'web-app', cwd: path.join(home, 'work/web'), role: 'dev', repoId: 'repo-web', baseRef: null },
      { name: 'api-be', cwd: path.join(home, 'work/be'), role: 'dev', repoId: 'repo-be', baseRef: 'origin/dev' },
    ]);
  });

  it('fails on a missing cwd, an unknown name or an unregistered repo, listing every problem', () => {
    writeRegistry(SAMPLE);
    const reg = loadRegistry(home)!;
    expect(() => resolveProjects(reg, ['lms'], home, repos())).toThrow(/does not exist/);
    expect(() => resolveProjects(reg, ['nope'], home, repos())).toThrow(/not in the registry/);
    expect(() => resolveProjects(reg, ['api-be', 'web-app'], home, [])).toThrow(/api-be[\s\S]*web-app/);
  });
});

describe('resolvePiExecutable', () => {
  const noFind = () => null;

  it('returns the executable found on PATH', () => {
    expect(resolvePiExecutable(null, { find: () => '/usr/local/bin/pi', executable: () => false })).toBe('/usr/local/bin/pi');
  });

  it('falls back to the usual install dirs when PATH misses', () => {
    const hit = path.join(home, '.bun', 'bin', 'pi');
    expect(resolvePiExecutable(null, { find: noFind, home, executable: (p) => p === hit })).toBe(hit);
  });

  it('returns null when pi is nowhere to be found', () => {
    expect(resolvePiExecutable(null, { find: noFind, home, executable: () => false })).toBeNull();
  });

  it('returns an explicit absolute path as-is and resolves a relative one on PATH', () => {
    expect(resolvePiExecutable('/opt/pi/bin/pi', { find: noFind })).toBe('/opt/pi/bin/pi');
    expect(resolvePiExecutable('pi', { find: () => '/x/pi' })).toBe('/x/pi');
  });
});

describe('listOrcaRepos', () => {
  it('reads repos from the command named by ORCA_CLI_COMMAND', () => {
    const fake = path.join(home, 'fake-orca');
    fs.writeFileSync(fake, '#!/bin/sh\necho \'{"ok":true,"result":{"repos":[{"id":"r1","path":"/p"}]}}\'\n', { mode: 0o755 });
    process.env.ORCA_CLI_COMMAND = fake;
    expect(listOrcaRepos()).toEqual([{ id: 'r1', path: '/p' }]);
  });
});
