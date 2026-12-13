export type ViewPage = 'overview' | 'todos' | 'queue' | 'capacity' | 'projects' | 'settings';
export type TodoMode = 'table' | 'kanban';
export type TodoFilter = 'all' | 'running' | 'approve' | 'problem' | 'closed';
export type TodoSort = 'id' | 'updated' | 'status';
export type SortDir = 'asc' | 'desc';

export interface UrlState {
  view: ViewPage;
  mode: TodoMode;
  todo: number | null;
  filter: TodoFilter;
  project: string;
  q: string;
  sort: TodoSort;
  dir: SortDir;
}

export const DEFAULT_SORT: TodoSort = 'id';
export const DEFAULT_DIR: SortDir = 'desc';

const VALID_VIEWS = new Set<ViewPage>(['overview', 'todos', 'queue', 'capacity', 'projects', 'settings']);
const VALID_MODES = new Set<TodoMode>(['table', 'kanban']);
const VALID_FILTERS = new Set<TodoFilter>(['all', 'running', 'approve', 'problem', 'closed']);
const VALID_SORTS = new Set<TodoSort>(['id', 'updated', 'status']);
const VALID_DIRS = new Set<SortDir>(['asc', 'desc']);

export function readUrlState(search = window.location.search): UrlState {
  const params = new URLSearchParams(search);
  const rawView = params.get('view');
  const rawMode = params.get('mode') as TodoMode | null;
  const rawFilter = params.get('filter') as TodoFilter | null;
  const rawSort = params.get('sort') as TodoSort | null;
  const rawDir = params.get('dir') as SortDir | null;
  const rawTodo = params.get('todo');
  const todoNum = rawTodo ? Number(rawTodo) : NaN;
  const view: ViewPage = rawView === 'kanban'
    ? 'todos'
    : (rawView && VALID_VIEWS.has(rawView as ViewPage) ? (rawView as ViewPage) : 'overview');
  const mode: TodoMode = rawView === 'kanban'
    ? 'kanban'
    : (rawMode && VALID_MODES.has(rawMode) ? rawMode : 'table');
  return {
    view,
    mode,
    todo: Number.isInteger(todoNum) && todoNum > 0 ? todoNum : null,
    filter: rawFilter && VALID_FILTERS.has(rawFilter) ? rawFilter : 'all',
    project: params.get('project') ?? '',
    q: params.get('q') ?? '',
    sort: rawSort && VALID_SORTS.has(rawSort) ? rawSort : DEFAULT_SORT,
    dir: rawDir && VALID_DIRS.has(rawDir) ? rawDir : DEFAULT_DIR,
  };
}

/** Defaults stay out of the URL, so the address bar only shows what the user changed. */
export function buildUrlSearch(current: UrlState, patch: Partial<UrlState> = {}): string {
  const next = { ...current, ...patch };
  const params = new URLSearchParams();
  if (next.view === 'todos' && next.mode === 'kanban') {
    params.set('view', 'kanban');
  } else if (next.view !== 'overview') {
    params.set('view', next.view);
  }
  if (next.todo !== null) params.set('todo', String(next.todo));
  if (next.filter !== 'all') params.set('filter', next.filter);
  if (next.project) params.set('project', next.project);
  if (next.q) params.set('q', next.q);
  if (next.sort !== DEFAULT_SORT) params.set('sort', next.sort);
  if (next.dir !== DEFAULT_DIR) params.set('dir', next.dir);
  const search = params.toString();
  return search ? `?${search}` : '';
}

export function writeUrlState(patch: Partial<UrlState>, replace = false): void {
  const url = new URL(window.location.href);
  url.search = buildUrlSearch(readUrlState(url.search), patch);
  if (url.toString() === window.location.href) return;
  if (replace) window.history.replaceState(null, '', url);
  else window.history.pushState(null, '', url);
}
