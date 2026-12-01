import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentAdapter,
  EntryStatus,
  KitManifest,
  LockEntry,
  ManifestResource,
  ResourceType,
} from './types.js';
import { contentHash } from './hashing.js';
import { destName } from './manifest.js';
import { readLock, writeLock } from './lockfile.js';
import type { Lockfile } from './types.js';

export interface Planned {
  agent: string;
  type: ResourceType;
  dest: string;
  destPath: string;
  source: string;
  status: EntryStatus;
  /** 'copy' adds/updates; 'prune' deletes lockfile entry no longer desired */
  action: 'copy' | 'prune' | 'skip';
  note?: string;
}

export interface ApplyOptions {
  kitRoot: string;
  manifest: KitManifest;
  adapter: AgentAdapter;
  home: string;
  /** restrict to these dest names */
  only?: Set<string>;
  /** overwrite local-modified destinations */
  force?: boolean;
  dryRun?: boolean;
}

/** Compute desired-state vs lockfile for one adapter. */
export function planAgent(opts: ApplyOptions): { plan: Planned[]; lockEntries: LockEntry[] } {
  const { kitRoot, manifest, adapter, home, only, force } = opts;
  const lock = readLock(adapter.lockDir(home));
  const plan: Planned[] = [];
  const desired = new Set<string>();

  for (const res of manifest.resources) {
    if (res.targets && !res.targets.includes(adapter.id)) continue;
    const name = destName(res);
    if (only && !only.has(name)) continue;
    const dir = adapter.targetDir(res.type, home);
    if (!dir) {
      plan.push({
        agent: adapter.id, type: res.type, dest: name, destPath: '',
        source: res.path, status: 'missing', action: 'skip',
        note: `${res.type} unsupported on ${adapter.id}`,
      });
      continue;
    }
    const destPath = path.join(dir, name);
    desired.add(`${res.type}:${name}`);

    const srcPath = path.join(kitRoot, res.path);
    const kitHash = contentHash(srcPath);
    if (kitHash === null) {
      plan.push({
        agent: adapter.id, type: res.type, dest: name, destPath,
        source: res.path, status: 'missing', action: 'skip',
        note: `source not found: ${res.path}`,
      });
      continue;
    }

    const lockEntry = lock.entries.find((e) => e.dest === name && e.type === res.type);
    const diskHash = contentHash(destPath);
    let status: EntryStatus;
    let action: Planned['action'] = 'copy';
    let note: string | undefined;
    if (diskHash === null) {
      status = 'missing';
    } else if (diskHash === kitHash) {
      status = 'applied';
      action = 'skip';
      note = 'up-to-date';
    } else if (lockEntry && diskHash === lockEntry.hash) {
      status = 'outdated';
    } else if (force) {
      status = 'local-modified';
      note = 'overwriting local changes (--force)';
    } else {
      status = 'local-modified';
      action = 'skip';
      note = 'local changes diverge from lockfile — kept, use --force to overwrite';
    }
    plan.push({ agent: adapter.id, type: res.type, dest: name, destPath, source: res.path, status, action, note });
  }

  // Prune: lockfile entries no longer desired on this agent.
  const nextLockEntries: LockEntry[] = [];
  for (const e of lock.entries) {
    if (desired.has(`${e.type}:${e.dest}`) || (only && !only.has(e.dest))) {
      nextLockEntries.push(e); // still desired, or outside a filtered apply
      continue;
    }
    const dir = adapter.targetDir(e.type, home);
    const destPath = dir ? path.join(dir, e.dest) : '';
    const diskHash = destPath ? contentHash(destPath) : null;
    const diverged = diskHash !== null && diskHash !== e.hash;
    if (diverged && !force) {
      plan.push({
        agent: adapter.id, type: e.type, dest: e.dest, destPath,
        source: e.source, status: 'local-modified', action: 'skip',
        note: 'no longer in kit but locally modified — kept, use --force to remove',
      });
      nextLockEntries.push(e);
    } else {
      plan.push({
        agent: adapter.id, type: e.type, dest: e.dest, destPath,
        source: e.source,
        status: diverged ? 'local-modified' : 'extra',
        action: 'prune',
        note: diverged ? 'removing locally modified copy (--force)' : undefined,
      });
    }
  }

  return { plan, lockEntries: nextLockEntries };
}

/** Execute a plan: copy changed resources, prune removed ones, rewrite lockfile. */
export function applyPlan(opts: ApplyOptions, plan: Planned[], keepLock: LockEntry[]): {
  applied: number; pruned: number; skipped: number;
} {
  const { kitRoot, manifest, adapter, home, dryRun } = opts;
  const existing = readLock(adapter.lockDir(home));
  const newEntries: LockEntry[] = [...keepLock];
  let applied = 0, pruned = 0, skipped = 0;

  for (const p of plan) {
    // Lockfile records desired state. Fresh copies and adopted up-to-date
    // dirs get the kit hash; local-modified/outdated skips keep their
    // existing lock record so overwrite protection persists across runs.
    if (p.action === 'copy' || p.status === 'applied') {
      const hash = contentHash(path.join(kitRoot, p.source));
      if (hash) {
        const previous = existing.entries.find((e) => e.dest === p.dest && e.type === p.type);
        // Re-installing an unchanged resource must not rewrite the lockfile, so the
        // original timestamp survives and a repeated `intec setup` touches nothing.
        const installedAt = previous && previous.hash === hash && previous.source === p.source
          ? previous.installedAt
          : new Date().toISOString();
        const entry: LockEntry = {
          dest: p.dest, source: p.source, type: p.type,
          hash,
          installedAt,
        };
        const i = newEntries.findIndex((e) => e.dest === p.dest && e.type === p.type);
        if (i >= 0) newEntries[i] = entry; else newEntries.push(entry);
      }
    }
    if (p.action === 'copy') {
      if (!dryRun) {
        fs.mkdirSync(path.dirname(p.destPath), { recursive: true });
        const tmp = p.destPath + '.intec-tmp';
        fs.rmSync(tmp, { recursive: true, force: true });
        fs.cpSync(path.join(kitRoot, p.source), tmp, { recursive: true, verbatimSymlinks: true });
        fs.rmSync(p.destPath, { recursive: true, force: true });
        fs.renameSync(tmp, p.destPath);
      }
      applied++;
    } else if (p.action === 'prune') {
      if (!dryRun && p.destPath) fs.rmSync(p.destPath, { recursive: true, force: true });
      pruned++;
    } else {
      skipped++;
    }
  }

  if (!dryRun) {
    const next: Lockfile = { kit: manifest.name, kitVersion: manifest.version, entries: newEntries };
    if (!sameLock(existing, next)) writeLock(adapter.lockDir(home), next);
  }
  return { applied, pruned, skipped };
}

/** Field-wise compare, so an unchanged install never rewrites the lockfile. */
function sameLock(a: Lockfile, b: Lockfile): boolean {
  if (a.kit !== b.kit || a.kitVersion !== b.kitVersion) return false;
  if (a.entries.length !== b.entries.length) return false;
  const byKey = new Map(b.entries.map((entry) => [`${entry.type}:${entry.dest}`, entry]));
  return a.entries.every((entry) => {
    const other = byKey.get(`${entry.type}:${entry.dest}`);
    return other !== undefined
      && entry.source === other.source
      && entry.hash === other.hash
      && entry.installedAt === other.installedAt;
  });
}
