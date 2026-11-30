export type ViewPage = 'overview' | 'todos' | 'projects' | 'settings';
export type TodoFilter = 'all' | 'running' | 'approve' | 'problem' | 'closed';

export interface UrlState {
  view: ViewPage;
  todo: number | null;
  filter: TodoFilter;
  project: string;
  q: string;
}

const VALID_VIEWS = new Set<ViewPage>(['overview', 'todos', 'projects', 'settings']);
const VALID_FILTERS = new Set<TodoFilter>(['all', 'running', 'approve', 'problem', 'closed']);

export function readUrlState(search = window.location.search): UrlState {
  const params = new URLSearchParams(search);
  const rawView = params.get('view') as ViewPage | null;
  const rawFilter = params.get('filter') as TodoFilter | null;
  const rawTodo = params.get('todo');
  const todoNum = rawTodo ? Number(rawTodo) : NaN;
  return {
    view: rawView && VALID_VIEWS.has(rawView) ? rawView : 'overview',
    todo: Number.isInteger(todoNum) && todoNum > 0 ? todoNum : null,
    filter: rawFilter && VALID_FILTERS.has(rawFilter) ? rawFilter : 'all',
    project: params.get('project') ?? '',
    q: params.get('q') ?? '',
  };
}

export function writeUrlState(patch: Partial<UrlState>, replace = false): void {
  const url = new URL(window.location.href);
  const current = readUrlState(url.search);
  const next = { ...current, ...patch };

  if (next.view === 'overview') url.searchParams.delete('view');
  else url.searchParams.set('view', next.view);

  if (next.todo === null) url.searchParams.delete('todo');
  else url.searchParams.set('todo', String(next.todo));

  if (next.filter === 'all') url.searchParams.delete('filter');
  else url.searchParams.set('filter', next.filter);

  if (!next.project) url.searchParams.delete('project');
  else url.searchParams.set('project', next.project);

  if (!next.q) url.searchParams.delete('q');
  else url.searchParams.set('q', next.q);

  if (url.toString() === window.location.href) return;
  if (replace) window.history.replaceState(null, '', url);
  else window.history.pushState(null, '', url);
}
