import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadRegistry, saveRegistry, registryPath, resolveProjects, listOrcaRepos } from '../src/projects.js';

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
