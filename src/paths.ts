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

export interface KitLocation {
  root: string;
  /** true when the kit comes from an installed package rather than a git checkout. */
  bundled: boolean;
}

function findUp(startDir: string): string | null {
  let dir = path.resolve(startDir);
  for (;;) {
    if (fs.existsSync(path.join(dir, 'kit.manifest.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * A kit checkout containing the working directory wins, so maintainers edit the
 * repo they stand in; otherwise the kit shipped next to the CLI is used.
 */
export function locateKit(startDir: string, packageRoot: string): KitLocation {
  const root = findUp(startDir)
    ?? (fs.existsSync(path.join(packageRoot, 'kit.manifest.json')) ? packageRoot : null);
  if (!root) throw new Error('kit.manifest.json not found (run inside the kit repo or reinstall the package)');
  return { root, bundled: !fs.existsSync(path.join(root, '.git')) };
}
