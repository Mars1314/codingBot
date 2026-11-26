import type { CustomProvider, ModelInfo, ProviderInfo, Settings, StoredEvent, TaskRecord } from '../../server/src/types';

export type { CustomProvider, ModelInfo, ProviderInfo, Settings, StoredEvent, TaskRecord };

export async function api<T = void>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* 非 JSON 响应 */
  }
  if (!res.ok) {
    const msg = (data as { error?: string } | null)?.error;
    throw new Error(msg ?? `请求失败（HTTP ${res.status}）`);
  }
  return data as T;
}

export const getSettings = () => api<Settings>('GET', '/api/settings');
export const getModels = () => api<ModelInfo[]>('GET', '/api/models');
export const getProviders = () => api<ProviderInfo[]>('GET', '/api/providers');
export const getTasks = () => api<TaskRecord[]>('GET', '/api/tasks');
export const getTask = (id: string) => api<{ task: TaskRecord; events: StoredEvent[] }>('GET', `/api/tasks/${id}`);
