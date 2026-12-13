/**
 * Orca lists every repo it knows, including eval fixtures under /tmp and the agent's own
 * `.pi` / `.omp` directories. Those are noise on the Dự án page: hidden by default, but the
 * "Hiện tất cả" toggle keeps them reachable instead of silently dropping them.
 */
export interface SuggestionLike {
  displayName: string;
  path: string;
}

export interface ProjectFilterOptions {
  /** Case-insensitive match on the display name or the path. */
  query?: string;
  /** Show the entries the default filter hides. */
  showAll?: boolean;
}

export interface ProjectFilterResult<T> {
  visible: T[];
  /** Every suggestion Orca returned, before filtering. */
  total: number;
  /** Suggestions a reviewer cannot see right now (hidden path or search miss). */
  hidden: number;
}

const HARNESS_DIRS = new Set(['.pi', '.omp']);

/**
 * True for a path that is not one of the person's projects: anything under `/tmp` (eval
 * fixtures) and any path with a `.pi` or `.omp` segment (the agent's own directories).
 */
export function isNoiseRepoPath(path: string): boolean {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  if (normalized === '/tmp' || normalized.startsWith('/tmp/')) return true;
  return normalized.split('/').some((segment) => HARNESS_DIRS.has(segment));
}

/** Filters the "Repo Orca chưa đăng ký" list; the caller keeps `total` for an honest `x / y`. */
export function filterSuggestions<T extends SuggestionLike>(
  rows: readonly T[],
  options: ProjectFilterOptions = {},
): ProjectFilterResult<T> {
  const query = (options.query ?? '').trim().toLowerCase();
  const showAll = options.showAll === true;
  const visible = rows.filter((row) => {
    if (!showAll && isNoiseRepoPath(row.path)) return false;
    if (!query) return true;
    return row.displayName.toLowerCase().includes(query) || row.path.toLowerCase().includes(query);
  });
  return { visible, total: rows.length, hidden: rows.length - visible.length };
}
