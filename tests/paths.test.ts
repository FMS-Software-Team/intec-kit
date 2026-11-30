import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { locateKit } from '../src/paths.js';

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'intec-paths-'));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function kit(dir: string, git = false): string {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'kit.manifest.json'), '{}');
  if (git) fs.mkdirSync(path.join(dir, '.git'));
  return dir;
}

describe('locateKit', () => {
  it('prefers a checkout that contains the working directory', () => {
    const checkout = kit(path.join(tmp, 'checkout'), true);
    const pkg = kit(path.join(tmp, 'pkg'));
    fs.mkdirSync(path.join(checkout, 'skills/x'), { recursive: true });
    expect(locateKit(path.join(checkout, 'skills/x'), pkg)).toEqual({ root: checkout, bundled: false });
  });

  it('falls back to the kit shipped with the installed package', () => {
    const pkg = kit(path.join(tmp, 'pkg'));
    fs.mkdirSync(path.join(tmp, 'elsewhere'));
    expect(locateKit(path.join(tmp, 'elsewhere'), pkg)).toEqual({ root: pkg, bundled: true });
  });

  it('treats an npm-linked checkout as a checkout from any directory', () => {
    const linked = kit(path.join(tmp, 'linked'), true);
    fs.mkdirSync(path.join(tmp, 'elsewhere'));
    expect(locateKit(path.join(tmp, 'elsewhere'), linked)).toEqual({ root: linked, bundled: false });
  });

  it('fails when neither a checkout nor a packaged kit exists', () => {
    expect(() => locateKit(tmp, path.join(tmp, 'missing'))).toThrow(/kit.manifest.json not found/);
  });
});
