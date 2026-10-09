import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

export function homeDir(override?: string): string {
  return override ?? os.homedir();
}

/** Expand a leading `~` against the (possibly overridden) home. */
export function expandHome(p: string, home: string): string {
  if (p === '~') return home;
  if (p.startsWith('~/')) return path.join(home, p.slice(2));
  return p;
}

export function resolveKitRoot(startDir: string): string {
  // Walk up until kit.manifest.json is found.
  let dir = path.resolve(startDir);
  for (;;) {
    if (fs.existsSync(path.join(dir, 'kit.manifest.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('kit.manifest.json not found (run inside the kit repo)');
    dir = parent;
  }
}
