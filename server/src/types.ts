// 前后端共用的类型。前端只能 `import type`。

export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/** 打工模型的权限：每次询问 / 自动编辑（改文件不问、命令要问）/ 完全访问 */
export const PERMISSION_MODES = ['ask', 'auto-edit', 'full'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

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
  /** 新任务默认使用的权限模式（记住上一次的选择） */
  permissionMode: PermissionMode;
}

/** waiting：打工模型在等用户审批 */
export type TaskStatus = 'queued' | 'running' | 'waiting' | 'idle' | 'done' | 'error' | 'aborted';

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
  pinned: boolean;
  archived: boolean;
  /** 用户手动改过标题 */
  titleEdited: boolean;
  /** 后台完成、出错或等待审批后还没被查看 */
  unread: boolean;
  permissionMode: PermissionMode;
  /** worktree 创建时的提交，用来计算任务带来的改动 */
  baseCommit: string | null;
  mergedAt: number | null;
  mergeCommit: string | null;
}

export type Scope = 'supervisor' | 'worker';

export type ApprovalDecision = 'allow' | 'allow_task' | 'deny';

export interface ApprovalInfo {
  id: string;
  runId: string;
  tool: string;
  kind: 'edit' | 'bash' | 'other';
  summary: string;
  detail: string;
  createdAt: number;
}

export interface ContextUsageInfo {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export type UiEvent =
  | { t: 'status'; status: TaskStatus }
  | { t: 'user'; text: string }
  | { t: 'assistant_delta'; scope: Scope; runId?: string; delta: string }
  | { t: 'assistant_end'; scope: Scope; runId?: string; text: string }
  | { t: 'thinking_delta'; scope: Scope; runId?: string; delta: string }
  | { t: 'thinking_end'; scope: Scope; runId?: string; text: string; durationMs: number }
  | { t: 'tool_start'; scope: Scope; runId?: string; name: string; args: unknown }
  | { t: 'tool_end'; scope: Scope; runId?: string; name: string; isError: boolean }
  | { t: 'worker_run'; run: WorkerRun }
  | { t: 'cost'; cost: { supervisor: number; worker: number } }
  | { t: 'check'; exitCode: number | null; timedOut: boolean; durationMs: number; output: string }
  | { t: 'approval_request'; approval: ApprovalInfo }
  | { t: 'approval_resolved'; id: string; decision: ApprovalDecision; feedback?: string }
  | { t: 'compaction'; phase: 'start' | 'end'; reason: string; ok?: boolean; error?: string }
  | { t: 'context'; usage: ContextUsageInfo }
  | { t: 'memory_proposal'; id: string; text: string }
  | { t: 'memory_resolved'; id: string; accepted: boolean }
  | { t: 'merged'; commit: string; into: string }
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

export interface ProjectInfo {
  path: string;
  name: string;
  exists: boolean;
  isGit: boolean;
  branch: string | null;
  taskCount: number;
  lastActivity: number;
}

export interface ChangedFile {
  path: string;
  status: 'A' | 'M' | 'D' | 'R' | '?';
  additions: number;
  deletions: number;
}

export interface ChangesResult {
  available: boolean;
  reason?: string;
  base?: string;
  files: ChangedFile[];
  diff: string;
  truncated: boolean;
}

export interface MemoryItem {
  path: string;
  text: string;
  updatedAt: number;
}
