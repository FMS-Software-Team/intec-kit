import fs from 'node:fs';
import path from 'node:path';
import type { Lockfile, LockEntry } from './types.js';

export const LOCKFILE_NAME = '.intec-lock.json';

export function readLock(dir: string): Lockfile {
  const file = path.join(dir, LOCKFILE_NAME);
  if (!fs.existsSync(file)) return { kit: '', kitVersion: '', entries: [] };
  const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf-8'));
  if (!raw || typeof raw !== 'object') throw new Error(`${file}: invalid lockfile`);
  const o = raw as Record<string, unknown>;
  const entries = Array.isArray(o.entries) ? (o.entries as LockEntry[]) : [];
  return {
    kit: typeof o.kit === 'string' ? o.kit : '',
    kitVersion: typeof o.kitVersion === 'string' ? o.kitVersion : '',
    entries,
  };
}

export function writeLock(dir: string, lock: Lockfile): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, LOCKFILE_NAME), JSON.stringify(lock, null, 2) + '\n');
}
