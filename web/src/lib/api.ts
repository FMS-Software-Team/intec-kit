import type { ModelCache, Snapshot } from './types';

const token = new URLSearchParams(window.location.search).get('token') ?? '';

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const url = new URL(path, window.location.origin);
  url.searchParams.set('token', token);
  // Origin is set by the browser; the server rejects a foreign one on POST.
  const response = await fetch(url, { ...init, headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) } });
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
  url.searchParams.set('token', token);
  const response = await fetch(url);
  const text = await response.text();
  if (!response.ok) throw new ApiError(text || `HTTP ${response.status}`, response.status);
  return text;
}

export const api = {
  hasToken: token !== '',
  state: () => request<Snapshot>('/api/state'),
  stateMarkdown: () => requestText('/api/state.md'),
  models: (refresh = false) => request<ModelCache>(`/api/models${refresh ? '?refresh=1' : ''}`),
  approve: (id: number) => request<{ ok: true; item: unknown; unlocked: { id: number; name: string }[] }>(`/api/todos/${id}/approve`, { method: 'POST', body: '{}' }),
  cancel: (id: number) => request<{ ok: true; item: unknown }>(`/api/todos/${id}/cancel`, { method: 'POST', body: '{}' }),
  retry: (id: number) => request<{ ok: true; item: unknown }>(`/api/todos/${id}/retry`, { method: 'POST', body: '{}' }),
  addProject: (body: Record<string, unknown>) => request<{ ok: true; entry: { name: string } }>('/api/projects', { method: 'POST', body: JSON.stringify(body) }),
  removeProject: (name: string) => request<{ ok: true }>('/api/projects/remove', { method: 'POST', body: JSON.stringify({ name }) }),
  saveSettings: (body: Record<string, unknown>) => request<{ ok: true }>('/api/settings', { method: 'POST', body: JSON.stringify(body) }),
  refreshModels: () => request<ModelCache>('/api/models/refresh', { method: 'POST', body: '{}' }),
};

/** One long-lived EventSource per tab; the browser reconnects on its own after `retry`. */
export function openEvents(
  onSnapshot: (snapshot: Snapshot) => void,
  onStatus: (connected: boolean) => void,
): () => void {
  const url = new URL('/api/events', window.location.origin);
  url.searchParams.set('token', token);
  let source: EventSource | null = null;
  try {
    source = new EventSource(url);
  } catch {
    onStatus(false);
    return () => {};
  }
  source.onopen = () => onStatus(true);
  source.onerror = () => onStatus(false);
  source.onmessage = (event) => {
    try {
      onSnapshot(JSON.parse(event.data) as Snapshot);
      onStatus(true);
    } catch {
      onStatus(false);
    }
  };
  return () => source?.close();
}