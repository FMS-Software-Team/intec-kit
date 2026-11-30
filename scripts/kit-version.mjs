#!/usr/bin/env node
// Keeps the kit version identical in package.json, package-lock.json and kit.manifest.json.
//   sync           copy package.json's version into kit.manifest.json (npm "version" hook)
//   check [tag]    fail when the three files disagree, or when tag is not "v" + that version
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => JSON.parse(fs.readFileSync(path.join(root, f), 'utf-8'));
const [mode, tag] = process.argv.slice(2);
const pkg = read('package.json');

if (mode === 'sync') {
  const manifest = read('kit.manifest.json');
  manifest.version = pkg.version;
  fs.writeFileSync(path.join(root, 'kit.manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(`kit.manifest.json -> ${pkg.version}`);
} else if (mode === 'check') {
  const versions = {
    'package.json': pkg.version,
    'package-lock.json': read('package-lock.json').version,
    'kit.manifest.json': read('kit.manifest.json').version,
  };
  if (tag !== undefined) versions[`tag ${tag}`] = tag.replace(/^v/, '');
  const distinct = new Set(Object.values(versions));
  if (distinct.size !== 1 || (tag !== undefined && !tag.startsWith('v'))) {
    console.error('version mismatch:');
    for (const [k, v] of Object.entries(versions)) console.error(`  ${k}: ${v}`);
    process.exit(1);
  }
  console.log(`version ${pkg.version} consistent`);
} else {
  console.error('usage: kit-version.mjs sync | check [tag]');
  process.exit(2);
}
