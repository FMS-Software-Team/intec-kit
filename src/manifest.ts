import fs from 'node:fs';
import path from 'node:path';
import type { AgentId, KitManifest, ManifestResource, ResourceType } from './types.js';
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

export function loadManifest(kitRoot: string): KitManifest {
  const file = path.join(kitRoot, 'kit.manifest.json');
  const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf-8'));
  if (!raw || typeof raw !== 'object') throw new Error('kit.manifest.json: must be an object');
  const o = raw as Record<string, unknown>;
  if (typeof o.name !== 'string' || typeof o.version !== 'string') {
    throw new Error('kit.manifest.json: name and version are required strings');
  }
  const list = Array.isArray(o.resources) ? o.resources : [];
  return {
    name: o.name,
    version: o.version,
    resources: list.map((r, i) => parseResource(r, i)),
  };
}

export function saveManifest(kitRoot: string, m: KitManifest): void {
  const file = path.join(kitRoot, 'kit.manifest.json');
  fs.writeFileSync(file, JSON.stringify(m, null, 2) + '\n');
}

export function destName(r: ManifestResource): string {
  return r.installAs ?? path.basename(r.path.replace(/\/+$/, ''));
}

