import type {
  CapacityPayload,
  ModelCache,
  QueuePauseResponse,
  QueuePayload,
  SkillCatalogue,
  Snapshot,
  TodoPreviewAccessResponse,
  TodoPreviewLogResponse,
  TodoPriorityResponse,
  TodosPayload,
} from './types';

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** The session lives in an HttpOnly cookie, so the browser sends it and the app never sees it. */
function handleUnauthorized(response: Response): void {
  if (response.status !== 401) return;
  // A lost or revoked session is a login problem, not an app error.
  window.location.assign('/login');
}

function extractApiError(
  body: unknown,
  fallbackText: string,
): { message: string; code?: string; details?: Record<string, unknown> } {
  if (body && typeof body === 'object' && 'error' in body) {
    const err = (body as { error: unknown }).error;
    if (typeof err === 'string') return { message: err };
    if (err && typeof err === 'object') {
      const obj = err as { code?: unknown; message?: unknown; details?: unknown };
      const message = typeof obj.message === 'string' && obj.message.length > 0 ? obj.message : fallbackText;
      const code = typeof obj.code === 'string' ? obj.code : undefined;
      const details =
        obj.details && typeof obj.details === 'object' && !Array.isArray(obj.details)
          ? (obj.details as Record<string, unknown>)
          : undefined;
      return { message, code, details };
    }
  }
  return { message: fallbackText };
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const url = new URL(path, window.location.origin);
  // Origin is set by the browser; the server rejects a foreign one on POST.
  const response = await fetch(url, {
    ...init,
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  handleUnauthorized(response);
  const text = await response.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      if (response.ok) throw new ApiError('Phản hồi JSON không hợp lệ', response.status);
    }
  }
  if (!response.ok) {
    const parsed = extractApiError(body, text);
    throw new ApiError(parsed.message || `HTTP ${response.status}`, response.status, parsed.code, parsed.details);
  }
  return body as T;
}

async function requestText(path: string): Promise<string> {
  const url = new URL(path, window.location.origin);
  const response = await fetch(url, { credentials: 'same-origin' });
  handleUnauthorized(response);
  const text = await response.text();
  if (!response.ok) throw new ApiError(text || `HTTP ${response.status}`, response.status);
  return text;
}

export function fetchPreviewAccess(todoId: number): Promise<TodoPreviewAccessResponse> {
  return request<TodoPreviewAccessResponse>(`/api/todos/${todoId}/preview-access`, {
    method: 'POST',
    body: '{}',
  });
}

export function fetchPreviewLog(todoId: number, round?: number): Promise<TodoPreviewLogResponse> {
  const query = round === undefined ? '' : `?round=${encodeURIComponent(String(round))}`;
  return request<TodoPreviewLogResponse>(`/api/todos/${todoId}/preview-log${query}`);
}

export function fetchQueue(): Promise<QueuePayload> {
  return request<QueuePayload>('/api/queue');
}

export function fetchCapacity(): Promise<CapacityPayload> {
  return request<CapacityPayload>('/api/capacity');
}

export function fetchTodos(): Promise<TodosPayload> {
  return request<TodosPayload>('/api/todos');
}

export function pauseQueue(project?: string): Promise<QueuePauseResponse> {
  return request<QueuePauseResponse>('/api/queue/pause', {
    method: 'POST',
    body: JSON.stringify(project ? { project, actor: 'dashboard' } : { actor: 'dashboard' }),
  });
}

export function resumeQueue(project?: string): Promise<QueuePauseResponse> {
  return request<QueuePauseResponse>('/api/queue/resume', {
    method: 'POST',
    body: JSON.stringify(project ? { project, actor: 'dashboard' } : { actor: 'dashboard' }),
  });
}

export function setTodoPriority(todoId: number, priority: number): Promise<TodoPriorityResponse> {
  return request<TodoPriorityResponse>(`/api/todos/${todoId}/priority`, {
    method: 'POST',
    body: JSON.stringify({ priority, actor: 'dashboard' }),
  });
}

export interface TodoCloseResponse {
  ok: true;
  item: unknown;
  unlocked: { id: number; name: string }[];
  removed: string[];
  closed: { path: string; branchDeleteOutcome: string | null }[];
}

export const api = {
  state: () => request<Snapshot>('/api/state'),
  stateMarkdown: () => requestText('/api/state.md'),
  models: (refresh = false) => request<ModelCache>(`/api/models${refresh ? '?refresh=1' : ''}`),
  /** Skills pi would load for `project` (the first registered project when absent). */
  skills: (opts: { project?: string; refresh?: boolean } = {}) => {
    const params = new URLSearchParams();
    if (opts.project) params.set('project', opts.project);
    if (opts.refresh) params.set('refresh', '1');
    const query = params.toString();
    return request<SkillCatalogue>(`/api/skills${query ? `?${query}` : ''}`);
  },
  approve: (id: number) => request<{ ok: true; item: unknown; unlocked: { id: number; name: string }[] }>(`/api/todos/${id}/approve`, { method: 'POST', body: '{}' }),
  cancel: (id: number) => request<{ ok: true; item: unknown }>(`/api/todos/${id}/cancel`, { method: 'POST', body: '{}' }),
  close: (id: number, opts: { force?: boolean; keepBranch?: boolean } = {}) =>
    request<TodoCloseResponse>(`/api/todos/${id}/close`, {
      method: 'POST',
      body: JSON.stringify({ force: opts.force === true, keepBranch: opts.keepBranch === true }),
    }),
  retry: (id: number) => request<{ ok: true; item: unknown }>(`/api/todos/${id}/retry`, { method: 'POST', body: '{}' }),
  send: (id: number, text: string) => request<{ ok: true }>(`/api/todos/${id}/send`, { method: 'POST', body: JSON.stringify({ text }) }),
  addProject: (body: Record<string, unknown>) => request<{ ok: true; entry: { name: string } }>('/api/projects', { method: 'POST', body: JSON.stringify(body) }),
  saveProjectConfig: (body: Record<string, unknown>) => request<{ ok: true; changed?: boolean }>('/api/projects/config', { method: 'POST', body: JSON.stringify(body) }),
  removeProject: (name: string) => request<{ ok: true }>('/api/projects/remove', { method: 'POST', body: JSON.stringify({ name }) }),
  saveSettings: (body: Record<string, unknown>) => request<{ ok: true }>('/api/settings', { method: 'POST', body: JSON.stringify(body) }),
  refreshModels: () => request<ModelCache>('/api/models/refresh', { method: 'POST', body: '{}' }),
  previewAccess: fetchPreviewAccess,
  previewLog: fetchPreviewLog,
  queue: fetchQueue,
  capacity: fetchCapacity,
  todos: fetchTodos,
  pauseQueue,
  resumeQueue,
  setTodoPriority,
};

/**
 * One long-lived EventSource per tab. The caller owns the lifecycle so a resumed PWA can
 * reopen it without ever leaving two streams behind.
 */
export interface EventStream {
  /** True while the EventSource is OPEN. */
  isOpen(): boolean;
  /** Drop the current connection and open exactly one fresh one. */
  reconnect(): void;
  close(): void;
}

export function openEvents(
  onSnapshot: (snapshot: Snapshot) => void,
  onStatus: (connected: boolean) => void,
  onError?: () => void,
  onCapacity?: (payload: CapacityPayload) => void,
): EventStream {
  const url = new URL('/api/events', window.location.origin);
  let source: EventSource | null = null;
  let capacityListener: ((event: MessageEvent<string>) => void) | null = null;

  const close = (): void => {
    if (!source) return;
    if (capacityListener) {
      source.removeEventListener('capacity', capacityListener as EventListener);
      capacityListener = null;
    }
    source.onopen = null;
    source.onerror = null;
    source.onmessage = null;
    source.close();
    source = null;
  };

  const connect = (): void => {
    close();
    let next: EventSource;
    try {
      next = new EventSource(url, { withCredentials: true });
    } catch {
      onStatus(false);
      return;
    }
    source = next;
    next.onopen = () => onStatus(true);
    next.onerror = () => {
      onStatus(false);
      onError?.();
    };
    next.onmessage = (event) => {
      try {
        onSnapshot(JSON.parse(event.data) as Snapshot);
        onStatus(true);
      } catch {
        onStatus(false);
      }
    };
    if (onCapacity) {
      capacityListener = (event) => {
        try {
          onCapacity(JSON.parse(event.data) as CapacityPayload);
        } catch {
          // ignore malformed capacity payload
        }
      };
      next.addEventListener('capacity', capacityListener as EventListener);
    }
  };

  connect();
  return {
    isOpen: () => source?.readyState === EventSource.OPEN,
    reconnect: connect,
    close,
  };
}

export interface McpTokenInfo {
  id: string;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export function fetchMcpTokens(): Promise<{ tokens: McpTokenInfo[] }> {
  return request<{ tokens: McpTokenInfo[] }>('/api/mcp/tokens');
}

export function createMcpToken(label: string): Promise<{ token: string; info: McpTokenInfo }> {
  return request('/api/mcp/tokens', { method: 'POST', body: JSON.stringify({ label }) });
}

export function revokeMcpToken(id: string): Promise<{ revoked: boolean }> {
  return request('/api/mcp/tokens/revoke', { method: 'POST', body: JSON.stringify({ id }) });
}
