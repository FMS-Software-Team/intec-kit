import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');
const built = fs.existsSync(CLI);

let home: string;
let kitRoot: string;
let binDir: string;
let repoDir: string;

const piCallsFile = () => path.join(home, 'pi-calls.log');

/** A tiny kit: one skill is enough to prove init + install ran. */
function makeKit(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-setup-kit-'));
  fs.mkdirSync(path.join(root, 'skills', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(root, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: demo\n---\n\n# demo\n');
  fs.writeFileSync(path.join(root, 'kit.manifest.json'), JSON.stringify({
    name: 'intec-kit',
    version: '0.0.0-test',
    resources: [{ type: 'skill', path: 'skills/demo' }],
  }, null, 2));
  return root;
}

function writeScript(dir: string, name: string, body: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  return file;
}

/** pi only has to answer `--list-models`; setup never runs an agent. */
function fakePi(dir: string): string {
  return writeScript(dir, 'pi', `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'install') fs.appendFileSync(${JSON.stringify(piCallsFile())}, args.join(' ') + '\\n');
if (args.includes('--list-models')) {
  console.log('provider  model  context  max-out  thinking  images');
  console.log('fake      one    128K     8K       yes       no');
  console.log('fake      two    128K     8K       no        no');
  process.exit(0);
}
process.exit(0);
`);
}

/** orca-ide answers the two read-only calls setup-adjacent commands make. */
function fakeOrca(dir: string): string {
  return writeScript(dir, 'orca-ide', `
const args = process.argv.slice(2);
if (args[0] === 'repo' && args[1] === 'list') {
  console.log(JSON.stringify({ ok: true, result: { repos: [] } }));
  process.exit(0);
}
if (args[0] === 'agent' && args[1] === 'list') {
  console.log(JSON.stringify({ ok: true, result: { agents: [] } }));
  process.exit(0);
}
process.exit(0);
`);
}

function runSetup(args: string[], options: { input?: string; cwd?: string } = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: options.cwd ?? kitRoot,
    encoding: 'utf-8',
    timeout: 120_000,
    env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}` },
    input: options.input,
  });
}

const statePath = (rel: string) => path.join(home, rel);
const projectsFile = () => statePath('.config/intec/projects.yaml');
const todosFile = () => statePath('.config/intec/todos.yaml');
const configFile = () => statePath('.config/intec/config.json');
const webFile = () => statePath('.config/intec/web.json');
const unitFile = () => statePath('.config/systemd/user/intec-web.service');

const mtimeOf = (file: string): number => fs.statSync(file).mtimeMs;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-setup-home-'));
  binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-setup-bin-'));
  kitRoot = makeKit();
  repoDir = path.join(home, 'work', 'demo');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.git'));
  // A machine where pi is installed: the harness root is what `intec install` targets.
  fs.mkdirSync(statePath('.pi/agent'), { recursive: true });
  fakePi(binDir);
  fakeOrca(binDir);
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(kitRoot, { recursive: true, force: true });
  fs.rmSync(binDir, { recursive: true, force: true });
});

describe.skipIf(!built)('intec setup', () => {
  it('leaves a ready machine and a second run touches nothing', () => {
    const args = [
      'setup', '--yes', '--home', home,
      '--model', 'fake/one', '--effort', 'high',
      '--password-stdin', '--project', `demo=${repoDir}`,
    ];
    const first = runSetup(args, { input: 'setup-password\n' });
    expect(first.stderr).toBe('');
    expect(first.status).toBe(0);

    for (const file of [configFile(), projectsFile(), todosFile(), webFile(), unitFile()]) {
      expect(fs.existsSync(file), file).toBe(true);
    }
    expect(fs.readFileSync(configFile(), 'utf-8')).toContain('"agents"');
    expect(fs.readFileSync(projectsFile(), 'utf-8')).toContain('demo');
    const todos = fs.readFileSync(todosFile(), 'utf-8');
    expect(todos).toContain('fake/one');
    expect(todos).toContain('high');
    expect(fs.statSync(webFile()).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(unitFile(), 'utf-8')).toContain('intec web');
    expect(fs.readFileSync(statePath('.pi/agent/.intec-lock.json'), 'utf-8')).toContain('demo');
    expect(fs.existsSync(statePath('.pi/agent/skills/demo/SKILL.md'))).toBe(true);

    const watched = [
      configFile(), projectsFile(), todosFile(), webFile(), unitFile(),
      statePath('.pi/agent/.intec-lock.json'),
    ];
    const before = watched.map(mtimeOf);

    // No --password-stdin on the second run: the password step is done, so nothing reads stdin.
    const second = runSetup([
      'setup', '--yes', '--home', home,
      '--model', 'fake/one', '--effort', 'high', '--project', `demo=${repoDir}`,
    ], { input: '' });
    expect(second.stderr).toBe('');
    expect(second.status).toBe(0);
    expect(second.stdout).toContain('✓');
    expect(watched.map(mtimeOf)).toEqual(before);
  }, 180_000);

  it('changes only the effort without requiring --model again', () => {
    const first = runSetup([
      'setup', '--yes', '--home', home,
      '--model', 'fake/one', '--password-stdin', '--project', `demo=${repoDir}`,
    ], { input: 'setup-password\n' });
    expect(first.status).toBe(0);

    const second = runSetup(['setup', '--yes', '--home', home, '--effort', 'high'], { input: '' });
    expect(second.stderr).toBe('');
    expect(second.status).toBe(0);
    const todos = fs.readFileSync(todosFile(), 'utf-8');
    expect(todos).toContain('fake/one');
    expect(todos).toContain('high');
  }, 180_000);

  it('writes nothing at all on --dry-run', () => {
    const result = runSetup([
      'setup', '--yes', '--dry-run', '--home', home,
      '--model', 'fake/one', '--password-stdin', '--project', `demo=${repoDir}`,
    ], { input: '' });
    expect(result.status).toBe(0);
    for (const file of [configFile(), projectsFile(), todosFile(), webFile(), unitFile()]) {
      expect(fs.existsSync(file), file).toBe(false);
    }
  }, 120_000);

  it('refuses a non-interactive run that is missing flags, and names them', () => {
    const result = runSetup(['setup', '--home', home], { input: '', cwd: home });
    expect(result.status).not.toBe(0);
    const output = `${result.stdout}${result.stderr}`;
    expect(output).toContain('--model <provider/id>');
    expect(output).toContain('--password-stdin');
    expect(output).toContain('--project <name>=<path>');
    // Nothing may be written before the preflight fails.
    expect(fs.existsSync(configFile())).toBe(false);
    expect(fs.existsSync(webFile())).toBe(false);
  }, 60_000);

  it('reports the kit step done when every declared package is already installed', () => {
    const args = [
      'setup', '--yes', '--home', home,
      '--model', 'fake/one', '--password-stdin', '--project', `demo=${repoDir}`,
    ];
    expect(runSetup(args, { input: 'setup-password\n' }).status).toBe(0);

    // A machine that already ran setup, now also declaring a package it already has.
    const manifestFile = path.join(kitRoot, 'kit.manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf-8'));
    manifest.piPackages = ['npm:pi-web-access'];
    fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
    fs.writeFileSync(statePath('.pi/agent/settings.json'), JSON.stringify({ packages: ['npm:pi-web-access'] }, null, 2));

    const result = runSetup([
      'setup', '--yes', '--home', home,
      '--model', 'fake/one', '--project', `demo=${repoDir}`,
    ], { input: '' });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/✓ kit:/);
    expect(fs.existsSync(piCallsFile())).toBe(false);
  }, 180_000);

  it('counts a missing declared package as pending kit work', () => {
    const manifestFile = path.join(kitRoot, 'kit.manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf-8'));
    manifest.piPackages = ['npm:pi-web-access'];
    fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
    fs.writeFileSync(statePath('.pi/agent/settings.json'), JSON.stringify({ packages: [] }, null, 2));

    const result = runSetup([
      'setup', '--yes', '--dry-run', '--home', home,
      '--model', 'fake/one', '--password-stdin', '--project', `demo=${repoDir}`,
    ], { input: '' });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('2 resource cần cài');
    expect(result.stdout).toContain('pi packages');
    expect(result.stdout).toContain('would-install');
    expect(fs.existsSync(piCallsFile())).toBe(false);
  }, 120_000);

  it('removes the units of the old todo timer while installing the service', () => {
    const systemd = statePath('.config/systemd/user');
    fs.mkdirSync(systemd, { recursive: true });
    for (const name of ['intec-todo.service', 'intec-todo.timer']) fs.writeFileSync(path.join(systemd, name), '[Unit]\n');

    const result = runSetup([
      'setup', '--yes', '--home', home,
      '--model', 'fake/one', '--password-stdin', '--project', `demo=${repoDir}`,
    ], { input: 'setup-password\n' });
    expect(result.status).toBe(0);
    expect(fs.existsSync(path.join(systemd, 'intec-todo.timer'))).toBe(false);
    expect(fs.existsSync(path.join(systemd, 'intec-todo.service'))).toBe(false);
    expect(fs.existsSync(unitFile())).toBe(true);
  }, 180_000);
});
