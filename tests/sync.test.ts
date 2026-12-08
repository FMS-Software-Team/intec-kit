import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planAgent, applyPlan, type ApplyOptions } from '../src/sync.js';
import { makeAdapter } from '../src/agents.js';
import { readLock } from '../src/lockfile.js';
import type { KitManifest } from '../src/types.js';

let kitRoot: string;
let home: string;

function writeSkill(root: string, rel: string, content = 'v1'): string {
  const dir = path.join(root, rel);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), content);
  return dir;
}

function manifest(resources: KitManifest['resources']): KitManifest {
  return { name: 'test-kit', version: '0.0.1', resources };
}

function opts(overrides: Partial<ApplyOptions> = {}): ApplyOptions {
  return {
    kitRoot,
    home,
    manifest: manifest([{ type: 'skill', path: 'skills/foo' }]),
    adapter: makeAdapter('pi'),
    ...overrides,
  };
}

const dest = (name: string) => path.join(home, '.pi/agent/skills', name);

beforeEach(() => {
  kitRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-kit-'));
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-home-'));
  fs.mkdirSync(path.join(home, '.pi/agent'), { recursive: true });
  writeSkill(kitRoot, 'skills/foo');
});

afterEach(() => {
  fs.rmSync(kitRoot, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

describe('planAgent + applyPlan', () => {
  it('installs missing resource and writes lockfile', () => {
    const o = opts();
    const { plan, lockEntries } = planAgent(o);
    expect(plan[0].action).toBe('copy');
    applyPlan(o, plan, lockEntries);
    expect(fs.readFileSync(path.join(dest('foo'), 'SKILL.md'), 'utf-8')).toBe('v1');
    const lock = readLock(path.join(home, '.pi/agent'));
    expect(lock.entries).toHaveLength(1);
    expect(lock.entries[0].dest).toBe('foo');
  });

  it('is idempotent — second apply is all skip', () => {
    const o = opts();
    applyPlan(o, ...Object.values(planAgent(o)) as [never, never]);
    const { plan } = planAgent(o);
    expect(plan[0].status).toBe('applied');
    expect(plan[0].action).toBe('skip');
  });

  it('detects outdated kit source and re-copies', () => {
    const o = opts();
    applyPlan(o, ...Object.values(planAgent(o)) as [never, never]);
    fs.writeFileSync(path.join(kitRoot, 'skills/foo/SKILL.md'), 'v2');
    const { plan, lockEntries } = planAgent(o);
    expect(plan[0].status).toBe('outdated');
    applyPlan(o, plan, lockEntries);
    expect(fs.readFileSync(path.join(dest('foo'), 'SKILL.md'), 'utf-8')).toBe('v2');
  });

  it('keeps local-modified dest, does not overwrite without force', () => {
    const o = opts();
    applyPlan(o, ...Object.values(planAgent(o)) as [never, never]);
    fs.writeFileSync(path.join(dest('foo'), 'SKILL.md'), 'local hack');
    const { plan, lockEntries } = planAgent(o);
    expect(plan[0].status).toBe('local-modified');
    expect(plan[0].action).toBe('skip');
    applyPlan(o, plan, lockEntries);
    expect(fs.readFileSync(path.join(dest('foo'), 'SKILL.md'), 'utf-8')).toBe('local hack');
  });

  it('keeps local-modified protection across runs (no silent overwrite)', () => {
    const o = opts();
    applyPlan(o, ...Object.values(planAgent(o)) as [never, never]);
    fs.writeFileSync(path.join(dest('foo'), 'SKILL.md'), 'local hack');
    applyPlan(o, ...Object.values(planAgent(o)) as [never, never]); // skip run
    const { plan } = planAgent(o);
    expect(plan[0].status).toBe('local-modified'); // still protected, not 'outdated'
  });

  it('--force overwrites local-modified', () => {
    const o = opts();
    applyPlan(o, ...Object.values(planAgent(o)) as [never, never]);
    fs.writeFileSync(path.join(dest('foo'), 'SKILL.md'), 'local hack');
    const f = opts({ force: true });
    const { plan, lockEntries } = planAgent(f);
    expect(plan[0].action).toBe('copy');
    applyPlan(f, plan, lockEntries);
    expect(fs.readFileSync(path.join(dest('foo'), 'SKILL.md'), 'utf-8')).toBe('v1');
  });

  it('prunes lockfile entry removed from manifest', () => {
    const o = opts();
    applyPlan(o, ...Object.values(planAgent(o)) as [never, never]);
    const o2 = opts({ manifest: manifest([]) });
    const { plan, lockEntries } = planAgent(o2);
    expect(plan[0].action).toBe('prune');
    applyPlan(o2, plan, lockEntries);
    expect(fs.existsSync(dest('foo'))).toBe(false);
    expect(readLock(path.join(home, '.pi/agent')).entries).toHaveLength(0);
  });

  it('keeps a locally modified copy whose resource left the manifest', () => {
    const o = opts();
    applyPlan(o, ...Object.values(planAgent(o)) as [never, never]);
    fs.writeFileSync(path.join(dest('foo'), 'SKILL.md'), 'local hack');
    const o2 = opts({ manifest: manifest([]) });
    const { plan } = planAgent(o2);
    expect(plan[0].status).toBe('local-modified');
    expect(plan[0].action).toBe('skip');
  });

  it('--force prunes a locally modified copy whose resource left the manifest', () => {
    const o = opts();
    applyPlan(o, ...Object.values(planAgent(o)) as [never, never]);
    fs.writeFileSync(path.join(dest('foo'), 'SKILL.md'), 'local hack');
    const o2 = opts({ manifest: manifest([]), force: true });
    const { plan, lockEntries } = planAgent(o2);
    expect(plan[0].action).toBe('prune');
    applyPlan(o2, plan, lockEntries);
    expect(fs.existsSync(dest('foo'))).toBe(false);
    expect(readLock(path.join(home, '.pi/agent')).entries).toHaveLength(0);
  });

  it('respects targets — resource not targeting agent is skipped', () => {
    const o = opts({
      manifest: manifest([{ type: 'skill', path: 'skills/foo', targets: ['omp'] }]),
    });
    const { plan } = planAgent(o);
    expect(plan).toHaveLength(0);
  });

  it('installAs renames destination', () => {
    const o = opts({
      manifest: manifest([{ type: 'skill', path: 'skills/foo', installAs: 'bar' }]),
    });
    const { plan, lockEntries } = planAgent(o);
    applyPlan(o, plan, lockEntries);
    expect(fs.existsSync(dest('bar'))).toBe(true);
    expect(fs.existsSync(dest('foo'))).toBe(false);
  });

  it('codex rejects agent/rule types', () => {
    const a = makeAdapter('codex');
    expect(a.targetDir('agent', home)).toBeNull();
    expect(a.targetDir('rule', home)).toBeNull();
    expect(a.targetDir('skill', home)).toBe(path.join(home, '.codex/skills'));
  });

  it('disabled agent override is not detected', () => {
    const a = makeAdapter('pi', { enabled: false });
    expect(a.detect(home)).toBe(false);
  });

  it('dir override changes targetDir', () => {
    const a = makeAdapter('pi', { dirs: { skill: 'custom-skills' } });
    expect(a.targetDir('skill', home)).toBe(path.join(home, '.pi/agent/custom-skills'));
  });

  it('installs a single-file extension source and tracks its hash', () => {
    fs.mkdirSync(path.join(kitRoot, 'extensions'), { recursive: true });
    fs.writeFileSync(path.join(kitRoot, 'extensions/ui.ts'), 'export default () => 1;\n');
    const o = opts({
      manifest: manifest([{ type: 'extension', path: 'extensions/ui.ts', targets: ['pi'] }]),
    });
    const { plan, lockEntries } = planAgent(o);
    expect(plan[0]).toMatchObject({ type: 'extension', dest: 'ui.ts', status: 'missing', action: 'copy' });
    applyPlan(o, plan, lockEntries);
    const installed = path.join(home, '.pi/agent/extensions/ui.ts');
    expect(fs.readFileSync(installed, 'utf-8')).toBe('export default () => 1;\n');
    expect(readLock(path.join(home, '.pi/agent')).entries[0]).toMatchObject({ dest: 'ui.ts', type: 'extension' });

    const again = planAgent(o);
    expect(again.plan[0]).toMatchObject({ status: 'applied', action: 'skip' });

    fs.writeFileSync(installed, 'local edit\n');
    expect(planAgent(o).plan[0].status).toBe('local-modified');
  });

  it('installs an owned extension without replacing native integration and preserves local edits', () => {
    const extensionDir = path.join(home, '.pi/agent/extensions');
    fs.mkdirSync(extensionDir, { recursive: true });
    const native = path.join(extensionDir, 'orca-agent-status.ts');
    fs.writeFileSync(native, 'native integration');
    const source = path.join(kitRoot, 'build/mailbox');
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'index.js'), 'export const version = 1;');
    const o = opts({ manifest: manifest([{
      type: 'extension', path: 'build/mailbox',
      installAs: 'intec-orca-mailbox', targets: ['pi', 'omp'],
    }]) });
    const initial = planAgent(o);
    applyPlan(o, initial.plan, initial.lockEntries);
    const installed = path.join(extensionDir, 'intec-orca-mailbox/index.js');
    expect(fs.readFileSync(installed, 'utf8')).toBe('export const version = 1;');
    expect(fs.readFileSync(native, 'utf8')).toBe('native integration');
    fs.writeFileSync(installed, 'local extension edit');
    fs.writeFileSync(path.join(source, 'index.js'), 'export const version = 2;');
    const update = planAgent(o);
    applyPlan(o, update.plan, update.lockEntries);
    expect(fs.readFileSync(installed, 'utf8')).toBe('local extension edit');
    expect(fs.readFileSync(native, 'utf8')).toBe('native integration');
    expect(planAgent(o).plan.find(p => p.type === 'extension')?.status).toBe('local-modified');
  });
});
