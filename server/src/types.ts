// 前后端共用的类型。前端只能 `import type`。

export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/** 打工模型的权限：每次询问 / 自动编辑（改文件不问、命令要问）/ 完全访问 */
export const PERMISSION_MODES = ['ask', 'auto-edit', 'full'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

/**
 * 干活模式：
 * - crew（带队）：班头出方案、写工单、派工，工人动手，班头按 diff 验收。适合大活、可并行的活。
 * - solo（单干）：班头自己带全工具一口气做完，不再派工。适合小活、一处改动。
 * 两种模式都保留验收闸门——那是检查质量，跟分工无关。
 */
export const TASK_MODES = ['crew', 'solo'] as const;
export type TaskMode = (typeof TASK_MODES)[number];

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
  /**
   * 该模型能接收的输入类型。缺省按只能输入文字。
   * 由用户在设置页勾选「支持看图」决定，模型或中转站不支持时请求会报错。
   */
  input?: ('text' | 'image')[];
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
  /** 带队模式下，同一个任务同时执行的工单上限。 */
  maxParallelWorkers?: number;
  /** 全部任务共用的工人名额，不含班头。 */
  maxTotalWorkers?: number;
  checkCommand: string | null;
  checkTimeoutSec: number;
  customProviders: CustomProvider[];
  /** 新任务默认使用的权限模式（记住上一次的选择） */
  permissionMode: PermissionMode;
  /** 新任务默认使用的干活模式（记住上一次的选择）：带队 / 单干。老设置里没有，缺省按带队。 */
  mode?: TaskMode;
  /**
   * 主模型调用失败时，是否自动用打工模型顶替重跑这一轮。缺省开启（老设置没有这个字段）。
   * 顶替会把整段对话和项目内容发给打工模型所在的供应商。
   */
  failover?: boolean;
  /** 模型请求走的网络代理。缺省跟随系统（老设置没有这个字段）。 */
  proxy?: ProxySettings;
  /** 界面语言：按钮、菜单、提示文字和程序生成的提示都按它显示。缺省英文（老设置没有这个字段）。模型写的内容不翻译。 */
  language?: UiLanguage;
  /** 主动帮忙：看用户在做什么、回来时主动提建议。缺省关（老设置里没有这个字段） */
  proactive?: ProactiveSettings;
  /** 操控电脑（Windows 桌面版）：班头和工人能操作这台电脑上的桌面软件。缺省关 */
  computerUse?: ComputerUseSettings;
  /** 外观：主题和字体。老设置里没有这个字段，缺省跟随系统、默认字体和字号 */
  appearance?: AppearanceSettings;
}

/** 主题：跟随系统 / 亮色 / 深色 */
export const THEME_MODES = ['system', 'light', 'dark'] as const;
export type ThemeMode = (typeof THEME_MODES)[number];

/** 外观设置：主题、界面字体、代码字体、界面字号、代码字号 */
export interface AppearanceSettings {
  theme: ThemeMode;
  /** 界面字体族，空串 = 默认（system-ui 栈） */
  fontUi: string;
  /** 代码字体族，空串 = 默认（ui-monospace / Consolas 栈） */
  fontMono: string;
  /** 界面字号 px，12–18，缺省 14 */
  fontUiSize: number;
  /** 代码字号 px，10–18，缺省 12.5 */
  fontMonoSize: number;
}

/**
 * 主动帮忙的开关和节奏。watch 是总开关：关着时不截屏、不读窗口标题、用户回来时不提建议（定时任务照常跑）。
 * screenshot：开着 watch 时附上屏幕截图（发给模型服务商）；awayMinutes：多久没碰鼠标键盘算离开；quietMinutes：两次主动建议至少隔多久。
 */
export interface ComputerUseSettings {
  enabled: boolean;
}
export interface ProactiveSettings {
  watch: boolean;
  screenshot: boolean;
  awayMinutes: number;
  quietMinutes: number;
}

/** 定时任务多久做一次：每天几点前、每周几几点前、每隔几小时、某个时间前做一次。时间按本机时区。 */
export type JobSchedule =
  | { kind: 'daily'; time: string }
  | { kind: 'weekly'; days: number[]; time: string }
  | { kind: 'interval'; hours: number }
  | { kind: 'once'; at: number };

/** 这些事发生时想起定时任务、看看要不要做：git=项目有新提交或改动，task=这个项目里有任务做完或出错，back=用户回到电脑前，wake=开机、码班启动、电脑睡醒 */
export const JOB_EVENT_KINDS = ['git', 'task', 'back', 'wake'] as const;
export type JobEventKind = (typeof JOB_EVENT_KINDS)[number];

/** 看一眼之后的判断：run 现在做；later 过会儿再看；skip 这一次不用做；ask 要用户拿主意 */
export type JobDecision = 'run' | 'later' | 'skip' | 'ask';

/** 用户（或班头提议、用户确认）要建的定时任务 */
export interface JobDraft {
  title: string;
  /** 每次要做什么（执行时原样交给码班） */
  instructions: string;
  schedule: JobSchedule;
  /** 最早能提前多少分钟开始做 */
  leadMinutes: number;
  events: JobEventKind[];
}

export interface JobCheck {
  at: number;
  /** 为什么看：到时间了、项目有新提交、用户回来了…… */
  trigger: string;
  decision: JobDecision;
  reason: string;
  nextCheckAt?: number;
}

export interface JobRecord extends JobDraft {
  id: string;
  projectPath: string;
  enabled: boolean;
  /** 执行用的会话：第一次执行时建，之后每次都在这个会话里接着做 */
  taskId: string | null;
  createdAt: number;
  updatedAt: number;
  /** 这一次最晚什么时候要好；null = 没有下一次了（一次性的做完了） */
  dueAt: number | null;
  /** 下次什么时候再看（模型自己定，越临近最晚时间看得越勤） */
  nextCheckAt: number | null;
  /** 已经做完（或判定不用做）的那一次的 dueAt */
  doneDueAt: number | null;
  /** waiting：等着；running：在做；asking：等用户拿主意 */
  state: 'waiting' | 'running' | 'asking';
  question?: string;
  lastRun: { at: number; dueAt: number | null; status: 'running' | 'done' | 'error' | 'skipped'; summary: string } | null;
  /** 最近几次看一眼的判断（新的在后） */
  checks: JobCheck[];
}

/** 主动建议被接受时做什么 */
export type SuggestionAction =
  | { kind: 'none' }
  | { kind: 'new_task'; projectPath: string; prompt: string }
  | { kind: 'open_task'; taskId: string }
  | { kind: 'run_job'; jobId: string };

export interface Suggestion {
  id: string;
  /** 去重用：用户点了「不用」的，同一个 key 一段时间内不再提 */
  key: string;
  title: string;
  detail: string;
  action: SuggestionAction;
  createdAt: number;
  /** 从哪来：用户回来时看了一眼、定时任务要用户拿主意 */
  source: 'back' | 'job';
}
/** 界面语言 */
export const UI_LANGUAGES = ['en', 'zh'] as const;
export type UiLanguage = (typeof UI_LANGUAGES)[number];

/**
 * system：跟随系统（环境变量 HTTPS_PROXY / HTTP_PROXY，桌面版取系统代理，Windows 读 Internet 设置）
 * none：一律直连；custom：用 url 指定的 http(s) 代理
 */
export const PROXY_MODES = ['system', 'none', 'custom'] as const;
export type ProxyMode = (typeof PROXY_MODES)[number];
export interface ProxySettings {
  mode: ProxyMode;
  url: string | null;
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
  /** 工单声明的写入范围，和工具实际改动分开记录 */
  files?: string[];
  /** 同批次的前置工单编号，从 1 开始 */
  dependsOn?: number[];
  /** 排队不占用并发名额，保留 running 以兼容老客户端 */
  waitingFor?: 'capacity' | 'dependency' | 'files';
  /** 批次 id：同一批用 dispatch_batch 派出的工单共用同一个值，界面据此分组 */
  batchId?: string;
  /** 批次内序号，从 0 开始 */
  batchIndex?: number;
  /** 这张工单属于任务清单的第几步（从 1 开始），班头派工时填；用来让清单跟着真实进度走 */
  step?: number;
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
  /** 干活模式：带队（班头派工）或单干（班头自己做）。老任务没有，缺省按带队。 */
  mode?: TaskMode;
  /** 实时进度快照：让「继续」真的接着干，而不是让模型自己回忆 */
  progress?: TaskProgress;
  mergedAt: number | null;
  mergeCommit: string | null;
}

/**
 * 实时进度快照。每次工具调用 / 工单状态变化就落盘一次，进程被杀也丢不掉。
 * 点「继续」时程序把这份快照拼成接力简报喂给模型——不是把「继续」两个字丢给它自己猜。
 */
export interface TaskProgress {
  /** 现在卡在哪张工单上（没有工单时为 null） */
  orderTitle: string | null;
  runId: string | null;
  /** 最近一次工具调用，例如 "edit web/src/a.tsx" */
  lastTool: string | null;
  /** 它返回了什么（截断）：中断时这是最有用的线索 */
  lastToolSummary: string | null;
  lastToolAt: number | null;
  /** 上次中断的时间与原因（用户中止 / 进程被杀 / 上游断开） */
  interruptedAt: number | null;
  interruptedReason: string | null;
  /** 计划里还没做完的步骤 */
  openSteps: string[];
  updatedAt: number;
}

export type Scope = 'supervisor' | 'worker';

/** 浏览器面板操作记录的种类（与桌面版 sessionBrowser.ts 的 SessionBrowserEventKind 对齐） */
export const BROWSER_ACTION_KINDS = [
  'open',
  'loaded',
  'error',
  'navigate',
  'closed',
  'tab',
  'snapshot',
  'click',
  'type',
  'select',
  'press',
  'scroll',
  'wait',
  'screenshot',
  'back',
  'forward',
  'reload',
  /** 给网页的上传控件选了文件或文件夹 */
  'upload',
  /** 用户点了「我来接手」或「交还」 */
  'takeover',
] as const;
export type BrowserActionKind = (typeof BROWSER_ACTION_KINDS)[number];

/** 附件的元数据。事件里只存这些，不存文件字节。 */
export interface AttachmentMeta {
  id: string;
  name: string;
  mime: string;
  size: number;
  /** image：图片（可给支持看图的模型）；text：文本/代码，可内联给模型；binary：只存和给路径 */
  kind: 'image' | 'text' | 'binary';
}

/** 一条变更记录：某个工单做完时，这次改了哪些文件。只存摘要，不存 diff。 */
export interface ChangeRecord {
  ts: number;
  runId: string | null;
  title: string;
  files: number;
  additions: number;
  deletions: number;
  /** 改动文件路径（最多 20 条） */
  paths: string[];
}

export type ApprovalDecision = 'allow' | 'allow_task' | 'deny';

export interface ApprovalInfo {
  id: string;
  runId: string;
  tool: string;
  /** confirm：操控电脑时撤不回的一步（发送、删除、付款），每次都要用户点 */
  kind: 'edit' | 'bash' | 'other' | 'confirm';
  summary: string;
  detail: string;
  createdAt: number;
}

export interface ContextUsageInfo {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

/** 页面质量审计发现的一个问题（由内置浏览器的结构化检查产出，不是模型主观判断） */
export interface AuditIssue {
  /** 问题类型：h-overflow / out-of-view / tiny-target / overlap / image-broken / blank / console-error */
  kind: string;
  /** 人话描述，例如「点击区 18×18，小于 24px」 */
  detail: string;
  /** 出问题的元素选择器（尽力而为） */
  selector?: string;
  /** error：必修，有一条就判不通过；warn：建议核对（推测规则，常有误报，不挡收工）。老记录没有这个字段 */
  level?: 'error' | 'warn';
}

export interface AuditCounts {
  elements: number;
  clickable: number;
  textLen: number;
  viewport: number;
}

export type UiEvent =
  | { t: 'status'; status: TaskStatus }
  | { t: 'user'; text: string; attachments?: AttachmentMeta[] }
  | { t: 'assistant_delta'; scope: Scope; runId?: string; delta: string }
  | { t: 'assistant_end'; scope: Scope; runId?: string; text: string }
  | { t: 'thinking_delta'; scope: Scope; runId?: string; delta: string }
  | { t: 'thinking_end'; scope: Scope; runId?: string; text: string; durationMs: number }
  | { t: 'tool_start'; scope: Scope; runId?: string; toolCallId?: string; name: string; args: unknown }
  | { t: 'tool_end'; scope: Scope; runId?: string; toolCallId?: string; name: string; isError: boolean; preview?: string; durationMs?: number }
  | {
      t: 'retry';
      scope: Scope;
      runId?: string;
      phase: 'wait' | 'recovered' | 'gave_up';
      attempt: number;
      maxAttempts?: number;
      delayMs?: number;
      /** 毫秒时间戳，界面用它做倒计时 */
      retryAt?: number;
      /** 给人看的短句，如「网络连接中断」 */
      reason: string;
      /** 原始错误，折叠显示 */
      detail?: string;
    }
  | { t: 'plan'; items: PlanItem[] }
  | { t: 'worker_run'; run: WorkerRun }
  /** 一批并行派出的工单：开始时 status=running，全部结束后 status=done。runIds 按顺序保存整批的 runId */
  | { t: 'worker_batch'; batchId: string; title: string; runIds: string[]; status: 'running' | 'done' }
  | { t: 'cost'; cost: { supervisor: number; worker: number } }
  | { t: 'check'; exitCode: number | null; timedOut: boolean; durationMs: number; output: string }
  /** 班头想跑检查，但这个项目没配检查命令。suggested 是按项目文件猜的建议命令，只是建议，不会自动执行 */
  | { t: 'check_missing'; projectPath: string; suggested: string | null }
  /** 内置浏览器截图：url/title 给人看，attachment 是存好的图片 */
  | { t: 'browser_shot'; scope: Scope; runId?: string; url: string; title: string; attachment: AttachmentMeta; text?: string }
  | {
      t: 'browser_action';
      scope: Scope;
      runId?: string;
      /** 浏览器面板操作记录里的一步：打开 / 加载完成 / 点击 / 输入 / 标签页开关等 */
      kind: BrowserActionKind;
      detail: string;
      url: string;
      title?: string;
      /** agent：班头或工人做的；user：用户在面板里做的 */
      sender?: 'agent' | 'user';
      /** 显示用的操作者名字：班头 / 工人·标题 / 你 */
      actor?: string;
      tabId?: string;
      ok?: boolean;
      /** 模型说的这一步要达到什么（browser 工具的 intent 参数），操作记录优先显示它 */
      intent?: string;
    }
  /** 页面质量审计：结构化问题清单，主模型据此判定能不能收工 */
  | {
      t: 'audit';
      scope: Scope;
      runId?: string;
      url: string;
      title?: string;
      ok: boolean;
      issues: AuditIssue[];
      counts?: AuditCounts;
      consoleErrors?: number;
    }
  /** 主模型挂了，自动换成另一个模型顶上继续做 */
  | { t: 'failover'; from: string; to: string; reason: string; ok: boolean }
  /**
   * 主模型的交付审查结论（review_delivery）。
   * 不只判「做没做」，还判「该不该这么做」：每项交付物的位置/比例/顺序对不对、方案本身合不合理。
   * verdict=skipped 表示派过工但程序没等到审查就收工了——如实告诉用户，不假装审过。
   */
  | {
      t: 'review';
      scope: Scope;
      verdict: 'pass' | 'rework' | 'skipped';
      demand?: string;
      items?: { name: string; where: string; ok: boolean; note?: string }[];
      placement?: string;
      rationale?: string;
      extras?: string;
      rework?: string;
      message?: string;
    }
  /** 面向用户的人话诊断（含已自动尝试的动作和用户可做的事） */
  | { t: 'diagnosis'; title: string; detail: string; actions: string[]; advice: string[] }
  | { t: 'approval_request'; approval: ApprovalInfo }
  | { t: 'approval_resolved'; id: string; decision: ApprovalDecision; feedback?: string }
  | { t: 'compaction'; phase: 'start' | 'end'; reason: string; ok?: boolean; error?: string }
  /** 班头上下文瘦身：清掉了几条能重新取到的旧内容（旧的读文件结果、旧派工结果里的 diff），对话和汇报不动 */
  | { t: 'context_trim'; count: number; savedTokens: number; before: number; contextWindow: number }
  | { t: 'context'; usage: ContextUsageInfo }
  | { t: 'memory_proposal'; id: string; text: string }
  | { t: 'memory_resolved'; id: string; accepted: boolean }
  /** 班头提议建一个定时任务，等用户确认 */
  | { t: 'job_proposal'; id: string; job: JobDraft }
  | { t: 'job_resolved'; id: string; accepted: boolean; jobId?: string }
  /** 多任务改同一文件时的协调记录：等待、拦下、要求重读、跨 worktree 重叠提示 */
  | { t: 'file_coord'; kind: 'wait' | 'acquired' | 'blocked' | 'stale' | 'overlap' | 'busy-read' | 'takeover'; file: string; otherTaskId: string; otherTitle: string; text: string }
  | { t: 'merged'; commit: string; into: string }
  | { t: 'error'; message: string };

/** 落盘和推送的事件外壳 */
export interface StoredEvent {
  taskId: string;
  seq: number;
  ts: number;
  event: UiEvent;
}

export const PLAN_STATUSES = ['pending', 'in_progress', 'done'] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];

/** 主模型维护的任务清单里的一项。update_plan 每次整体替换。 */
export interface PlanItem {
  text: string;
  status: PlanStatus;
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
  /**
   * 该模型能接收的输入类型。界面据此决定能不能贴图。
   * 服务端 `listModels()` 总会填这个字段；类型上留成可选，是为了让网页端已有的
   * 假数据和旧响应不至于直接报类型错，读取时按 `m.input ?? ['text']` 处理。
   */
  input?: ('text' | 'image')[];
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
  /** 这个项目自己的检查命令；null 表示没配，用设置里的全局默认值 */
  checkCommand: string | null;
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
  /** 变更记录：每个工单做完追加一条（接口返回时才带） */
  history?: ChangeRecord[];
}

export interface MemoryItem {
  path: string;
  text: string;
  updatedAt: number;
}
