export type AgentId = 'pi' | 'omp' | 'codex' | 'claude';

export type ResourceType = 'skill' | 'agent' | 'rule' | 'extension';

export interface ManifestResource {
  type: ResourceType;
  /** path relative to kit root */
  path: string;
  /** harnesses this resource applies to; default = all */
  targets?: AgentId[];
  /** rename at destination (e.g. vt-git -> local-git) */
  installAs?: string;
}

/** `pi install` source; the object form pins per-machine extension filters. */
export type PiPackageEntry = string | { source: string; extensions?: string[] };

export interface KitManifest {
  name: string;
  version: string;
  resources: ManifestResource[];
  /** pi npm packages this kit expects on a machine; only pi has a package surface. */
  piPackages?: PiPackageEntry[];
}

export interface LockEntry {
  /** destination-relative name (installAs ?? basename(path)) */
  dest: string;
  /** kit-relative source path */
  source: string;
  type: ResourceType;
  /** directory content hash at install time */
  hash: string;
  installedAt: string;
}

export interface Lockfile {
  kit: string;
  kitVersion: string;
  entries: LockEntry[];
}

export type EntryStatus =
  | 'applied'
  | 'missing'        // desired but not installed
  | 'outdated'       // installed hash != kit hash
  | 'local-modified' // installed differs from lockfile record
  | 'extra'          // in lockfile, no longer in manifest
  | 'untracked';     // present on disk, not managed

export interface AgentAdapter {
  id: AgentId;
  /** existence test for the harness root */
  detect(home: string): boolean;
  /** destination dir for a resource type; null = unsupported on this harness */
  targetDir(type: ResourceType, home: string): string | null;
  /** dir holding the lockfile */
  lockDir(home: string): string;
}
