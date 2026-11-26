# 设计文档

> 写给能力较弱的模型：照抄接口和文件路径，不要改名，不要引入本文没列出的依赖。

## 1. 技术栈（固定）

- 运行时：Node >= 22.19，TypeScript，ESM（`"type": "module"`）。
- 后端：`fastify` + `@fastify/websocket`，监听 `127.0.0.1:3737`。
- 引擎：`@earendil-works/pi-coding-agent@1.6.1`、`@earendil-works/pi-ai@1.6.1`，参数 schema 用 `typebox@1.3.27`。
- 前端：Vite + React + TypeScript + Tailwind CSS v4，不用别的状态库（用 React 自带的 `useReducer` + Context）。
- 存储：纯 JSON 文件 + JSONL，不用数据库（避免 Windows 原生模块编译问题）。
- 测试：`vitest`。pi 提供 `fauxProvider`（脚本化假模型），**测试里一律用它，不调用真实 API**。
- 不做 Electron 包装（后续再说）。

## 2. 目录结构

```
codingBot/
  package.json              # 工作区根，scripts: dev, build, test
  server/
    package.json
    src/
      index.ts              # 启动 fastify、加载设置、恢复鉴权
      paths.ts              # dataDir 计算
      storage/jsonFile.ts   # 原子读写 JSON
      storage/settingsStore.ts
      storage/secretsStore.ts
      storage/taskStore.ts
      engine/modelRuntime.ts   # 单例 ModelRuntime，应用设置，列模型
      engine/workspace.ts      # 创建/删除 worktree
      engine/taskRunner.ts     # 每个任务的主会话生命周期
      engine/dispatchWorker.ts # 工具定义
      engine/runCheck.ts       # 主模型的 run_check 工具
      engine/prompts.ts        # 主/工系统提示
      engine/scheduler.ts      # maxConcurrentTasks 排队
      api/routes.ts
      api/ws.ts
    test/*.test.ts
  web/
    package.json
    src/
      main.tsx, App.tsx, store.tsx, api.ts
      components/Sidebar.tsx, Home.tsx, Composer.tsx, ModelPicker.tsx,
                 TaskView.tsx, WorkerRunCard.tsx, SettingsDialog.tsx
      styles.css            # 主题变量
  docs/                     # 研究记录与探针
```

## 3. 数据目录

`dataDir = process.env.CODINGBOT_HOME ?? path.join(os.homedir(), '.codingbot')`

```
dataDir/
  settings.json
  secrets.json                  # { "<providerId>": "<apiKey>" }，v1 明文，文件需仅当前用户可读
  pi-agent/                     # 传给 ModelRuntime 的 agentDir（auth.json、models.json 放这里）
  tasks/<taskId>/
    task.json                   # TaskRecord
    events.jsonl                # 每行一条 UiEvent，追加写
    sessions/supervisor/        # 主会话 JSONL（SessionManager 目录）
    sessions/workers/           # 打工会话 JSONL
  worktrees/<taskId>/           # git worktree
```

写文件用"先写临时文件再 rename"的原子方式（`storage/jsonFile.ts`）。

## 4. 数据类型（`server/src/types.ts`，前后端共用，前端 `import type` 引用）

```ts
export type ThinkingLevel = 'off'|'minimal'|'low'|'medium'|'high'|'xhigh'|'max';

export interface ModelRef { provider: string; modelId: string; thinkingLevel: ThinkingLevel; }

export interface CustomProvider {
  id: string;                 // 小写字母数字和连字符，且不能与内置 provider 重名
  name: string;
  baseUrl: string;
  api: 'openai-completions' | 'anthropic-messages' | 'openai-responses';
  models: Array<{
    id: string; name: string; reasoning: boolean;
    contextWindow: number; maxTokens: number;
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number }; // USD / 百万 token
  }>;
}

export interface Settings {
  supervisor: ModelRef | null;
  worker: ModelRef | null;
  maxConcurrentTasks: number;      // 默认 3
  maxWorkerRunsPerTask: number;    // 默认 20
  checkCommand: string | null;     // 默认 null；检查命令，由 run_check 执行
  checkTimeoutSec: number;         // 默认 300，范围 5–1800
  customProviders: CustomProvider[];
}

export type TaskStatus = 'queued'|'running'|'idle'|'done'|'error'|'aborted';

export interface WorkerRun {
  id: string; title: string;
  status: 'running'|'done'|'error'|'aborted';
  sessionFile: string | null;
  cost: number; startedAt: number; endedAt: number | null;
  summary: string | null;
}

export interface TaskRecord {
  id: string; title: string;
  projectPath: string; workDir: string;
  isolation: 'worktree' | 'none';
  branch: string | null;
  status: TaskStatus;
  createdAt: number; updatedAt: number;
  models: { supervisor: ModelRef; worker: ModelRef };   // 创建时快照
  cost: { supervisor: number; worker: number };
  supervisorSessionFile: string | null;
  workerRuns: WorkerRun[];
}

export type UiEvent =
  | { t: 'status'; status: TaskStatus }
  | { t: 'user'; text: string }
  | { t: 'assistant_delta'; scope: 'supervisor'|'worker'; runId?: string; delta: string }
  | { t: 'assistant_end'; scope: 'supervisor'|'worker'; runId?: string; text: string }
  | { t: 'tool_start'; scope: 'supervisor'|'worker'; runId?: string; name: string; args: unknown }
  | { t: 'tool_end'; scope: 'supervisor'|'worker'; runId?: string; name: string; isError: boolean }
  | { t: 'worker_run'; run: WorkerRun }
  | { t: 'cost'; cost: { supervisor: number; worker: number } }
  | { t: 'check'; exitCode: number | null; timedOut: boolean; durationMs: number; output: string }
  | { t: 'error'; message: string };
// 每条事件落盘和推送时都带 { taskId, seq, ts }。
```

## 5. 引擎层

### 5.1 `engine/modelRuntime.ts`

- 单例：`getRuntime()` 返回 `ModelRuntime`，用 `ModelRuntime.create({ authPath: dataDir/pi-agent/auth.json, modelsPath: dataDir/pi-agent/models.json })` 创建。
- `applySettingsAndSecrets()`：
  1. 对 `settings.customProviders` 的每一项先 `unregisterProvider(id)`（若已存在），再 `registerProvider(id, { name, baseUrl, api, models })`。
  2. 对 `secrets` 的每一项 `await runtime.setRuntimeApiKey(providerId, key)`。
  3. 启动时调用一次；保存设置、保存/删除密钥后再调用一次。删除密钥用 `removeRuntimeApiKey`。
- `listModels()`：遍历 `getProviders()`，对每个 provider 取 `getModels(id)`，返回
  `{ provider, providerName, id, name, reasoning, thinkingLevels: getSupportedThinkingLevels(model), cost, hasAuth: hasConfiguredAuth(provider) }`。
  OpenRouter 有 400+ 个模型，接口支持 `?provider=` 过滤。

### 5.2 `engine/workspace.ts`

- `createWorkspace(taskId, projectPath)`：
  - `git -C projectPath rev-parse --is-inside-work-tree` 成功 → `git -C projectPath worktree add -b codingbot/<taskId> <dataDir>/worktrees/<taskId>`，返回 `{ workDir, isolation:'worktree', branch }`。
  - 否则返回 `{ workDir: projectPath, isolation:'none', branch:null }`。
- 用 `child_process.execFile`（参数数组，**禁止**拼接 shell 字符串）。
- `removeWorkspace(task)`：只有 `isolation==='worktree'` 才执行 `git worktree remove --force`，并保留分支。

### 5.3 `engine/prompts.ts`

主模型系统提示（中文，作为 `appendSystemPrompt`）：

```
你是总工。你不直接修改文件。
流程：1) 用只读工具了解项目 2) 把需求拆成小工单 3) 用 dispatch_worker 逐个派工 4) 读汇报，并调用 run_check 让程序实际运行检查，以检查结果为准，不要只信汇报 5) 不合格就带着具体修改意见再次派工 6) 全部完成后向用户给出简短总结。
写工单要求：目标一句话；files 写明允许修改的路径；acceptance 写成可执行的检查（命令或可观察结果）；一个工单只做一件事。
派工前先读相关文件，不要凭空假设项目结构。
```

打工模型系统提示：

```
你是打工工程师。只完成工单要求的事，只修改工单 files 中列出的路径。
不要修改、删除或跳过测试来让检查通过。
完成后用以下格式汇报：
## 汇报
- 状态：完成 / 未完成
- 改动文件：…
- 做过的验证：（命令及结果）
- 做出的假设：…
- 未解决的问题：…
```

### 5.4 `engine/dispatchWorker.ts`

```ts
export function makeDispatchWorker(ctx: {
  task: () => TaskRecord;
  onRun: (run: WorkerRun) => void;                 // 状态变化时回调
  onEvent: (e: UiEvent) => void;
  addCost: (scope: 'worker', usd: number) => void;
  createWorkerSession: (title: string) => Promise<AgentSession>;
}): ToolDefinition
```

- 工具名 `dispatch_worker`，`executionMode: 'sequential'`，参数用 `Type.Object({ title: Type.String(), instructions: Type.String(), files: Type.Array(Type.String()), acceptance: Type.String() })`。
- 行为：
  1. 若 `task.workerRuns.length >= settings.maxWorkerRunsPerTask` → 返回 `{ content:[{type:'text',text:'已达到最大派工次数'}], details:{}, isError:true }`。
  2. 创建 `WorkerRun`，`createWorkerSession(title)`，订阅事件：
     - `message_update` 且 `assistantMessageEvent.type==='text_delta'` → `assistant_delta`
     - `message_end` 且 `message.role==='assistant'` → `assistant_end`，并 `addCost('worker', message.usage.cost.total)`
     - `tool_execution_start/end` → `tool_start/tool_end`
  3. `signal` 触发 abort 时调用 `workerSession.abort()`，run 状态记为 `aborted`。
  4. `await workerSession.prompt(拼好的工单文本)`。拼法：`标题 / 说明 / 允许修改的文件 / 验收标准` 四段。
  5. 取 `workerSession.getLastAssistantText()`，截断 4000 字符，返回给主模型。
  6. `finally` 里 `unsubscribe()` 和 `workerSession.dispose()`。
  7. 抛出异常时 run 状态记 `error`，返回 `isError:true` 的文本，不让异常冒到主会话外。

### 5.4b `engine/runCheck.ts`

```ts
export function makeRunCheck(ctx: {
  workDir: () => string;
  settings: () => { checkCommand: string | null; checkTimeoutSec: number };
  onEvent: (e: UiEvent) => void;
}): ToolDefinition
```

- 工具名 `run_check`，`parameters: Type.Object({})`，`executionMode: 'sequential'`。
- `checkCommand` 为 null 或空：返回文本 `未配置检查命令`，不是错误。
- 否则用 `child_process.spawn(command, { shell: true, cwd: workDir(), windowsHide: true })` 执行。**命令字符串只来自设置，工具参数里没有任何命令输入。**
- 合并 stdout 和 stderr，最多在内存里保留末尾 200 KB；返回时只取末尾 6000 字符，开头加 `...(前面已省略)` 标记。
- 超时（`checkTimeoutSec` 秒）：终止整个进程树。Windows 用 `taskkill /pid <pid> /T /F`，其它系统用负 pid 杀进程组。返回 `timedOut: true`。
- 收到 `signal` 的 abort 时同样终止进程树。
- 返回文本格式：`退出码: <n 或 超时>\n耗时: <秒>s\n--- 输出 ---\n<末尾输出>`。退出码非 0 也不算工具错误（`isError` 为 false），因为这是主模型需要读的正常信息。
- 同时发出 `{ t: 'check', ... }` 事件。

### 5.5 `engine/taskRunner.ts`

`class TaskRunner`（每个任务一个实例，实例之间不共享任何可变状态）：

- `start(prompt)`：创建 workspace → 写 `task.json` → 通过 `scheduler` 申请名额 → 创建主会话（见下）→ `session.prompt(prompt)`。
- 主会话创建：
  ```ts
  createAgentSession({
    cwd: task.workDir, agentDir: dataDir/pi-agent, modelRuntime: getRuntime(),
    model: runtime.getModel(supervisor.provider, supervisor.modelId),
    thinkingLevel: supervisor.thinkingLevel,
    tools: ['read','grep','find','ls','dispatch_worker','run_check'],   // 自定义工具名必须在这里
    customTools: [dispatchWorker, runCheck],
    resourceLoader,       // DefaultResourceLoader，noExtensions/noSkills/noPromptTemplates/noThemes 全开，appendSystemPrompt=[主提示]
    settingsManager: SettingsManager.inMemory({ compaction:{enabled:true}, retry:{enabled:true,maxRetries:2}, defaultProjectTrust:'never', cacheWarming:'off' }),
    sessionManager: SessionManager.create(task.workDir, taskDir/sessions/supervisor),
  })
  ```
- 打工会话同理，`tools: ['read','bash','edit','write','grep','find','ls']`，模型取任务快照里的 `worker`，会话目录 `taskDir/sessions/workers`。
- `send(text)`：运行中则用 `session.steer(text)`；空闲则 `session.prompt(text)`。
- `abort()`：`await session.abort()`；状态记 `aborted`；释放 scheduler 名额。
- 每个事件：分配递增 `seq`，追加写 `events.jsonl`，并通过 ws 推送给订阅该 `taskId` 的客户端。
- 费用：主会话 `message_end` 累加到 `cost.supervisor`；打工通过 `addCost` 累加到 `cost.worker`；每次更新写 `task.json` 并推送 `cost` 事件。
- 恢复：应用重启后，`running` 状态的任务改记为 `idle`（会话文件仍在，用户再发消息时 `SessionManager.open(file)` 续上）。

### 5.6 `engine/scheduler.ts`

`acquire(taskId): Promise<void>` / `release(taskId)`。同时持有名额的任务数不超过 `maxConcurrentTasks`，其余按先进先出排队，排队时任务状态为 `queued`。`release` 必须在 `finally` 中调用，且可重复调用（幂等）。

## 6. HTTP / WebSocket 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/models?provider=` | 返回 `listModels()` |
| GET | `/api/settings` | 返回 Settings |
| PUT | `/api/settings` | 校验后保存并 `applySettingsAndSecrets()` |
| GET | `/api/providers` | `[{ id, name, hasKey, keyMask, custom }]` |
| PUT | `/api/providers/:id/key` | body `{ key }`，保存并生效 |
| DELETE | `/api/providers/:id/key` | 删除密钥 |
| GET/POST/DELETE | `/api/custom-providers[/:id]` | 自定义 provider 增删查 |
| GET | `/api/tasks` | 任务列表（按 `updatedAt` 倒序） |
| POST | `/api/tasks` | body `{ prompt, projectPath, supervisor?, worker? }`，缺省取全局设置；返回 TaskRecord |
| GET | `/api/tasks/:id` | TaskRecord + 全部历史事件 |
| POST | `/api/tasks/:id/messages` | body `{ text }` |
| PATCH | `/api/tasks/:id/models` | body `{ supervisor?, worker? }` |
| POST | `/api/tasks/:id/abort` | 中止 |
| DELETE | `/api/tasks/:id?removeWorktree=true` | 删除 |
| WS | `/ws` | 客户端发 `{ subscribe: taskId }`，服务端推 `{ taskId, seq, ts, event }`；重连时带 `since: seq` 补发 |

校验失败返回 `400 { error: string }`。key 的响应里只允许出现 `keyMask`（形如 `前3位…后4位`，长度不足 8 时只显示 `****`）。

## 7. 前端要点

- `Composer.tsx`：输入框底行右侧两个 `ModelPicker`，标签分别为 `主` 与 `工`；每个 picker 是"模型下拉 + 思考强度下拉"；无 key 的模型置灰并附"未配置密钥"。
- `Home.tsx`：居中问候语、项目路径输入（先做成文本框 + 最近使用列表）、Composer。
- `Sidebar.tsx`：新建任务、任务列表（状态点：运行中 sky、排队 yellow、完成 green、错误 red、中止 neutral）、底部设置按钮。
- `TaskView.tsx`：消息流（主模型文字 + 工单卡片），顶部显示"主 $x.xx / 工 $x.xx"、中止按钮。
- `WorkerRunCard.tsx`：折叠卡片，标题、状态、耗时、费用，展开后是该工单的工具调用摘要和最终汇报。
- `SettingsDialog.tsx`：三个页签，"模型"（主/工选择）、"密钥"（provider 列表 + 填写 key）、"自定义 provider"。
- 样式变量写在 `styles.css`：`--bg:#171717; --sidebar:#0a0a0a; --card:#262626; --fg:#e5e5e5; --fg-subtle:rgb(229 229 229/.6); --border:rgb(250 250 250/.1); --hover:rgb(255 255 255/.1); --brand:#0ea5e9;` 字号基准 14px。

## 8. 错误处理约定

- 任何 `async` 路由都包 try/catch，返回 `500 { error }`，日志里**不得**打印 key 或完整请求头。
- 模型调用失败（鉴权、限流、网络）→ 发 `error` 事件，任务状态记 `error`，用户可再发消息重试。
- 任一 `TaskRunner` 的未捕获异常只影响自己，在 `taskRunner` 顶层捕获，不得让进程退出。

## 9. 测试策略

- 全部用 `fauxProvider`（从 `@earendil-works/pi-ai` 导入），`runtime.registerNativeProvider(handle.provider)` 注册，模型取 `handle.getModel()`。参考 `docs/probes/probe4.mjs`（已跑通）。
- 必写测试：settings/secrets 持久化往返、key 掩码、scheduler 排队与释放、两个任务并发互不串事件、`dispatch_worker` 次数上限、abort 级联、重启恢复。
- 真实 API 只做一次手动冒烟，记在 `docs/smoke.md`，包含真实费用是否非 0 的观察。
