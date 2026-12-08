import fs from 'node:fs';
import path from 'node:path';
import type { AgentId, KitManifest, ManifestResource, PiPackageEntry, ResourceType } from './types.js';
import { ALL_AGENTS } from './agents.js';

const TYPES: ResourceType[] = ['skill', 'agent', 'rule', 'extension'];


interface RawResource {
  type: ResourceType;
  path: string;
  targets?: AgentId[];
  installAs?: string;
}

function parseResource(value: unknown, i: number): ManifestResource {
  if (!value || typeof value !== 'object') {
    throw new Error(`resources[${i}]: must be an object`);
  }
  const r = value as Record<string, unknown>;
  if (typeof r.type !== 'string' || !TYPES.includes(r.type as ResourceType)) {
    throw new Error(`resources[${i}]: bad type "${String(r.type)}"`);
  }
  if (typeof r.path !== 'string' || !r.path) {
    throw new Error(`resources[${i}]: path required`);
  }
  let targets: AgentId[] | undefined;
  if (r.targets !== undefined) {
    if (!Array.isArray(r.targets)) throw new Error(`resources[${i}]: targets must be an array`);
    for (const t of r.targets) {
      if (typeof t !== 'string' || !ALL_AGENTS.includes(t as AgentId)) {
        throw new Error(`resources[${i}] (${r.path}): unknown target "${String(t)}"`);
      }
    }
    targets = r.targets as AgentId[];
  }
  const out: RawResource = { type: r.type as ResourceType, path: r.path };
  if (targets) out.targets = targets;
  if (typeof r.installAs === 'string' && r.installAs) out.installAs = r.installAs;
  return out;
}

/** String form is kept as written; only the object form is validated key by key. */
function parsePackage(value: unknown, i: number): PiPackageEntry {
  if (typeof value === 'string') {
    if (!value.trim()) throw new Error(`piPackages[${i}]: source must be a non-empty string`);
    return value;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`piPackages[${i}]: must be a string or an object`);
  }
  const p = value as Record<string, unknown>;
  for (const key of Object.keys(p)) {
    if (key !== 'source' && key !== 'extensions') {
      throw new Error(`piPackages[${i}]: unknown key "${key}"`);
    }
  }
  if (typeof p.source !== 'string' || !p.source.trim()) {
    throw new Error(`piPackages[${i}]: source required`);
  }
  const out: { source: string; extensions?: string[] } = { source: p.source };
  if (p.extensions !== undefined) {
    if (!Array.isArray(p.extensions)) {
      throw new Error(`piPackages[${i}] (${p.source}): extensions must be an array`);
    }
    for (const name of p.extensions) {
      if (typeof name !== 'string' || !name) {
        throw new Error(`piPackages[${i}] (${p.source}): extensions must be non-empty strings`);
      }
    }
    out.extensions = p.extensions as string[];
  }
  return out;
}

export function loadManifest(kitRoot: string): KitManifest {
  const file = path.join(kitRoot, 'kit.manifest.json');
  const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf-8'));
  if (!raw || typeof raw !== 'object') throw new Error('kit.manifest.json: must be an object');
  const o = raw as Record<string, unknown>;
  if (typeof o.name !== 'string' || typeof o.version !== 'string') {
    throw new Error('kit.manifest.json: name and version are required strings');
  }
  const list = Array.isArray(o.resources) ? o.resources : [];
  if (o.piPackages !== undefined && !Array.isArray(o.piPackages)) {
    throw new Error('kit.manifest.json: piPackages must be an array');
  }
  const manifest: KitManifest = {
    name: o.name,
    version: o.version,
    resources: list.map((r, i) => parseResource(r, i)),
  };
  const packages = Array.isArray(o.piPackages) ? o.piPackages : [];
  const parsed = packages.map((p, i) => parsePackage(p, i));
  if (parsed.length) manifest.piPackages = parsed;
  return manifest;
}

export function saveManifest(kitRoot: string, m: KitManifest): void {
  const file = path.join(kitRoot, 'kit.manifest.json');
  fs.writeFileSync(file, JSON.stringify(m, null, 2) + '\n');
}

export function destName(r: ManifestResource): string {
  return r.installAs ?? path.basename(r.path.replace(/\/+$/, ''));
}

