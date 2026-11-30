import fs from 'node:fs';
import path from 'node:path';
import type { AgentId, ResourceType } from './types.js';
import type { AgentOverride } from './agents.js';
import { ALL_AGENTS } from './agents.js';

export interface IntecConfig {
  agents: Partial<Record<AgentId, AgentOverride>>;
}

const TYPES: ResourceType[] = ['skill', 'agent', 'rule', 'extension'];

/**
 * A kit checkout keeps its config in intec.config.json; an installed package must not
 * be edited in place, so it reads ~/.config/intec/config.json instead.
 */
export function configPath(kitRoot: string, bundled: boolean, home: string): string {
  return bundled ? path.join(home, '.config', 'intec', 'config.json') : path.join(kitRoot, 'intec.config.json');
}

/** Absent file = defaults. */
export function loadConfig(file: string): IntecConfig {
  if (!fs.existsSync(file)) return { agents: {} };
  const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf-8'));
  if (!raw || typeof raw !== 'object') throw new Error(`${file}: must be an object`);
  const o = raw as Record<string, unknown>;
  const agentsRaw = o.agents && typeof o.agents === 'object' ? (o.agents as Record<string, unknown>) : {};
  const agents: IntecConfig['agents'] = {};
  for (const [id, v] of Object.entries(agentsRaw)) {
    if (!ALL_AGENTS.includes(id as AgentId)) {
      throw new Error(`${file}: unknown agent "${id}"`);
    }
    if (!v || typeof v !== 'object') continue;
    const ov = v as Record<string, unknown>;
    const out: AgentOverride = {};
    if (typeof ov.enabled === 'boolean') out.enabled = ov.enabled;
    if (ov.dirs && typeof ov.dirs === 'object') {
      const dirs: Partial<Record<ResourceType, string>> = {};
      for (const [t, p] of Object.entries(ov.dirs as Record<string, unknown>)) {
        if (!TYPES.includes(t as ResourceType)) {
          throw new Error(`${file}: agents.${id}.dirs has unknown type "${t}"`);
        }
        if (typeof p === 'string' && p) dirs[t as ResourceType] = p;
      }
      out.dirs = dirs;
    }
    agents[id as AgentId] = out;
  }
  return { agents };
}
