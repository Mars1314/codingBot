// 前后端共用的类型。前端只能 `import type`。

export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export interface ModelRef {
  provider: string;
  modelId: string;
  thinkingLevel: ThinkingLevel;
}

export const CUSTOM_API_TYPES = ['openai-completions', 'anthropic-messages', 'openai-responses'] as const;
export type CustomApiType = (typeof CUSTOM_API_TYPES)[number];

export interface CustomModel {
  id: string;
  name: string;
  reasoning: boolean;
  contextWindow: number;
  maxTokens: number;
  /** 单价，美元 / 百万 token */
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** 传给 pi 的兼容配置，例如 DeepSeek 需要回传 reasoning_content 时使用。可空。 */
  compat?: Record<string, unknown>;
}

export interface CustomProvider {
  id: string;
  name: string;
  baseUrl: string;
  api: CustomApiType;
  models: CustomModel[];
}

export interface Settings {
  supervisor: ModelRef | null;
  worker: ModelRef | null;
  maxConcurrentTasks: number;
  maxWorkerRunsPerTask: number;
  checkCommand: string | null;
  checkTimeoutSec: number;
  customProviders: CustomProvider[];
}

export type TaskStatus = 'queued' | 'running' | 'idle' | 'done' | 'error' | 'aborted';

export interface WorkerRun {
  id: string;
  title: string;
  status: 'running' | 'done' | 'error' | 'aborted';
  sessionFile: string | null;
  cost: number;
  startedAt: number;
  endedAt: number | null;
  summary: string | null;
}

export interface TaskRecord {
  id: string;
  title: string;
  projectPath: string;
  workDir: string;
  isolation: 'worktree' | 'none';
  branch: string | null;
  status: TaskStatus;
  createdAt: number;
  updatedAt: number;
  /** 创建任务时的模型快照 */
  models: { supervisor: ModelRef; worker: ModelRef };
  cost: { supervisor: number; worker: number };
  supervisorSessionFile: string | null;
  workerRuns: WorkerRun[];
}

export type Scope = 'supervisor' | 'worker';

export type UiEvent =
  | { t: 'status'; status: TaskStatus }
  | { t: 'user'; text: string }
  | { t: 'assistant_delta'; scope: Scope; runId?: string; delta: string }
  | { t: 'assistant_end'; scope: Scope; runId?: string; text: string }
  | { t: 'tool_start'; scope: Scope; runId?: string; name: string; args: unknown }
  | { t: 'tool_end'; scope: Scope; runId?: string; name: string; isError: boolean }
  | { t: 'worker_run'; run: WorkerRun }
  | { t: 'cost'; cost: { supervisor: number; worker: number } }
  | { t: 'check'; exitCode: number | null; timedOut: boolean; durationMs: number; output: string }
  | { t: 'error'; message: string };

/** 落盘和推送的事件外壳 */
export interface StoredEvent {
  taskId: string;
  seq: number;
  ts: number;
  event: UiEvent;
}

export interface ModelInfo {
  provider: string;
  providerName: string;
  id: string;
  name: string;
  reasoning: boolean;
  thinkingLevels: string[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  hasAuth: boolean;
}

export interface ProviderInfo {
  id: string;
  name: string;
  hasKey: boolean;
  keyMask: string | null;
  custom: boolean;
}
