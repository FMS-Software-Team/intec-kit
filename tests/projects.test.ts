import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadRegistry, saveRegistry, registryPath, resolveProjects, listOrcaRepos } from '../src/projects.js';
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
});


/** A registry that pins a worker and a reviewer model per project, beside capacity and verify. */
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
`;

describe('runner and review blocks', () => {
  it('parses both blocks and keeps absent fields absent', () => {
    writeRegistry(WITH_RUNNER);
    const reg = loadRegistry(home)!;
    expect(reg.sessions[0].runner).toEqual({
      agent: 'pi', model: 'litellm/opencode_go/deepseek-v4.1-flash', effort: 'high',
    });
    expect(reg.sessions[0].review).toEqual({ agent: 'pi', model: 'devin/swe-2.1', effort: 'medium' });
    expect(reg.sessions[1].runner).toEqual({ model: 'litellm/web-runner' });
    expect(reg.sessions[1].review).toBeUndefined();
    // The other blocks are untouched by the new keys.
    expect(reg.capacity?.cpu_budget).toBe(2);
    expect(reg.sessions[0].verify?.kind).toBe('none');
  });

  it('rejects a blank value or a non-mapping block instead of guessing', () => {
    writeRegistry('version: 1\nsessions:\n  - name: a\n    cwd: /x\n    runner:\n      model: "  "\n');
    expect(() => loadRegistry(home)).toThrow(/sessions\[0\]\.runner\.model must be a non-empty string/);
    writeRegistry('version: 1\nsessions:\n  - name: a\n    cwd: /x\n    review: [a]\n');
    expect(() => loadRegistry(home)).toThrow(/sessions\[0\]\.review must be a mapping/);
  });

  it('keeps runner/review through project add and remove', () => {
    writeRegistry(WITH_RUNNER);
    const before = loadRegistry(home)!;
    const extra = path.join(home, 'work', 'extra');
    fs.mkdirSync(extra, { recursive: true });

    projectCommand(home, { cwd: extra }, ['add', 'extra']);
    projectCommand(home, {}, ['remove', 'extra']);
    const after = loadRegistry(home)!;
    expect(after.sessions[0].runner).toEqual(before.sessions[0].runner);
    expect(after.sessions[0].review).toEqual(before.sessions[0].review);
    expect(after.sessions[1].runner).toEqual(before.sessions[1].runner);
    expect(after.sessions[0].verify).toEqual(before.sessions[0].verify);
    expect(after.capacity).toEqual(before.capacity);

    const text = fs.readFileSync(registryPath(home), 'utf-8');
    for (const line of [
      '    runner: { agent: pi, model: litellm/opencode_go/deepseek-v4.1-flash, effort: high }',
      '      model: devin/swe-2.1',
      '      model: litellm/web-runner',
      '      test: npm test',
    ]) expect(text).toContain(line);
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

describe('listOrcaRepos', () => {
  it('reads repos from the command named by ORCA_CLI_COMMAND', () => {
    const fake = path.join(home, 'fake-orca');
    fs.writeFileSync(fake, '#!/bin/sh\necho \'{"ok":true,"result":{"repos":[{"id":"r1","path":"/p"}]}}\'\n', { mode: 0o755 });
    process.env.ORCA_CLI_COMMAND = fake;
    expect(listOrcaRepos()).toEqual([{ id: 'r1', path: '/p' }]);
  });
});

describe('coolify opt-in in the registry', () => {
  it('parses the block and leaves a project without one untouched', () => {
    writeRegistry(`version: 1
sessions:
  - name: tms-web
    cwd: ~/work/web
    role: dev
    coolify:
      appUuid: app-210
      previewHostTemplate: intectest.pr{{pr_id}}.tms-web.example.test
      testAccountFile: ~/.config/intec/test-accounts/tms-web.json
      testBackend: tms
      basePath: /tms
      httpsPort: 9443
  - { name: plain, cwd: ~/work/be, role: dev }
`);
    const reg = loadRegistry(home)!;
    const web = reg.sessions.find((s) => s.name === 'tms-web')!;
    expect(web.coolify).toMatchObject({
      appUuid: 'app-210', maxTestRounds: 3, previewTimeoutMin: 40, fallbackPollMin: 5,
      basePath: '/tms', healthPath: '/tms', httpsPort: 9443, testBackend: 'tms',
    });
    expect(reg.sessions.find((s) => s.name === 'plain')!.coolify).toBeUndefined();
  });

  it('rejects a malformed block instead of ignoring it', () => {
    writeRegistry('version: 1\nsessions:\n  - { name: a, cwd: /x, coolify: { appUuid: "" } }\n');
    expect(() => loadRegistry(home)).toThrow(/sessions\[0\]\.coolify/);
  });
});
