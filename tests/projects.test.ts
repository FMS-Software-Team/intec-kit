import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadRegistry, saveRegistry, registryPath, resolveProjects, listOrcaRepos, resolvePiExecutable } from '../src/projects.js';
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
  - { name: fms-be,  cwd: ~/work/be,  role: dev }
  - { name: fms-web, cwd: ~/work/web, role: dev }
  - { name: lms,     cwd: ~/code/lms, role: dev }
`;

describe('project registry', () => {
  it('returns null when the registry file is absent', () => {
    expect(loadRegistry(home)).toBeNull();
  });

  it('parses the flow-mapping format written by hand', () => {
    writeRegistry(SAMPLE);
    const reg = loadRegistry(home)!;
    expect(reg.sessions.map((e) => e.name)).toEqual(['fms-be', 'fms-web', 'lms']);
    expect(reg.sessions[0]).toEqual({ name: 'fms-be', cwd: '~/work/be', role: 'dev' });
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
    expect(text).toContain('- { name: fms-be, cwd: ~/work/be, role: dev }');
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
  - name: fms-be
    cwd: ~/work/be
    role: dev
    verify:
      kind: compose
      namespace: fms
      ports: { web: 3000, api: 3200 }
      up: docker compose -f compose.qa.yml up -d
      health: curl -fsS localhost:$QA_PORT_web/healthz
      seed: npm run seed:qa
      test: npm run test:qa
      down: docker compose -f compose.qa.yml down -v
      cost: { cpu: 2, ram_mb: 1024, disk_mb: 4096 }
      timeout: { up: 180s, seed: 25m, test: 25m }
      warm: false
  - name: fms-web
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
    expect(reg.sessions[1].verify!.namespace).toBe('fms-web');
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
  - name: fms-be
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
  - name: fms-web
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
    expect(loadRegistry(home)!.sessions.map((e) => e.name)).toEqual(['fms-be', 'fms-web', 'extra']);

    projectCommand(home, {}, ['remove', 'extra']);
    const after = loadRegistry(home)!;
    expect(after.sessions.map((e) => e.name)).toEqual(['fms-be', 'fms-web']);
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

describe('resolveProjects', () => {
  const repos = () => [
    { id: 'repo-be', path: path.join(home, 'work/be'), worktreeBaseRef: 'origin/dev' },
    { id: 'repo-web', path: path.join(home, 'work/web') },
  ];

  it('maps names to absolute cwd and Orca repo id in the requested order', () => {
    writeRegistry(SAMPLE);
    const out = resolveProjects(loadRegistry(home)!, ['fms-web', 'fms-be'], home, repos());
    expect(out).toEqual([
      { name: 'fms-web', cwd: path.join(home, 'work/web'), role: 'dev', repoId: 'repo-web', baseRef: null },
      { name: 'fms-be', cwd: path.join(home, 'work/be'), role: 'dev', repoId: 'repo-be', baseRef: 'origin/dev' },
    ]);
  });

  it('fails on a missing cwd, an unknown name or an unregistered repo, listing every problem', () => {
    writeRegistry(SAMPLE);
    const reg = loadRegistry(home)!;
    expect(() => resolveProjects(reg, ['lms'], home, repos())).toThrow(/does not exist/);
    expect(() => resolveProjects(reg, ['nope'], home, repos())).toThrow(/not in the registry/);
    expect(() => resolveProjects(reg, ['fms-be', 'fms-web'], home, [])).toThrow(/fms-be[\s\S]*fms-web/);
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
