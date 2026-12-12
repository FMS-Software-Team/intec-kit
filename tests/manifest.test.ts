import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadManifest, saveManifest, destName } from '../src/manifest.js';
import type { KitManifest } from '../src/types.js';

let kitRoot: string;

function writeManifest(value: unknown): void {
  fs.writeFileSync(path.join(kitRoot, 'kit.manifest.json'), JSON.stringify(value, null, 2));
}

function base(packages?: unknown): Record<string, unknown> {
  const manifest: Record<string, unknown> = {
    name: 'test-kit',
    version: '0.0.1',
    resources: [{ type: 'skill', path: 'skills/foo' }],
  };
  if (packages !== undefined) manifest.piPackages = packages;
  return manifest;
}

beforeEach(() => {
  kitRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-manifest-'));
});

afterEach(() => {
  fs.rmSync(kitRoot, { recursive: true, force: true });
});

describe('piPackages in kit.manifest.json', () => {
  it('is empty when the key is absent', () => {
    writeManifest(base());
    expect(loadManifest(kitRoot).piPackages).toBeUndefined();
  });

  it('keeps the string form, the object form and a pin exactly as written', () => {
    writeManifest(base([
      'npm:pi-web-access',
      { source: 'npm:pi-powerline-footer', extensions: [] },
      'npm:pi-smart-fetch@0.3.23',
    ]));
    expect(loadManifest(kitRoot).piPackages).toEqual([
      'npm:pi-web-access',
      { source: 'npm:pi-powerline-footer', extensions: [] },
      'npm:pi-smart-fetch@0.3.23',
    ]);
  });

  it('rejects a non-array', () => {
    writeManifest(base('npm:pi-web-access'));
    expect(() => loadManifest(kitRoot)).toThrow(/piPackages must be an array/);
  });

  it('rejects an empty string entry', () => {
    writeManifest(base(['  ']));
    expect(() => loadManifest(kitRoot)).toThrow(/non-empty string/);
  });

  it('rejects an unknown key inside the object form', () => {
    writeManifest(base([{ source: 'npm:a', extension: [] }]));
    expect(() => loadManifest(kitRoot)).toThrow(/unknown key "extension"/);
  });

  it('rejects an object without a source', () => {
    writeManifest(base([{ extensions: [] }]));
    expect(() => loadManifest(kitRoot)).toThrow(/source required/);
  });

  it('rejects extensions that are not an array of names', () => {
    writeManifest(base([{ source: 'npm:a', extensions: 'all' }]));
    expect(() => loadManifest(kitRoot)).toThrow(/extensions must be an array/);
    writeManifest(base([{ source: 'npm:a', extensions: [''] }]));
    expect(() => loadManifest(kitRoot)).toThrow(/extensions must be non-empty strings/);
  });

  it('round-trips through saveManifest without reshaping entries', () => {
    writeManifest(base(['npm:pi-web-access', { source: 'npm:pi-powerline-footer', extensions: [] }]));
    const manifest = loadManifest(kitRoot);
    saveManifest(kitRoot, manifest);
    const parsed = JSON.parse(fs.readFileSync(path.join(kitRoot, 'kit.manifest.json'), 'utf-8'));
    expect(parsed.piPackages).toEqual([
      'npm:pi-web-access',
      { source: 'npm:pi-powerline-footer', extensions: [] },
    ]);
    expect(parsed.version).toBe('0.0.1');
    expect(destName(parsed.resources[0])).toBe('foo');
  });

  it('keeps packages when a resource is added or removed and saved', () => {
    writeManifest(base(['npm:pi-web-access']));
    const manifest: KitManifest = loadManifest(kitRoot);
    manifest.resources.push({ type: 'skill', path: 'skills/bar' });
    saveManifest(kitRoot, manifest);
    expect(loadManifest(kitRoot).piPackages).toEqual(['npm:pi-web-access']);

    const trimmed = loadManifest(kitRoot);
    trimmed.resources = trimmed.resources.filter((resource) => resource.path !== 'skills/foo');
    saveManifest(kitRoot, trimmed);
    expect(loadManifest(kitRoot).piPackages).toEqual(['npm:pi-web-access']);
  });
});

describe('shipped kit resources', () => {
  const root = process.cwd();

  it('registers the intec-compact extension for pi', () => {
    const manifest = loadManifest(root);
    const resource = manifest.resources.find((entry) => entry.path === 'extensions/intec-compact');

    expect(resource).toEqual({ type: 'extension', path: 'extensions/intec-compact', targets: ['pi'] });
    expect(destName(resource!)).toBe('intec-compact');
    expect(fs.existsSync(path.join(root, 'extensions', 'intec-compact', 'index.ts'))).toBe(true);
  });
});
