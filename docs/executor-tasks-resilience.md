# 执行任务书：断线自愈 / 进度可见 / 附件 / 可靠性验证

给执行 AI 看的。方案和理由在 `docs/HANDOFF-resilience-attachments.md`，**先读完它再动手**（尤其第 3 节契约、第 6 节已决定的事项）。
你只负责写代码和测试。验收由"总工"（高级模型）做，所以每包做完必须按第 5 节写报告并停下。

## 0. 开工前（两个 AI 都一样）

先读：
1. `docs/HANDOFF-resilience-attachments.md`（全文）
2. `docs/HANDOFF-round2.md` 第 6 节"环境坑"和第 4 节"已经做出的决定"
3. 你要改的文件本身，先看懂再改

### 通用规则

1. **一次只做一包，做完停下写报告**，等总工说"通过"再做下一包。
2. 每包的"完成标准"里的命令必须**真的运行并通过**，报告里贴命令和输出的最后几行。不要写"应该可以"。
3. 测试一律用 pi 的 faux 假模型或假会话，**不用真实 API**。**不要读、写、打印任何 API key**，包括 `~/.codingbot/secrets.json`。只有第 4 节 S4 的脚本会用真实模型，而且必须先得到用户明确的"开始"和费用上限。
4. 只改本包列出的文件。需要改别的文件：停下，把原因写进报告，不要自己动。
5. 不新增依赖。需要新依赖：停下问。
6. `Type` 从 `typebox` 导入；自定义工具名必须同时写进 `createAgentSession` 的 `tools` 白名单，否则不会生效。
7. 外部命令用 `execFile`/`spawn` 的参数数组，不拼接 shell 字符串。
8. 提交：**只提交你改的文件，路径写全**（`git add 路径1 路径2`），**禁止 `git add -A` / `git add .`**，也不要 `git commit -a`。提交信息以包编号开头，例如 `S1a: ...`。仓库里有别人未提交的改动，误提交会毁掉别人的工作。
9. 不要在前台启动开发服务器（`npm run dev` 会一直不退出）。用户自己在跑。
10. Windows + PowerShell：命令用 `;` 连接，不用 `&&`；终端输出经常丢失，**把输出重定向到文件再读**（`cmd *> C:\Users\Administrator\AppData\Local\Temp\x.txt`），路径用完整路径，不要用 `%TEMP%`；控制台里的中文乱码是 GBK 显示问题，不代表文件坏了。
11. 改 `server/src/engine/taskRunner.ts` 时：先写到临时文件，再 `Move-Item -Force` 覆盖，覆盖后检查文件大小（改前约 24KB）。这个文件在用户的 `tsx watch` 运行时直接写入失败过两次，其中一次被截断成 0 字节。**不要用 `git stash`（会把别人未提交的改动一起收走）。改之前先确认 `git status` 里这个文件没有未提交改动。**
12. 遇到同一个错误修了两次还不对：停下，把现象和你试过的写进 `docs/open-questions.md`，不要硬试。
13. 基线：改之前先跑一次测试并记录通过数。server 当前 85 个通过；任何包做完，**原有测试不能变少、不能被你删除或改弱**。

### 文件归属（防止两个 AI 互相覆盖）

| 目录 | 谁改 |
|---|---|
| `server/**` | 只有**服务端执行 AI** |
| `server/src/types.ts` | 只有服务端执行 AI；web 通过 `web/src/types.ts` 的转发读取 |
| `web/**` | 只有**网页端执行 AI** |
| `desktop/**` | 这次谁都不改 |
| `docs/` | 各自只追加自己的报告，见第 5 节 |

### 提示用户

服务端文件一保存，用户在跑的 `npm run dev` 会自动重启，**正在运行的任务会被打断**。服务端 AI 开工前，在对话里提醒用户："现在开始改服务端，请不要在跑重要任务。"

---

## 1. 服务端任务（服务端执行 AI，严格按顺序）

测试命令（在仓库根目录）：
`npm test -w server *> C:\Users\Administrator\AppData\Local\Temp\s-test.txt` 然后读文件；
类型检查：`npm run typecheck -w server`。

### S0 契约：类型、模型能力（小，先做，解锁网页端）

文件：`server/src/types.ts`、`server/src/storage/settingsStore.ts`、`server/src/engine/modelService.ts`，测试加到 `server/test/storage.test.ts` 和 `server/test/engine.test.ts`。

1. `types.ts`：
   - `CustomModel` 加 `input?: ('text' | 'image')[]`。
   - `ModelInfo` 加 `input: ('text' | 'image')[]`。
   - 新增 `AttachmentMeta`：`{ id: string; name: string; mime: string; size: number; kind: 'image' | 'text' | 'binary' }`。
   - `UiEvent` 按 HANDOFF 第 3 节新增 `retry`、`plan`；`tool_end` 加可选 `preview?: string; durationMs?: number`；`user` 加可选 `attachments?: AttachmentMeta[]`。
2. `settingsStore.ts` 校验自定义模型：`input` 缺省、`undefined`、`null` 都当 `['text']`；必须是数组且元素只能是 `'text'`/`'image'`，必须包含 `'text'`，去重；非法时抛 `SettingsError`，中文原因，例如 `${label} 的 input 只能包含 text 和 image`。
3. `modelService.ts`：第 58 行写死的 `input: ['text']` 改成用 `m.input ?? ['text']`；`listModels()` 返回的每项带 `input`（内置模型取 SDK 里模型的 `input`，没有就 `['text']`）。
4. 同时提供一个函数 `modelAcceptsImages(ref: ModelRef): boolean`（放在 `ModelService` 上），后面 S3 用。

测试（名字照抄）：
- `自定义模型：input 缺省按只能输入文字，写 image 后列表里能看到`
- `自定义模型：input 非法（不含 text、有未知值、不是数组）被拒绝并带中文原因`
- `旧的设置文件（模型没有 input 字段）能正常读取`

完成标准：`npm test -w server` 全部通过且比基线多 3 个；`npm run typecheck -w server` 无错误；`web` 的类型检查错误数不能增加（`npx tsc --noEmit -p web`，改前后各跑一次比较，**只比较数量，不要去改 web**）。

提交：`S0: ...`。**这一包做完立刻通知用户，网页端可以开始对着契约做界面。**

### S1a 恢复逻辑（纯函数 + 单元测试）

新文件：`server/src/engine/resilience.ts`，新测试 `server/test/resilience.test.ts`。**这一包不接入任何现有代码。**

要导出的内容：

```ts
export type ErrorClass = 'permanent' | 'limited' | 'transient';
export function classifyError(message: string): ErrorClass;   // 规则见 HANDOFF S1，顺序：先 permanent，再 limited，最后 transient，不认识的当 permanent

export interface RecoveryPolicy {
  baseMs: number;        // 默认 3000
  capMs: number;         // 默认 60000
  budgetMs: number;      // 默认 30 * 60_000，同一次连续失败累计等待上限
  limitedRetries: number;// 默认 2
  piMaxRetries: number;  // 默认 5（给 pi 自带重试用）
  piBaseDelayMs: number; // 默认 2000
}
export const DEFAULT_RECOVERY: RecoveryPolicy;
export function backoffMs(policy: RecoveryPolicy, attempt: number): number; // baseMs * 2^(attempt-1)，不超过 capMs；attempt 从 1 开始

export function describeError(message: string): string; // 给人看的短句：网络连接中断 / 上游服务繁忙（429）/ 上游服务出错（5xx）/ 请求超时 / 模型没有给出可显示的回答 / 其它
export function limitedAdvice(): string;                 // HANDOFF S1 里那句"可能是输出上限太小……"

export const RESUME_NUDGE: string; // "刚才因为网络或上游服务中断，上一次请求没有完成。请从中断的地方继续，不要重复已经做完的步骤。"

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void>; // 超时或 signal 触发都 resolve，不 reject

export interface RecoveryHooks {
  onWait?: (i: { attempt: number; delayMs: number; retryAt: number; reason: string; detail: string; cls: ErrorClass }) => void;
  onRecovered?: (i: { attempts: number }) => void;
  onGiveUp?: (i: { attempts: number; error: string; cls: ErrorClass }) => void;
}
export async function promptWithRecovery(o: {
  prompt: () => Promise<void>;          // 第一次
  resume: () => Promise<void>;          // 之后每次
  lastError: () => string | null;       // 对应 pi.ts 里的 lastAssistantError(session)
  progress?: () => number;              // 单调不减的"进展计数"
  signal?: AbortSignal;
  policy?: Partial<RecoveryPolicy>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>; // 测试注入
  now?: () => number;                   // 测试注入
} & RecoveryHooks): Promise<{ error: string | null; attempts: number; cls: ErrorClass | null }>;
```

`promptWithRecovery` 的逻辑，照这个写：

```
streak = 0; waited = 0; limitedUsed = 0; attempts = 0; run = o.prompt
循环:
  before = progress?.() ?? 0
  try { await run(); err = lastError() } catch (e) { err = String(e.message ?? e) }
  如果 signal?.aborted：返回 { error: err, attempts, cls: null }（由调用方按"已中止"处理，这里不报告）
  如果 err 为空：如果 attempts>0 调 onRecovered；返回 { error: null, attempts }
  cls = classifyError(err)
  如果 cls === 'permanent'：如果 attempts>0 调 onGiveUp；返回 { error: err, cls }
  如果 progress 存在 且 progress() > before：streak = 0; waited = 0; limitedUsed = 0   // 有进展，重新计
  如果 cls === 'limited'：limitedUsed++；超过 policy.limitedRetries 就 onGiveUp 并返回
  streak++; delay = backoffMs(policy, streak)
  如果 waited + delay > policy.budgetMs：onGiveUp 并返回
  attempts++; onWait({attempt: streak, delayMs: delay, retryAt: now()+delay, ...})
  await sleep(delay, signal); waited += delay
  如果 signal?.aborted：返回
  run = o.resume
```

测试（名字照抄，全部注入 `sleep`/`now`，**不要真的等**）：
- `分类：网络错误、429、5xx、overloaded 是暂时性`
- `分类：401、invalid api key、额度不足（包括用 429 返回的 insufficient_quota）是永久性，且排在 429 前面`
- `分类：no displayable answer 是有限重试；不认识的错误按永久性`
- `退避：3、6、12、24、48、60、60 秒，不超过上限`
- `第一次就成功：不调用任何回调，attempts 为 0`
- `暂时性错误：等待后恢复，onWait 被调用且 retryAt 正确，最后 onRecovered`
- `永久性错误：不等待，直接返回错误`
- `有限重试：最多再试 2 次，之后 onGiveUp，返回的错误原样保留`
- `预算用完：连续失败累计等待超过上限后放弃`
- `有进展就重新计时：恢复后又往前做了几步再失败，等待从第 1 次开始`
- `等待期间 signal 中止：立即返回，不再调用 resume`
- `prompt 抛出异常也按错误处理`

完成标准：新增测试全部通过，原有 85+ 个仍通过，`npm run typecheck -w server` 无错误。提交 `S1a: ...`。

### S1b 打工模型的断线续做

文件：`server/src/engine/dispatchWorker.ts`、`server/src/engine/pi.ts`（只加 `progressMark`）、`server/test/dispatch.test.ts`（追加测试，不改已有的）。

1. `pi.ts` 新增并导出 `progressMark(session: PiSession): number`：`session.messages` 里 `role === 'toolResult'` 的条数，加上 `role === 'assistant'` 且 `stopReason` 不是 `error`/`aborted` 的条数。
2. `DispatchCtx` 增加可选 `recovery?: { policy?: Partial<RecoveryPolicy>; sleep?: ...; now?: () => number }`。
3. 在 `execute()` 里，把 `await worker.prompt(buildWorkOrder(params))` 和后面的 `lastAssistantError(worker)` 检查，换成 `promptWithRecovery({ prompt: () => worker.prompt(buildWorkOrder(params)), resume: () => worker.prompt(RESUME_NUDGE), lastError: () => lastAssistantError(worker), progress: () => progressMark(worker), signal, ... })`。
   - `onWait` → `ctx.onEvent({ t: 'retry', scope: 'worker', runId: run.id, phase: 'wait', attempt, delayMs, retryAt, reason, detail })`。
   - `onRecovered` → `phase: 'recovered'`；`onGiveUp` → `phase: 'gave_up'`。
   - **去重**：只有之前发过 `wait` 才发 `recovered` / `gave_up`。
   - 返回的 `error` 非空：`run.status = 'error'`，`run.summary` 为错误；如果 `cls === 'limited'` 把 `limitedAdvice()` 接在后面；返回给主模型的文字里要明确写"这是打工模型的调用问题，不是工单本身的问题"。
4. 在 `worker.subscribe` 里处理 pi 自带的重试事件：`auto_retry_start` → 发 `retry`/`wait`（`retryAt = Date.now() + delayMs`，`attempt`、`maxAttempts`、`reason = describeError(errorMessage)`、`detail = errorMessage.slice(0,300)`）；`auto_retry_end` 且 `success` → 发 `recovered`（同样去重）；`success: false` 什么都不发，由 `promptWithRecovery` 决定后面怎么办。
5. 先用 `npx vitest` 看一下 `auto_retry_start` 事件在 pi 里的真实字段名，字段名以 pi 的类型定义为准（`node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.d.ts`）。

测试（追加到 `dispatch.test.ts`，用假会话，注入 `sleep`，不真等）：
- `打工会话遇到网络错误：等待后在同一个会话里继续，最终成功，主模型收到的是正常汇报，只创建了一个打工会话`
- `暂时性错误持续超过预算：run 记为 error，返回给主模型的文字说明是模型调用问题`
- `永久性错误（401）：不重试，立即失败`
- `等待重试期间用户中止：run 记为 aborted，不再继续`
- `重试事件：先 wait 后 recovered，且只发一次 recovered`
- `有限重试（no displayable answer）：最多再试 2 次，错误文字里带输出上限的建议`

完成标准：新测试通过，原有通过，类型检查无错误。提交 `S1b: ...`。

### S1c 主模型的断线续做 + 重启恢复

文件：`server/src/engine/taskRunner.ts`（见规则 11）、`server/src/engine/pi.ts`、`server/src/engine/taskManager.ts`（只在需要透传 `recovery` 时）、`server/test/runner.test.ts`（追加；其中"重启时上次没跑完的任务（running）被改记为 idle"，以及 `features.test.ts` 里"占位：事件类型 waiting 在旧版本任务文件里被读成 idle"这两条**需要按新行为修改**（重启后变 `error`），**只允许改这两条已有测试**，改之前先 `Select-String` 搜一遍 `idle` 和 `restart`，把受影响的列全，报告里逐条说明原因）。

1. `pi.ts`：`makeSettingsManager(piRetry?: { maxRetries: number; baseDelayMs: number })`，默认 `maxRetries: 5, baseDelayMs: 2000`，并设置最大延迟 60 秒（字段名看 `SettingsManager.inMemory` 的类型，应为 `maxAgentDelayMs`；类型不接受就停下报告）。
2. `RunnerDeps` 增加可选 `recovery?: Partial<RecoveryPolicy> & { sleep?; now? }`。`TaskRunner` 用它构造 `piSettings`（测试里设成很小的值，避免真等）。
3. `TaskRunner` 增加 `private abortCtl: AbortController | null`：`run()` 开头新建，结束清空；`abort()` 开头调用 `this.abortCtl?.abort()`。
4. `run()` 里把 `await session.prompt(text)` 及后面的错误处理换成 `promptWithRecovery`（`resume` 用 `session.prompt(RESUME_NUDGE)`，`signal` 用 `abortCtl.signal`），事件发 `scope: 'supervisor'` 的 `retry`。**注意** `session.prompt(RESUME_NUDGE)` 不要产生 `user` 事件（界面不应该看到这条）。结束后：有错误则发 `error` 事件（`limited` 类再附上建议）并 `finish('error')`；无错误 `finish('idle')`。
5. `session.subscribe` 里同样处理 `auto_retry_start` / `auto_retry_end`（和 S1b 第 4 点一致，去重逻辑抽成 `resilience.ts` 里的小函数 `makeRetryReporter(emit)` 以免两处各写一遍；若要改 `resilience.ts`，在报告里说明，并补它的测试）。
6. `restore()`：任务状态为 `queued`/`running`/`waiting` 时：把 `workerRuns` 里 `status === 'running'` 的改成 `aborted`，`endedAt` 补上，`summary` 写"应用重启时被中断"，发 `worker_run` 事件；任务状态改为 `error`，发一条 `error` 事件，文字见 HANDOFF S1。已经是 `idle`/`error`/`aborted`/`done` 的任务不动。
7. "继续"：不新增接口，发"继续"即可。确认 `status === 'error'` 的任务发消息能正常开始新一轮（补一个测试）。

测试（追加到 `runner.test.ts`，用 faux 模型：`fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'fetch failed' })` 可以模拟网络错误，需要时参考 `node_modules/@earendil-works/pi-ai/dist/providers/faux.d.ts`）：
- `主模型网络错误：自动等待后继续，任务最终是 idle，界面事件里有 retry 的 wait 和 recovered`
- `主模型永久性错误：任务变 error，不重试`
- `重试等待时点中止：任务变 aborted，没有再调用模型`
- `重启时有工单在运行：工单被标为 aborted，任务变 error，并有说明事件`
- `error 状态的任务发"继续"：可以开始新一轮并完成`
- `重试用的"继续"提示不会出现在用户消息事件里`

完成标准：新增测试通过，原有测试除上述两条外**没有被修改**，类型检查无错误。提交 `S1c: ...`。**做完停下，等总工验收。这一包是整个方案最关键的一包。**

### S1d 卡住不出字的看门狗（可选，放在 S3 之后）

先不做。S1c 验收通过、S3 完成后，总工再决定参数。

### S2a 工具结果摘要和耗时

文件：`server/src/engine/dispatchWorker.ts`、`server/src/engine/taskRunner.ts`（主模型的订阅）、测试追加到 `dispatch.test.ts` / `runner.test.ts`。

1. pi 的 `tool_execution_end` 事件里已经有 `result` 和 `durationMs`（见 `pi-agent-core` 的 `types.d.ts`）。发 `tool_end` 时带上 `durationMs`，和 `preview`。
2. `preview`：把 `result.content` 里的文字拼起来，去掉首尾空白；`bash` 取**末尾** 300 字符，其它取**开头** 300 字符；超长时在被截的一端加 `…`。结果里没有文字（例如图片）则不带 `preview`。
3. 抽成一个函数 `toolPreview(toolName: string, result: unknown): string | undefined` 放进 `pi.ts`，加单元测试。

测试：`bash 取末尾，read 取开头，超长有省略号`、`没有文字结果时不带 preview`、`tool_end 事件带 durationMs`。

完成标准：新测试通过，原有通过，类型检查无错误。提交 `S2a: ...`。

### S2b `update_plan` 工具

文件：`server/src/engine/taskRunner.ts`（见规则 11）、`server/src/engine/prompts.ts`、测试追加到 `runner.test.ts`。**可以和 S2a 合并成一次验收，但分两次提交。**

1. 在 `ensureSession()` 里仿照 `propose_memory` 的写法再定义一个 `update_plan` 工具，**同时把 `'update_plan'` 加进 `SUPERVISOR_TOOLS`**。
2. 参数：`Type.Object({ items: Type.Array(Type.Object({ text: Type.String(), status: Type.Union([Type.Literal('pending'), Type.Literal('in_progress'), Type.Literal('done')]) })) })`。
3. 校验（失败时返回 `isError: true` 和中文原因，让模型改，不抛异常）：`items` 为空；超过 12 项；任一项 `text` 去空白后为空或超过 120 字；同时有一个以上 `in_progress`。
4. 通过后：`text` 去多余空白，发 `{ t: 'plan', items }` 事件，工具返回"计划已更新"。
5. `prompts.ts`：在 `SUPERVISOR_PROMPT` 里加一段（用现有风格，简短）："动手前先调用 update_plan 列出 3 到 8 个步骤；每完成一步就再调用一次更新状态；需求很简单（一步能完成）时可以不列。"
6. 不单独存储清单，界面从事件里取最后一个。

测试：`update_plan：合法清单发出 plan 事件，内容被规范化`、`update_plan：空清单、超过 12 项、文字过长、两个进行中都会被拒绝并带原因`、`update_plan 在主模型工具白名单里（脚本化主模型调用它能成功）`。

完成标准：同上。提交 `S2b: ...`。

### S3a 附件存储和接口

文件：新建 `server/src/storage/attachmentStore.ts`；改 `server/src/paths.ts`（加 `attachmentsDir(taskId)`、`stagingDir()`、`isValidAttachmentId`）、`server/src/api/app.ts`、`server/src/services.ts`（如需注入）；新测试 `server/test/attachments.test.ts`。

1. 存储位置：暂存 `<dataDir>/attachments-staging/`，任务附件 `<dataDir>/tasks/<任务id>/attachments/`。**永远不写进用户的项目目录。**
2. 附件 id：`a_` + 时间戳36进制 + 随机，正则 `^a_[a-z0-9]{6,40}$`，**所有从 URL 或请求体来的 id 先用正则校验再拼路径**，防止路径穿越。落盘文件名用 id（加按类型决定的扩展名），**不用用户给的文件名**。
3. `sniffKind(buf)`：按文件头判断，不看浏览器给的类型。png `89 50 4E 47`、jpeg `FF D8 FF`、gif `GIF87a`/`GIF89a`、webp（`RIFF` 开头且第 9 到 12 字节是 `WEBP`）→ `image`；前 8KB 没有 `0x00` 且是合法 UTF-8 → `text`（**svg 属于这一类，按文本处理**）；其它 → `binary`。返回 `{ kind, mime }`（image 的 mime 由文件头决定）。
4. 限制：`image` ≤ 5MB，其它 ≤ 10MB，超限返回 413 和中文原因。每条消息最多 8 个（S3b 检查）。
5. 文件名清理 `safeName(raw)`：URL 解码后只取最后一段（去掉 `/` 和 `\` 前面的部分），把控制字符和 `<>:"|?*` 换成 `_`，限长 100，空则叫 `file`。
6. 接口：
   - `POST /api/attachments`：`Content-Type: application/octet-stream`，原始字节，文件名在请求头 `x-filename`（URL 编码）。用 Fastify 的 `addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: 11 * 1024 * 1024 }, ...)`，这个路由的 `bodyLimit` 也单独设；**全局 `bodyLimit` 保持 1MB 不变**。返回 `AttachmentMeta`。
   - `GET /api/tasks/:id/attachments/:attId`：只返回该任务下的附件；响应头 `X-Content-Type-Options: nosniff`；图片按真实 mime 返回，**其它类型一律 `Content-Disposition: attachment` 且 `Content-Type: application/octet-stream`**（svg 也一样，不能让浏览器内联执行）。找不到返回 404。
   - 暂存目录超过 24 小时的文件，服务启动时和每小时清理一次（`cleanupStaging(maxAgeMs)`）。
7. 删除任务时附件随任务目录一起删除（确认现有删除逻辑已经覆盖 `tasks/<id>/` 整个目录，没覆盖就补）。

测试（`attachments.test.ts`）：
- `文件头判断：四种图片、文本、svg 当文本、二进制`
- `伪装：扩展名和请求里写 image/png 但内容是文本，按文本处理`
- `文件名清理：路径穿越、控制字符、超长`
- `上传：返回元数据，文件落在暂存目录而不是项目目录`
- `超过大小限制返回 413，且没有留下文件`
- `非法 attId（带 .. 或斜杠）返回 404，读不到任何文件`
- `下载：非图片带 attachment 头，svg 不会被当图片内联`
- `任务之间隔离：任务 B 读不到任务 A 的附件`
- `暂存清理：超过 24 小时的被删，新的保留`
- `本机之外的 Host 被拒绝（沿用现有的本机检查，补一条上传接口的测试）`

完成标准：同上。提交 `S3a: ...`。

### S3b 附件接入对话

文件：`server/src/engine/taskRunner.ts`（见规则 11）、`server/src/engine/taskManager.ts`、`server/src/api/app.ts`、`server/src/engine/prompts.ts`、测试追加到 `server/test/attachments.test.ts`。

1. `POST /api/tasks` 和 `POST /api/tasks/:id/messages` 接受可选 `attachmentIds: string[]`（最多 8 个；非数组或元素非法返回 400 中文原因）。
2. 有图片但**主模型 `modelAcceptsImages` 为 false**：直接返回 400，文字："当前主模型没有勾选「支持看图」，不能发送图片。请换一个能看图的模型，或在设置里勾选。"**绝不悄悄丢掉图片。** 这个检查要在创建任务**之前**做，失败时不留下任务、不留下附件。
3. `TaskRunner.send(text, attachmentIds?)`：
   - 把附件从暂存目录移到 `tasks/<id>/attachments/`（移动后暂存里不再有）。
   - 发 `user` 事件，带 `attachments` 元数据（**不存字节**）。
   - 给 pi 的内容：文字 = 用户的话 + 附件说明块（每个附件一行 `[附件] 名字（类型，大小）→ 绝对路径`；`text` 类再附上前 20000 字符内联，并标明是否被截断）；`images` = 图片的 `{ type: 'image', data: base64, mimeType }`，传给 `session.prompt(text, { images })`；运行中插话走 `session.steer(text, images)`。
   - `prompts.ts` 加 `SUPERVISOR_ATTACHMENT_HINT`：说明附件在哪、**打工模型看不到图片，图片的要点必须由你写进工单**、文件可以让打工模型用 `read` 读绝对路径。把它拼进主模型的系统提示。
4. 创建任务时带附件：同样处理（任务创建后再移动附件，失败要回滚，不留半成品）。
5. 不提取 PDF/Word 文字（本版不做），这类文件只给路径。

测试：
- `带图片发消息：主模型收到图片（用脚本化假模型检查收到的 context 里有 image 内容），user 事件带元数据且不含字节`
- `主模型不支持看图：返回 400，没有创建任务，暂存里的文件还在，没有任何附件进入任务目录`
- `文本附件：内容被内联，超过 20000 字符时标明截断`
- `任务运行中带附件插话：走 steer，图片传给模型`
- `附件数量超过 8 个、attachmentId 不存在、attachmentId 属于别的任务：都是 400`
- `附件说明块里是绝对路径，路径在任务目录里，不在项目目录里`
- `重启后事件里的附件元数据还在，下载接口仍可用`

完成标准：同上。提交 `S3b: ...`。

### S4 可靠性验证（做之前必须问用户）

**S4 会用真实模型花钱，必须先得到用户明确的"开始"和费用上限；脚本要带 `--max-usd` 参数，超了自动停。** 用户的 key 只能通过环境变量传入，不读 `secrets.json`，不打印，不写文件；用一个临时数据目录（`CODINGBOT_HOME` 指向临时目录），不碰用户真实的 `~/.codingbot`。

- S4a `server/scripts/chaos-proxy.mjs`：放在中转站前面的转发代理。支持：随机断连（概率）、固定延迟、随机返回 502/429、流到一半截断；并提供控制接口 `GET /__chaos?down=60` 让它在接下来 60 秒内对所有请求断连（模拟断网）。
- S4b `server/scripts/e2e-chaos.mjs`：用临时数据目录启动服务，把中转站地址指向代理，跑 3 个真实任务，期间触发 20 秒、90 秒两次断网，输出：是否自动恢复、总等待时间、额外花费、任务最终状态。
- S4c `docs/eval/tasks.md` + `server/scripts/eval-run.mjs`：10 到 15 个真实任务（新建页面、修 bug、加测试、小重构、带图需求），每个任务各跑"主+打工"和"单个强模型直接做"，用任务自带的可执行检查判定通过，输出对比表到 `docs/eval/RESULT.md`。

做 S4 前先把方案写成 `docs/eval/plan.md` 给总工看，通过后再写脚本。

---

## 2. 网页端任务（网页端执行 AI，严格按顺序）

测试命令：`npm test -w web *> C:\Users\Administrator\AppData\Local\Temp\w-test.txt`；类型检查：`npx tsc --noEmit -p web`。

### W0 前提

- **你现在手上的 `HANDOFF-round2.md` 第 3.1（让 web 编译通过）和第 3.2（前端界面）先做完并提交**，因为 W 系列要改同一批文件（`Composer.tsx`、`WorkerRunCard.tsx`、`SettingsDialog.tsx`、`ModelPicker.tsx`、`TaskView.tsx`）。没做完就开始 W 系列，会和自己的未提交改动冲突。
- 服务端的 S0 完成后（`web` 能 `import type` 到新字段），才开始 W1 以后的包。S0 没好之前只能做 W5。
- 所有新增的界面文字用中文；颜色、间距用现有的 Tailwind 变量和 `styles.css` 里的类，不引入新的 UI 库。

### W1 输入框附件

文件：`web/src/components/Composer.tsx`、新建 `web/src/components/AttachmentStrip.tsx`、`web/src/api.ts`（加 `uploadAttachment`）、`web/src/store.tsx`（发送时带 `attachmentIds`）、测试 `web/test/attachments.ui.test.tsx`。

1. 三种入口：粘贴（`onPaste` 里取 `e.clipboardData.files`，有文件就 `preventDefault`，**没有文件时保持原来的粘贴文字行为**）、拖拽到输入框、"+"按钮选择文件（`<input type="file" multiple>`）。
2. 选中后立即上传（`POST /api/attachments`，原始字节，`x-filename` 用 `encodeURIComponent`），输入框上方显示一排卡片：图片显示缩略图（`URL.createObjectURL`，用完 `revokeObjectURL`），其它显示图标和文件名；每个卡片有上传进度（用 `XMLHttpRequest` 的 `upload.onprogress`，或在 `fetch` 方案里至少显示"上传中"）、失败时显示"重试"和"移除"。
3. 前端先做同样的大小检查（图片 5MB、其它 10MB、最多 8 个），超限时直接提示，不上传。
4. 当前主模型 `input` 不含 `image`，而选了图片：卡片上标红，并显示"当前主模型不支持看图"；**发送按钮禁用**，提示里说明可以去设置里勾选或换模型。
5. 有上传中的附件时，发送按钮禁用；全部上传成功才能发。发送成功后清空卡片。
6. 新建任务（首页）和任务内发消息都要支持。
7. 无障碍：卡片的移除按钮要有 `aria-label`。

测试（jsdom，`fetch`/`XMLHttpRequest` 用 mock）：粘贴图片触发上传并显示缩略图；粘贴纯文字不受影响；超过大小限制不上传并提示；主模型不能看图时发送被禁用；上传失败可重试；移除附件；发送时请求里带 `attachmentIds`。

提交 `W1: ...`。

### W2 时间线显示附件

文件：`web/src/timeline.ts`、`web/src/components/TaskView.tsx`（只改用户消息渲染）、测试追加。

用户消息下面显示附件：图片缩略图（`GET /api/tasks/:id/attachments/:attId`），点击放大（简单的遮罩层，Esc 关闭）；其它文件显示卡片，点击下载。`user` 事件的 `attachments` 为空时和以前完全一样。

提交 `W2: ...`。

### W3 打工卡片重做（最影响观感，用户点名要的）

文件：`web/src/components/WorkerRunCard.tsx`、`web/src/timeline.ts`、`web/src/components/Thinking.tsx`（复用）、测试追加。

目标：**用户不读命令列表，也能一眼说出打工模型此刻在做什么。**

1. 卡片顶部一行"实时状态"，按这个优先级显示：
   - 有未结束的 `retry` 的 `wait`：`网络/上游中断：{reason}，第 {attempt} 次重试，{倒计时}`（倒计时用 `retryAt - now`，每秒刷新，不要每秒重新渲染整个时间线，只刷新这一小块）。
   - 有未结束的审批：`等待你的批准`。
   - 最近一个 `tool_start` 还没有对应的 `tool_end`：人话摘要（`read` → `正在读 路径`；`edit`/`write` → `正在修改 路径`；`bash` → `正在运行 命令前 40 字`；`grep`/`find`/`ls` → `正在查找`），后面显示已用时间。
   - 在思考：`思考中 {秒}`。
   - 在输出文字：`正在写汇报` 或显示旁白的最后一句。
   - 其它运行中：`等待模型响应`。
   - 已结束：`已完成 / 失败 / 已中止`，加总耗时。
2. 状态行右侧：`第 N 步`（工具调用次数）、已用时间。**距离最后一个事件超过 30 秒**，状态行变黄，加"已 N 秒没有新动静"。
3. 思考内容：复用现有 `Thinking.tsx`，默认折叠，进行中的思考展开并有动效；文字很长时限制高度可滚动。
4. 旁白：工具调用之间的 `assistant_delta`/`assistant_end` 文字，作为一行行进度文字显示（不要和最终汇报混在一起）。
5. 每个工具调用一行：图标、人话摘要、耗时（`durationMs`）、结果摘要（`preview`，等宽字体，限制 2 行，点击展开全文），失败标红。
6. 卡片结束后默认折叠成一行标题加汇报摘要，点开看详情。
7. `timeline.ts` 的 `RunDetail` 增加 `steps`、`lastEventAt`、`retry` 等字段；**纯函数，不依赖当前时间**（时间由组件传入），这样好测。

测试：给定一串事件，状态行文字正确（每种优先级一条）；超过 30 秒无动静变黄；倒计时随传入的当前时间变化；工具行显示耗时和预览；长思考可展开；已结束的卡片折叠。

提交 `W3: ...`。

### W4 任务清单、重试条幅、继续按钮

文件：`web/src/components/TaskView.tsx`、`web/src/timeline.ts`、新建 `web/src/components/PlanList.tsx`、`web/src/components/RetryBanner.tsx`、测试。

1. `PlanList`：取任务里**最后一个** `plan` 事件，渲染待办/进行中/完成，进行中的一项有动效，右侧"3/5 完成"。没有 `plan` 事件时不渲染。
2. `RetryBanner`：主模型的 `retry`（`scope: 'supervisor'`）显示在输入框上方的条幅：`wait` 显示倒计时，`recovered` 显示"已恢复"几秒后消失，`gave_up` 变红并提示"已等待 N 分钟仍未恢复，网络好了点「继续」"。
3. "继续"按钮：任务状态是 `error` 或 `aborted` 时，在输入框上方显示，点击等于发送"继续"。
4. 侧边栏：处于重试等待中的任务，状态点旁边加小提示（黄色"重连中"），不新增状态值。

提交 `W4: ...`。

### W5 设置页和默认值（可以最先做，不依赖 S0 的运行时，只依赖类型）

文件：`web/src/components/SettingsDialog.tsx`、`web/src/components/ModelPicker.tsx`、测试追加。

1. `SettingsDialog.tsx`：每个模型行加"支持看图"勾选框，旁边小字"勾选后会把图片发给该模型，模型或中转站不支持时请求会报错"；保存时写 `input: r.image ? ['text','image'] : ['text']`；读取已有配置时 `input` 含 `image` 则勾选。
2. 新建模型行：勾选"支持思考"时，如果"最大输出"还是默认的 8192 且用户没改过，改成 32768。
3. `ModelPicker.tsx`：`pickLevel(m, prev, role)`，`role` 为 `'worker'` 且没有 `prev`、模型支持 `low` 时返回 `low`；`supervisor` 沿用现有逻辑。调用处传入正确的 role。**已保存的选择不改。**
4. `ModelPicker` 里能看图的模型旁边显示小图标（可选，时间紧就跳过）。

测试：勾选看图后保存的请求里 `input` 正确；读取旧配置（没有 `input`）不勾选；思考勾选联动最大输出；`pickLevel` 对打工/主模型、有无 `prev` 的各种组合。

提交 `W5: ...`。

---

## 3. 总工的验收口令（你不需要做，但要知道会查什么）

- 每包会看：提交里**只有该包列出的文件**；原有测试数没减少；报告里的命令输出和我自己重跑的一致。
- S1c 会专门检查：用户点中止时不会卡在等待里；重试用的"继续"提示不会出现在用户消息里；永久性错误不会被无限重试；重启后没有"运行中"的僵尸工单。
- S3 会专门检查：路径穿越、svg、伪装类型、跨任务读取、图片不会进项目的 git 改动。
- W1 会专门检查：粘贴纯文字没被破坏；主模型不能看图时不能发送。

## 4. 做完的整体验收（用户本人在界面上做）

见 `HANDOFF-resilience-attachments.md` 第 7 节。

## 5. 每包完成后的报告格式

在 `docs/progress-resilience.md` **末尾追加**一节（文件不存在就新建；服务端 AI 和网页端 AI 都往里追加，只追加不改别人的）：

```
## <包编号> <标题>（<服务端AI|网页端AI>，<日期时间>）
- 改了哪些文件：（每行一个路径）
- 提交：<哈希>
- 测试：改前 <N> 个通过；改后 <M> 个通过；新增 <K> 个
- 命令与输出：（贴 `npm test` 和类型检查输出的最后 10 行左右）
- 没验证的 / 有疑问的：（没有就写"无"）
- 偏离任务书的地方：（没有就写"无"）
```

写完报告并提交（只提交 `docs/progress-resilience.md` 和本包代码，路径写全），然后**停下**，告诉用户"X 包完成，等总工验收"。
