import fs from 'node:fs';
import path from 'node:path';
import type { AgentAdapter, AgentId, ResourceType } from './types.js';
import { expandHome } from './paths.js';

/** Per-harness layout table. `null` = resource type not installed there. */
interface Layout {
  root: string; // harness root relative to home
  dirs: Record<ResourceType, string | null>; // relative to root
}

const LAYOUTS: Record<AgentId, Layout> = {
  pi: {
    root: '.pi/agent',
    dirs: { skill: 'skills', agent: 'agents', rule: 'rules', extension: 'extensions' },
  },
  omp: {
    root: '.omp/agent',
    dirs: { skill: 'skills', agent: 'agents', rule: 'rules', extension: 'extensions' },
  },
  codex: {
    root: '.codex',
    // user skills live beside .system/; codex sub-agents are TOML config-registered
    // (not droppable files) and prompts are unsupported for now.
    dirs: { skill: 'skills', agent: null, rule: null, extension: null },
  },
  claude: {
    root: '.claude',
    dirs: { skill: 'skills', agent: 'agents', rule: null, extension: null },
  },
};

/** Optional per-machine overrides from intec.config.json. */
export interface AgentOverride {
  enabled?: boolean;
  dirs?: Partial<Record<ResourceType, string>>;
}

export function makeAdapter(
  id: AgentId,
  overrides: AgentOverride = {},
): AgentAdapter {
  const layout = LAYOUTS[id];
  return {
    id,
    detect(home) {
      if (overrides.enabled === false) return false;
      return fs.existsSync(path.join(home, layout.root));
    },
    targetDir(type, home) {
      const rel = overrides.dirs?.[type] ?? layout.dirs[type];
      if (!rel) return null;
      return expandHome(path.join(home, layout.root, rel), home);
    },
    lockDir(home) {
      return path.join(home, layout.root);
    },
  };
}

export const ALL_AGENTS: AgentId[] = ['pi', 'omp', 'codex', 'claude'];

export function adapters(overrides: Partial<Record<AgentId, AgentOverride>> = {}): AgentAdapter[] {
  return ALL_AGENTS.map((id) => makeAdapter(id, overrides[id]));
}
