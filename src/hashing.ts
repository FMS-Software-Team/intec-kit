import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Deterministic content hash of a file or directory tree.
 * Directory: sha256 over sorted "relpath:filesha" lines (git-hash-object style,
 * symlink target hashed instead of content). Missing path -> null.
 */
export function contentHash(p: string): string | null {
  if (!fs.existsSync(p)) return null;
  const st = fs.lstatSync(p);
  if (st.isFile() || st.isSymbolicLink()) return fileHash(p);
  const lines: string[] = [];
  walk(p, p, lines);
  lines.sort();
  const h = crypto.createHash('sha256');
  for (const line of lines) h.update(line + '\n');
  return h.digest('hex');
}

export function fileHash(p: string): string {
  const st = fs.lstatSync(p);
  const h = crypto.createHash('sha256');
  if (st.isSymbolicLink()) {
    h.update('symlink:' + fs.readlinkSync(p));
  } else {
    h.update(fs.readFileSync(p));
  }
  return h.digest('hex');
}

function walk(root: string, dir: string, out: string[]): void {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    const rel = path.relative(root, full).split(path.sep).join('/');
    if (ent.isDirectory()) {
      walk(root, full, out);
    } else {
      out.push(`${rel}:${fileHash(full)}`);
    }
  }
}
