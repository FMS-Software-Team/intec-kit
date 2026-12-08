import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  applyPackages, isExactVersion, lastLine, packageSource, parseSource, planPackages, readPiSettings,
} from '../src/packages.js';
import type { KitManifest, PiPackageEntry } from '../src/types.js';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');
const built = fs.existsSync(CLI);

let home: string;
const agentRoot = () => path.join(home, '.pi/agent');
const settingsFile = () => path.join(agentRoot(), 'settings.json');

function manifest(packages: PiPackageEntry[], resources: KitManifest['resources'] = []): KitManifest {
  return { name: 'test-kit', version: '0.0.1', resources, piPackages: packages };
}

function writeSettings(packages: unknown[]): void {
  fs.mkdirSync(agentRoot(), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify({ theme: 'dark', packages }, null, 2));
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-packages-home-'));
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe('parseSource', () => {
  it('keys an npm source by name with the version stripped', () => {
    expect(parseSource('npm:pi-smart-fetch@0.3.23')).toEqual({
      key: 'npm:pi-smart-fetch', kind: 'npm', name: 'pi-smart-fetch', version: '0.3.23',
    });
    expect(parseSource('npm:pi-web-access').key).toBe('npm:pi-web-access');
  });

  it('handles a scoped name with and without a version', () => {
    expect(parseSource('npm:@juicesharp/rpiv-btw')).toEqual({
      key: 'npm:@juicesharp/rpiv-btw', kind: 'npm', name: '@juicesharp/rpiv-btw',
    });
    expect(parseSource('npm:@juicesharp/rpiv-btw@^1')).toEqual({
      key: 'npm:@juicesharp/rpiv-btw', kind: 'npm', name: '@juicesharp/rpiv-btw', version: '^1',
    });
  });

  it('keys a non-npm source by the whole string', () => {
    expect(parseSource('https://github.com/u/r')).toMatchObject({ key: 'https://github.com/u/r', kind: 'url' });
    expect(parseSource('git:github.com/u/r')).toMatchObject({ key: 'git:github.com/u/r', kind: 'git' });
    expect(parseSource('./local/pkg')).toMatchObject({ key: './local/pkg', kind: 'path' });
  });
});

describe('isExactVersion', () => {
  it('separates a pin from a range', () => {
    for (const pin of ['0.3.23', '1.0.0', '2.0.0-rc.1', '1.2.3+build']) expect(isExactVersion(pin)).toBe(true);
    for (const range of ['^1', '~1.2', 'latest', '*', '>=1.0.0', '1', '1.2']) expect(isExactVersion(range)).toBe(false);
  });
});

describe('packageSource', () => {
  it('keeps both manifest forms', () => {
    expect(packageSource('npm:a')).toEqual({ source: 'npm:a' });
    expect(packageSource({ source: 'npm:a', extensions: [] })).toEqual({ source: 'npm:a', extensions: [] });
    expect(packageSource({ source: 'npm:a' })).toEqual({ source: 'npm:a' });
  });
});

describe('readPiSettings', () => {
  it('treats a missing file as nothing installed', () => {
    expect(readPiSettings(agentRoot())).toEqual({ packages: [] });
  });

  it('reads the packages array and keeps the machine keys', () => {
    writeSettings(['npm:a']);
    expect(readPiSettings(agentRoot())).toEqual({ theme: 'dark', packages: ['npm:a'] });
  });

  it('defaults a missing packages key to an empty array', () => {
    fs.mkdirSync(agentRoot(), { recursive: true });
    fs.writeFileSync(settingsFile(), JSON.stringify({ theme: 'dark' }));
    expect(readPiSettings(agentRoot()).packages).toEqual([]);
  });

  it('throws with the file path on invalid JSON instead of repairing it', () => {
    fs.mkdirSync(agentRoot(), { recursive: true });
    fs.writeFileSync(settingsFile(), '{ "packages": [');
    expect(() => readPiSettings(agentRoot())).toThrow(/settings\.json: invalid JSON/);
    expect(fs.readFileSync(settingsFile(), 'utf-8')).toBe('{ "packages": [');
  });
});

describe('planPackages', () => {
  it('returns nothing for a kit that declares no packages', () => {
    expect(planPackages({ home, manifest: { name: 'k', version: '1', resources: [] } })).toEqual([]);
  });

  it('marks a declared package missing when the machine has no settings.json', () => {
    const rows = planPackages({ home, manifest: manifest(['npm:a', 'npm:b@1.2.3']) });
    expect(rows.map((row) => [row.name, row.status, row.action])).toEqual([
      ['a', 'missing', 'install'],
      ['b', 'missing', 'install'],
    ]);
    expect(rows[1].note).toBe('pinned 1.2.3');
  });

  it('states the declared extensions filter on a missing row', () => {
    const [row] = planPackages({
      home,
      manifest: manifest([{ source: 'npm:pi-powerline-footer', extensions: [] }]),
    });
    expect(row).toMatchObject({ status: 'missing', action: 'install', note: 'extensions: none' });
  });

  it('matches by key, so a pinned entry is installed once any version is present', () => {
    writeSettings(['npm:a@0.1.0']);
    const rows = planPackages({ home, manifest: manifest(['npm:a', 'npm:a@^1']) });
    expect(rows.map((row) => row.status)).toEqual(['installed', 'installed']);
    expect(rows[0].note).toBe('installed 0.1.0');
  });

  it('reports version-drift for a pin against a different installed version', () => {
    writeSettings(['npm:pi-smart-fetch@0.3.20']);
    const [row] = planPackages({ home, manifest: manifest(['npm:pi-smart-fetch@0.3.23']) });
    expect(row.status).toBe('version-drift');
    expect(row.action).toBe('install');
    expect(row.note).toBe('pinned 0.3.23, installed 0.3.20');
  });

  it('reports version-drift when the installed string carries no version', () => {
    writeSettings(['npm:pi-smart-fetch']);
    const [row] = planPackages({ home, manifest: manifest(['npm:pi-smart-fetch@0.3.23']) });
    expect(row.status).toBe('version-drift');
    expect(row.note).toBe('pinned 0.3.23, installed version unknown');
  });

  it('accepts the exact pinned version', () => {
    writeSettings(['npm:pi-smart-fetch@0.3.23']);
    const [row] = planPackages({ home, manifest: manifest(['npm:pi-smart-fetch@0.3.23']) });
    expect(row).toMatchObject({ status: 'installed', action: 'skip', note: 'pinned 0.3.23' });
  });

  it('never version-checks or rewrites an installed object-form entry', () => {
    writeSettings([{ source: 'npm:pi-powerline-footer', extensions: [] }]);
    const [row] = planPackages({
      home,
      manifest: manifest([{ source: 'npm:pi-powerline-footer', extensions: [] }]),
    });
    expect(row).toMatchObject({ status: 'installed', action: 'skip', note: 'installed with extensions filter' });
  });

  it('counts an installed object-form entry as installed for a plain declaration too', () => {
    writeSettings([{ source: 'npm:pi-powerline-footer', extensions: [] }]);
    const [row] = planPackages({ home, manifest: manifest(['npm:pi-powerline-footer']) });
    expect(row.status).toBe('installed');
    expect(row.note).toBe('installed (per-machine extensions kept)');
  });

  it('lets an installed object-form entry win over a manifest pin', () => {
    writeSettings([{ source: 'npm:pi-smart-fetch', extensions: [] }]);
    const [row] = planPackages({ home, manifest: manifest(['npm:pi-smart-fetch@0.3.23']) });
    expect(row).toMatchObject({ status: 'installed', action: 'skip' });
    expect(row.note).toBe('installed (per-machine extensions kept)');
  });

  it('flags a filtered declaration that the machine installed as a plain string', () => {
    writeSettings(['npm:pi-powerline-footer']);
    const [row] = planPackages({
      home,
      manifest: manifest([{ source: 'npm:pi-powerline-footer', extensions: [] }]),
    });
    expect(row).toMatchObject({ status: 'installed', action: 'skip' });
    expect(row.note).toBe('installed without the declared extensions filter');
  });

  it('reads a settings.json written by pi itself', () => {
    writeSettings([
      'npm:pi-web-access',
      { source: 'npm:pi-powerline-footer', extensions: [] },
      'npm:pi-smart-fetch@0.3.23',
    ]);
    const rows = planPackages({
      home,
      manifest: manifest([
        'npm:pi-web-access',
        { source: 'npm:pi-powerline-footer', extensions: [] },
        'npm:pi-smart-fetch@0.3.23',
      ]),
    });
    expect(rows.every((row) => row.status === 'installed' && row.action === 'skip')).toBe(true);
  });
});

describe('applyPackages', () => {
  type Call = { command: string; args: string[]; env: NodeJS.ProcessEnv };

  function runner(outcomes: Record<string, { ok?: boolean; missing?: boolean; stderr?: string }> = {}) {
    const calls: Call[] = [];
    const run = (command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
      calls.push({ command, args, env: options.env });
      const source = args[args.length - 1];
      const outcome = outcomes[source] ?? { ok: true };
      return { ok: outcome.ok ?? false, missing: outcome.missing, stderr: outcome.stderr ?? '' };
    };
    return { calls, run };
  }

  it('installs only the rows that need it, into the given agent dir', () => {
    const { calls, run } = runner();
    const rows = planPackages({ home, manifest: manifest(['npm:a', 'npm:b']) });
    const results = applyPackages(rows, { agentRoot: agentRoot(), runner: run });
    expect(calls.map((call) => call.args)).toEqual([
      ['install', '--agent-dir', agentRoot(), 'npm:a'],
      ['install', '--agent-dir', agentRoot(), 'npm:b'],
    ]);
    expect(calls.every((call) => call.command === 'pi')).toBe(true);
    expect(results.map((result) => result.status)).toEqual(['installed', 'installed']);
  });

  it('does not call pi for a package the machine already has', () => {
    writeSettings(['npm:a@0.1.0']);
    const { calls, run } = runner();
    const rows = planPackages({ home, manifest: manifest(['npm:a']) });
    const results = applyPackages(rows, { agentRoot: agentRoot(), runner: run });
    expect(calls).toHaveLength(0);
    expect(results).toEqual([{ source: 'npm:a', name: 'a', status: 'skipped', note: 'installed 0.1.0' }]);
  });

  it('drops PI_CODING_AGENT_DIR from the child environment', () => {
    process.env.PI_CODING_AGENT_DIR = '/tmp/elsewhere';
    try {
      const { calls, run } = runner();
      applyPackages(planPackages({ home, manifest: manifest(['npm:a']) }), { agentRoot: agentRoot(), runner: run });
      expect(calls[0].env).not.toHaveProperty('PI_CODING_AGENT_DIR');
    } finally {
      delete process.env.PI_CODING_AGENT_DIR;
    }
  });

  it('reports blocked when pi is not on PATH and keeps going', () => {
    const { calls, run } = runner({
      'npm:a': { missing: true, stderr: 'spawn pi ENOENT' },
      'npm:b': { missing: true, stderr: 'spawn pi ENOENT' },
    });
    const results = applyPackages(planPackages({ home, manifest: manifest(['npm:a', 'npm:b']) }), {
      agentRoot: agentRoot(), runner: run,
    });
    expect(calls).toHaveLength(2);
    expect(results.map((result) => result.status)).toEqual(['blocked', 'blocked']);
    expect(results[0].note).toContain('npm install -g @earendil-works/pi-coding-agent');
  });

  it('keeps the last stderr line of a failed install and continues', () => {
    const { calls, run } = runner({
      'npm:a': { ok: false, stderr: 'npm ERR! not found\nnpm ERR! 404 a is not in this registry\n' },
    });
    const results = applyPackages(planPackages({ home, manifest: manifest(['npm:a', 'npm:b']) }), {
      agentRoot: agentRoot(), runner: run,
    });
    expect(calls).toHaveLength(2);
    expect(results[0]).toEqual({
      source: 'npm:a', name: 'a', status: 'failed', note: 'npm ERR! 404 a is not in this registry',
    });
    expect(results[1].status).toBe('installed');
  });

  it('keeps the last line helper honest', () => {
    expect(lastLine('a\n\n b \n')).toBe('b');
    expect(lastLine('   ')).toBe('');
  });
});

// ---------------------------------------------------------------------------
// end to end: the real CLI against a fake `pi` that never touches the network

let kitRoot: string;
let binDir: string;

const callsFile = () => path.join(home, 'pi-calls.log');
const lockFile = () => path.join(agentRoot(), '.intec-lock.json');

function writeScript(dir: string, name: string, body: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  return file;
}

/** Records every call and merges the source into <agent-dir>/settings.json like pi does. */
function fakePi(dir: string): void {
  writeScript(dir, 'pi', `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsFile())}, args.join(' ') + '\\n');
if (args[0] !== 'install') process.exit(0);
let dir = null;
let source = null;
for (let i = 1; i < args.length; i++) {
  if (args[i] === '--agent-dir') { dir = args[++i]; continue; }
  if (args[i].startsWith('-')) continue;
  source = args[i];
}
const file = path.join(dir, 'settings.json');
const settings = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf-8')) : {};
settings.packages = settings.packages || [];
settings.packages.push(source);
fs.writeFileSync(file, JSON.stringify(settings, null, 2));
`);
}

function makeKit(packages: PiPackageEntry[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-packages-kit-'));
  fs.mkdirSync(path.join(root, 'skills', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(root, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: d\n---\n\n# demo\n');
  fs.writeFileSync(path.join(root, 'kit.manifest.json'), JSON.stringify({
    name: 'intec-kit',
    version: '0.0.0-test',
    resources: [{ type: 'skill', path: 'skills/demo' }],
    piPackages: packages,
  }, null, 2));
  return root;
}

function runCli(args: string[]) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: kitRoot,
    encoding: 'utf-8',
    timeout: 120_000,
    env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}` },
    input: '',
  });
}

function calls(): string[] {
  if (!fs.existsSync(callsFile())) return [];
  return fs.readFileSync(callsFile(), 'utf-8').split('\n').filter(Boolean);
}

/** Every file under dir, so a "writes nothing" run can be compared byte for byte. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string): void => {
    for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const next = path.join(rel, entry.name);
      if (entry.isDirectory()) {
        out[next] = '<dir>';
        walk(next);
      } else {
        out[next] = fs.readFileSync(path.join(dir, next), 'utf-8');
      }
    }
  };
  walk('');
  return out;
}

describe.skipIf(!built)('intec install with piPackages', () => {
  beforeEach(() => {
    kitRoot = makeKit(['npm:already-there', 'npm:missing-one', 'npm:pinned@0.3.23']);
    binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-packages-bin-'));
    fakePi(binDir);
    fs.mkdirSync(agentRoot(), { recursive: true });
    fs.writeFileSync(settingsFile(), JSON.stringify({ theme: 'dark', packages: ['npm:already-there'] }, null, 2));
  });

  afterEach(() => {
    fs.rmSync(kitRoot, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  });

  it('prints the package table on --dry-run and writes nothing', () => {
    const before = snapshot(home);
    const result = runCli(['install', '--dry-run', '--agent', 'pi', '--home', home]);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('pi packages');
    expect(result.stdout).toContain('would-install');
    for (const source of ['already-there', 'missing-one', 'pinned']) expect(result.stdout).toContain(source);
    expect(snapshot(home)).toEqual(before);
    expect(calls()).toEqual([]);
  }, 120_000);

  it('installs only the missing packages and leaves the machine keys alone', () => {
    const result = runCli(['install', '--agent', 'pi', '--home', home]);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(calls()).toEqual([
      `install --agent-dir ${agentRoot()} npm:missing-one`,
      `install --agent-dir ${agentRoot()} npm:pinned@0.3.23`,
    ]);
    const settings = JSON.parse(fs.readFileSync(settingsFile(), 'utf-8'));
    expect(settings.theme).toBe('dark');
    expect(settings.packages).toEqual(['npm:already-there', 'npm:missing-one', 'npm:pinned@0.3.23']);
    expect(result.stdout).toContain('2 packages installed');
  }, 120_000);

  it('changes nothing on a second run', () => {
    expect(runCli(['install', '--agent', 'pi', '--home', home]).status).toBe(0);
    const settingsBefore = fs.readFileSync(settingsFile(), 'utf-8');
    const lockBefore = fs.readFileSync(lockFile(), 'utf-8');
    const callsBefore = calls().length;

    const second = runCli(['install', '--agent', 'pi', '--home', home]);
    expect(second.stderr).toBe('');
    expect(second.status).toBe(0);
    expect(calls()).toHaveLength(callsBefore);
    expect(fs.readFileSync(settingsFile(), 'utf-8')).toBe(settingsBefore);
    expect(fs.readFileSync(lockFile(), 'utf-8')).toBe(lockBefore);
    expect(second.stdout).toContain('0 packages installed');
  }, 120_000);

  it('skips the package section for --skill', () => {
    const result = runCli(['install', '--dry-run', '--agent', 'pi', '--home', home, '--skill', 'demo']);
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain('pi packages');
  }, 120_000);

  it('fails the run when an install fails, after the copies are done', () => {
    fs.rmSync(path.join(binDir, 'pi'));
    writeScript(binDir, 'pi', `
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(callsFile())}, process.argv.slice(2).join(' ') + '\\n');
console.error('npm ERR! 404 missing-one is not in this registry');
process.exit(1);
`);
    const result = runCli(['install', '--agent', 'pi', '--home', home]);
    expect(result.status).toBe(1);
    expect(fs.existsSync(path.join(agentRoot(), 'skills', 'demo', 'SKILL.md'))).toBe(true);
    expect(result.stdout).toContain('✗ missing-one: npm ERR! 404 missing-one is not in this registry');
    expect(result.stdout).toContain('2 failed');
  }, 120_000);

  it('shows package state in status without installing anything', () => {
    const result = runCli(['status', '--agent', 'pi', '--home', home]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('pi packages');
    expect(result.stdout).toMatch(/already-there\s+installed\s+skip/);
    expect(result.stdout).toMatch(/missing-one\s+missing\s+would-install/);
    expect(calls()).toEqual([]);
  }, 120_000);

  it('counts declared packages in list', () => {
    const result = runCli(['list']);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('1 resources, 3 pi packages');
    expect(result.stdout).toMatch(/pinned\s+npm:pinned@0\.3\.23\s+pinned 0\.3\.23/);
  }, 120_000);
});
