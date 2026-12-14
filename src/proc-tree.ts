import fs from 'node:fs';

/**
 * Reading and stopping the process tree one Orca terminal owns.
 *
 * Orca does not expose a pid for a terminal, but it exports `ORCA_TERMINAL_HANDLE` into every
 * process it starts. That environment variable is inherited by the agent and by the MCP servers
 * the agent spawns, so scanning the environ files under /proc for it names exactly the tree of that terminal
 * and never another session's — two sessions can share one worktree, and only the handle tells them
 * apart.
 */

export interface ProcDeps {
  /** Every numeric process id the kernel currently has. */
  listPids: () => number[];
  /** Raw file read; a missing or unreadable file throws and is skipped by the caller. */
  readFile: (file: string) => string;
  /** Signal one pid; a signal to a pid that just died throws and is skipped. */
  kill: (pid: number, signal: NodeJS.Signals) => void;
  /** Read the RSS line of one process, in pages; null when it is gone. */
  rssPages: (pid: number) => number | null;
}

const PAGE_SIZE = 4096;

export function defaultProcDeps(): ProcDeps {
  return {
    listPids: () => fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name)).map(Number),
    readFile: (file) => fs.readFileSync(file, 'utf-8'),
    kill: (pid, signal) => {
      process.kill(pid, signal);
    },
    rssPages: (pid) => {
      try {
        // statm: size resident shared text lib data dt (all in pages).
        const resident = Number(fs.readFileSync(procPath(pid, 'statm'), 'utf-8').split(/\s+/)[1]);
        return Number.isFinite(resident) ? resident : null;
      } catch {
        return null;
      }
    },
  };
}

function hasHandle(environ: string, handle: string): boolean {
  // The environment block is NUL-separated; an exact entry only, so a prefix never matches.
  const needle = ['ORCA_TERMINAL_HANDLE', handle].join('=');
  return environ.split('\0').includes(needle);
}

/** One absolute path under /proc, built without a template literal so no parser misreads it. */
function procPath(pid: number, leaf: string): string {
  return ['', 'proc', String(pid), leaf].join('/');
}

/** Every live process that Orca started in one terminal, the agent and its children alike. */
export function pidsForTerminal(handle: string, deps: ProcDeps = defaultProcDeps()): number[] {
  if (!handle) return [];
  const out: number[] = [];
  for (const pid of deps.listPids()) {
    try {
      if (hasHandle(deps.readFile(procPath(pid, 'environ')), handle)) out.push(pid);
    } catch {
      // The process vanished or belongs to another user; either way it is not ours to measure.
    }
  }
  return out.sort((a, b) => a - b);
}

/** Sum of the resident set of these processes; a pid that disappears is skipped. */
export function rssMbOfPids(pids: readonly number[], deps: ProcDeps = defaultProcDeps()): number {
  let pages = 0;
  for (const pid of pids) {
    const resident = deps.rssPages(pid);
    if (resident && resident > 0) pages += resident;
  }
  return Math.round((pages * PAGE_SIZE) / (1024 * 1024));
}

/** The subset of `pids` the kernel still knows; the only honest check after a close. */
export function alivePids(pids: readonly number[], deps: ProcDeps = defaultProcDeps()): number[] {
  const known = new Set(deps.listPids());
  return pids.filter((pid) => known.has(pid));
}

export interface StopTreeOptions {
  deps?: ProcDeps;
  /** Test seam: waits between the close, SIGTERM and SIGKILL. */
  sleep?: (ms: number) => void;
  /** How long the tree gets to exit by itself after Orca closed the terminal. */
  closeGraceMs?: number;
  /** How long a child may take to exit after SIGTERM before it is killed. */
  graceMs?: number;
}

export interface StopTreeResult {
  /** Pids that were alive when the check started. */
  pids: number[];
  /** Pids still alive at the very end; empty means the whole tree is gone. */
  survivors: number[];
  /** Set when a survivor needed SIGTERM, and when one needed SIGKILL. */
  escalated: boolean;
  killed: boolean;
}

/** Last resort when Orca's close leaves a child behind: wait, SIGTERM, wait, then SIGKILL. */
export function stopProcessTree(pids: readonly number[], options: StopTreeOptions = {}): StopTreeResult {
  const deps = options.deps ?? defaultProcDeps();
  const sleep = options.sleep ?? ((ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); });
  const closeGraceMs = options.closeGraceMs ?? 2_000;
  const graceMs = options.graceMs ?? 10_000;
  const tree = [...new Set(pids)].filter((pid) => pid > 1);
  let alive = alivePids(tree, deps);
  let escalated = false;
  let killed = false;
  if (alive.length === 0) return { pids: tree, survivors: [], escalated, killed };
  // The terminal was just closed; give the agent a moment to exit on its own before any signal.
  if (closeGraceMs > 0) sleep(closeGraceMs);
  alive = alivePids(tree, deps);
  if (alive.length === 0) return { pids: tree, survivors: [], escalated, killed };
  for (const pid of alive) {
    try {
      deps.kill(pid, 'SIGTERM');
    } catch {
      // Already gone between the scan and the signal.
    }
  }
  escalated = true;
  sleep(graceMs);
  alive = alivePids(tree, deps);
  if (alive.length > 0) {
    for (const pid of alive) {
      try {
        deps.kill(pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
    killed = true;
    sleep(0);
    alive = alivePids(tree, deps);
  }
  return { pids: tree, survivors: alive, escalated, killed };
}
