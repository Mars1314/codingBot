import type { ContextUsageInfo, CustomProvider, ModelInfo, ProjectInfo, ProviderInfo, Settings, StoredEvent, TaskRecord, ApprovalInfo } from './types';

import { tr } from './i18n';
export type { CustomProvider, ModelInfo, ProviderInfo, Settings, StoredEvent, TaskRecord };

/** 接口错误：除了给人看的 message，还带 HTTP 状态和服务端返回的其它字段（例如 code、files） */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: Record<string, unknown>,
  ) {
    super(message);
  }
  get code(): string | undefined {
    return typeof this.body.code === 'string' ? this.body.code : undefined;
  }
}

/** 建任务时项目里有没提交的改动：服务端返回 409 + code=uncommitted + files */
export function uncommittedFiles(e: unknown): string[] | null {
  if (!(e instanceof ApiError) || e.code !== 'uncommitted') return null;
  return Array.isArray(e.body.files) ? e.body.files.filter((x): x is string => typeof x === 'string') : [];
}

export async function api<T = void>(method: string, url: string, body?: unknown, opts?: { signal?: AbortSignal }): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    ...(opts?.signal ? { signal: opts.signal } : {}),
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
    const body = (data ?? {}) as { error?: string } & Record<string, unknown>;
    throw new ApiError(body.error ?? tr('请求失败（HTTP {status}）', { status: res.status }), res.status, body);
  }
  return data as T;
}

export const getSettings = () => api<Settings>('GET', '/api/settings');
export const getModels = () => api<ModelInfo[]>('GET', '/api/models');
export const getProviders = () => api<ProviderInfo[]>('GET', '/api/providers');
export const getTasks = () => api<TaskRecord[]>('GET', '/api/tasks');
export const getTask = (id: string, opts?: { signal?: AbortSignal }) =>
  api<{ task: TaskRecord; events: StoredEvent[]; pendingApprovals: ApprovalInfo[]; context: ContextUsageInfo | null }>(
    'GET',
    `/api/tasks/${id}`,
    undefined,
    opts,
  );
export const getProjects = () => api<ProjectInfo[]>('GET', '/api/projects');
