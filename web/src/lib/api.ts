import type { CoolifyView, ModelCache, Snapshot } from './types';

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** The session lives in an HttpOnly cookie, so the browser sends it and the app never sees it. */
function handleUnauthorized(response: Response): void {
  if (response.status !== 401) return;
  // A lost or revoked session is a login problem, not an app error.
  window.location.assign('/login');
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
  const body = text ? (JSON.parse(text) as unknown) : null;
  if (!response.ok) {
    const message = body && typeof body === 'object' && 'error' in body ? String((body as { error: unknown }).error) : text;
    throw new ApiError(message || `HTTP ${response.status}`, response.status);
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

export const api = {
  state: () => request<Snapshot>('/api/state'),
  stateMarkdown: () => requestText('/api/state.md'),
  models: (refresh = false) => request<ModelCache>(`/api/models${refresh ? '?refresh=1' : ''}`),
  approve: (id: number) => request<{ ok: true; item: unknown; unlocked: { id: number; name: string }[] }>(`/api/todos/${id}/approve`, { method: 'POST', body: '{}' }),
  cancel: (id: number) => request<{ ok: true; item: unknown }>(`/api/todos/${id}/cancel`, { method: 'POST', body: '{}' }),
  retry: (id: number) => request<{ ok: true; item: unknown }>(`/api/todos/${id}/retry`, { method: 'POST', body: '{}' }),
  send: (id: number, text: string) => request<{ ok: true }>(`/api/todos/${id}/send`, { method: 'POST', body: JSON.stringify({ text }) }),
  addProject: (body: Record<string, unknown>) => request<{ ok: true; entry: { name: string } }>('/api/projects', { method: 'POST', body: JSON.stringify(body) }),
  removeProject: (name: string) => request<{ ok: true }>('/api/projects/remove', { method: 'POST', body: JSON.stringify({ name }) }),
  saveSettings: (body: Record<string, unknown>) => request<{ ok: true }>('/api/settings', { method: 'POST', body: JSON.stringify(body) }),
  refreshModels: () => request<ModelCache>('/api/models/refresh', { method: 'POST', body: '{}' }),
  coolify: () => request<CoolifyView & { ok: true }>('/api/coolify'),
  saveCoolify: (body: Record<string, unknown>) => request<CoolifyView & { ok: true }>('/api/coolify', { method: 'POST', body: JSON.stringify(body) }),
  testCoolify: () => request<{ ok: boolean; version?: string; error?: string }>('/api/coolify/test', { method: 'POST', body: '{}' }),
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
): EventStream {
  const url = new URL('/api/events', window.location.origin);
  let source: EventSource | null = null;

  const close = (): void => {
    if (!source) return;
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
  };

  connect();
  return {
    isOpen: () => source?.readyState === EventSource.OPEN,
    reconnect: connect,
    close,
  };
}
