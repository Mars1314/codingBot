# 补充交接：断线自愈、进度可见、附件、可靠性验证

> 写于第二轮中途，用户在使用第一版网页后提出的四个问题。本文件是**新增**文件，不改 `HANDOFF-round2.md`。
> 分工：`server/` 由原作者（这份文档的作者）做；`web/` 的界面部分交给正在改 web 的 AI。契约（事件、接口）在第 3 节，双方都按它来。

## 0. 先说结论

1. 用户说的两个问题都是真的，下面第 1 节有证据，不是推测。
2. 当前模型配置里 `claude-sonnet-5-5` 被登记成"只能输入文字"（`server/src/engine/modelService.ts:58` 写死 `input: ['text']`），所以即使加了粘贴图片，主模型也看不到。打工模型 `deepseek-v4.1-flash` 大概率本来就不能看图，需要用户确认。
3. 不能保证做到 Codex / ZCode 的水平。能做的是把已知的失败类型逐个做成会失败的测试，再用故障注入和真实任务去验证（第 5 节），并把没验证的部分写明白。

## 1. 现状证据（来自用户真实数据 `~/.codingbot/tasks`，不含任何密钥）

| 现象 | 证据 | 原因 |
|---|---|---|
| 上游出错后任务直接失败 | 任务 `t_mwxr5678ydpm7` 的工单「重绘鹈鹕上身…」状态为 error，错误是 `Upstream returned no displayable answer` | 这句话不在 pi 和本项目代码里，来自中转站。pi 的"可重试错误"名单里没有它，所以不重试，直接失败。**更可能的根因不是网络**：完整错误后半句是"如果设置了输出上限，请检查它是否给最终答案留了空间"；该工单的打工模型思考强度是 `high`，模型配置的 `maxTokens` 只有 8192，思考很可能把额度用光了（推测，需要用更大的 `maxTokens` 重跑验证）。所以这类错误**只重试有限次**，不能无限等 |
| 网络断几秒就失败 | `server/src/engine/pi.ts` 里 `retry: { enabled: true, maxRetries: 2 }`，pi 默认基础延迟 2 秒、翻倍 | 只重试 2 次，总共约 6 秒。断网超过 6 秒就整段失败 |
| 失败后要用户手动重发 | `TaskRunner.run()` 出错就 `finish('error')` | 没有"等网络恢复后接着做" |
| 失败的工单把错误交给主模型 | `dispatchWorker.ts` 对打工失败返回 `isError` | 主模型可能重新派一个新工单，白白消耗"最多派工次数"，并且丢掉打工会话已经做了的上下文 |
| 重启后工单永远显示"运行中" | 同一任务里两个"加入扇动翅膀的飞鸟"工单状态都是 `running` | `TaskRunner.restore()` 只把任务改成 idle，没有处理 `workerRuns` |
| 重试过程用户看不到 | pi 会发 `auto_retry_start` / `auto_retry_end`，没有被转发 | `taskRunner.ts` 的 `session.subscribe` 没处理这两个事件 |
| 打工模型的思考没显示 | 同一任务里有 469 条 `thinking_delta/worker` 事件已经落盘 | 数据有，`WorkerRunCard.tsx` 没渲染。另一个任务里打工模型思考是 `off`，所以本来就没有 |
| 只看到一串命令 | `tool_end` 事件只有 `name` 和 `isError`，没有结果摘要和耗时 | 界面没东西可显示 |
| 图片发不出去 | 输入框无粘贴/选择附件；`POST /api/tasks/:id/messages` 只收文字；Fastify `bodyLimit` 是 1 MB | 整条链路都没有附件 |

## 2. 服务端工作（我来做）

### S1 断线自愈

两层重试，各管一段：

- 第一层用 pi 自带的：把 `maxRetries` 提到 5，基础延迟 2 秒，上限 60 秒（总共约 1 分钟）。它会把失败的那次请求从上下文里摘掉，处理小抖动最干净。
- 第二层是我们自己的 `promptWithRecovery`（新文件 `server/src/engine/resilience.ts`）：pi 重试用完后，如果错误是"暂时性的"，就按 3 秒起、翻倍、最多 60 秒的间隔继续等，同一次连续失败最多等 30 分钟。恢复后向同一个会话发一条"从中断处继续"的提示（pi-ai 会跳过失败的 assistant 消息，已核对 `transform-messages.js`）。
  - 用在两处：主模型的 `session.prompt`（`taskRunner.ts` 的 `run()`）；打工模型的 `worker.prompt`（`dispatchWorker.ts`）。打工模型在**同一个会话**里续做，不让主模型重新派工。
  - 如果恢复后又往前做了几步再失败，等待时间从头算（用"成功的 assistant 消息 + 工具结果"的数量判断有没有进展）。
  - 用户点中止，立即结束等待，不会卡在退避睡眠里。
- 错误分类 `classifyError(message)`，三类，**判断顺序：先永久，再有限，最后暂时**：
  - `permanent`（不重试，直接报错）：401/403、invalid api key、余额/额度不足（含 `insufficient_quota`、`quota exceeded`、"余额不足"，注意有的服务用 429 表示额度用完，所以永久规则必须排在 429 之前）、400 请求非法、模型不存在、上下文超长。
  - `limited`（最多再试 2 次，之后报错并给出建议）：`no displayable answer`、`empty response`、`returned an empty`。给用户的建议文字："模型没有给出可显示的回答，可能是输出上限（maxTokens）太小被思考用光，请调大该模型的最大输出，或降低思考强度。"
  - `transient`（按退避一直等，直到总预算用完）：网络（fetch failed、ECONNRESET、ENOTFOUND、socket hang up、timeout、terminated、connection error）、HTTP 429/500/502/503/504/520/524、overloaded、rate limit。
  - 不认识的错误当 `permanent`，不要无限重试一个没见过的错误。
- 卡住不报错的情况（连接半开、上游不再吐字）：加一个看门狗，模型在输出阶段超过 120 秒没有任何事件，且当前没有工具在执行，就中止这次请求并当作暂时性错误重试。工具执行期间（例如 `npm install` 跑 5 分钟）不计时。**这一条必须用真实中转站验证**，不同模型的"首字延迟"差别很大，阈值先写成常量。
- 应用重启后：`restore()` 对重启前处于 `queued` / `running` / `waiting` 的任务：把仍是 `running` 的 `workerRuns` 改成 `aborted`，摘要写"应用重启时被中断"；任务状态改为 **`error`**（不再是 idle，这条**取代** `HANDOFF-round2.md` 里"改记为 idle"的说法），并记一条 `error` 事件，文字："上次运行被中断（应用重启或崩溃），点「继续」接着做"。**不自动续跑**（已决定，会在用户没注意时花钱）。界面在状态为 `error` 或 `aborted` 时显示"继续"按钮，点击等于发一条"继续"。
- 手动"继续"：不新增接口，直接 `POST /messages` 发"继续"。

### S2 进度数据

- `tool_end` 新增可选字段 `preview`（结果前 300 字，bash 取末尾 300 字）和 `durationMs`。
- 事件里已经有的、界面可以直接用的：`thinking_delta/end`（打工和主模型都有）、`assistant_delta/end`（工具调用之间的"旁白"）、`tool_start.args`、`worker_run`、每条事件的 `ts`。
- **新增主模型工具 `update_plan`（已决定要做）**：参数 `{ items: { text: string; status: 'pending' | 'in_progress' | 'done' }[] }`，每次调用**整体替换**清单（模型不需要记 id，便宜模型也不会出错）。校验：最多 12 项，每项 ≤ 120 字，同时最多一项 `in_progress`，违反时返回错误文字让模型改。通过后发 `plan` 事件，工具返回"计划已更新"。清单不单独存储，界面取最后一个 `plan` 事件。主模型提示词里加一段：开始动手前先调用 `update_plan` 列 3 到 8 步，每做完一步更新状态，全部 `done` 前不要收尾。

### S3 附件

- 两步上传，避免 base64 撑大 JSON：
  1. `POST /api/attachments`，请求体就是文件的原始字节，文件名放在请求头 `x-filename`（URL 编码）。返回 `{ id, name, mime, size, kind }`。文件先放暂存目录 `~/.codingbot/attachments-staging/`，超过 24 小时清理。
  2. 创建任务 / 发消息时带 `attachmentIds: string[]`。服务端把文件移到 `~/.codingbot/tasks/<任务id>/attachments/`。**不写进用户的项目目录**，不会进 git 改动。
- 限制：图片单个 ≤ 5 MB，其它文件单个 ≤ 10 MB，每条消息 ≤ 8 个。上传时边读边数，超限立即断开。
- 类型判断看文件头（魔数），不信浏览器给的类型。图片只收 png / jpeg / gif / webp；**svg 不当图片**（里面能带脚本），按普通文本文件处理，下载时一律 `Content-Disposition: attachment` 加 `X-Content-Type-Options: nosniff`。
- 文件名：去掉路径部分，限制字符和长度，落盘用 id，不用用户给的名字。
- 怎么给模型看：
  - 图片：主模型支持看图（`input` 含 `image`）时，作为 pi 的 `images` 传给 `session.prompt`。**不支持就拒绝发送并提示"当前主模型不能看图，请换一个支持看图的模型"，不静默丢弃。**
  - 文本/代码类文件：在消息里附上"[附件] 文件名 → 绝对路径"，并把前 20000 字符内联给主模型。
  - 打工模型：看不到图片。主模型必须在工单里用文字描述图片要点；文件用绝对路径，打工模型用 `read` 读（读取不需要审批，也不会写进项目）。
  - PDF、Word 等二进制：只保存并给路径，**不做文字提取**（这一版不做，会在界面标明）。
- 模型能力（**已决定：由用户自己配置，默认不能看图**）：`CustomModel` 增加可选 `input?: ('text'|'image')[]`，缺省按 `['text']`。设置页每个模型加一个"支持看图"勾选框，旁边小字："勾选后会把图片发给该模型，模型或中转站不支持时请求会报错。"内置 provider 的模型沿用 SDK 里的 `input`。不替用户改现有配置：用户自己去勾选 `claude-sonnet-5-5`。
- 落盘：事件里只存元数据 `{id,name,mime,size,kind}`，不存字节。pi 自己的会话文件会包含图片的 base64，会话变大是已知代价，靠上下文压缩兜底。

### S4 可靠性验证

见第 5 节。

## 3. 契约（web 按这个做）

新增事件（都在 `server/src/types.ts` 的 `UiEvent` 里，web 通过 `web/src/types.ts` 自动拿到）：

```ts
// 断线重试进度。scope=worker 时带 runId。
{ t: 'retry'; scope: 'supervisor' | 'worker'; runId?: string;
  phase: 'wait' | 'recovered' | 'gave_up';
  attempt: number; maxAttempts?: number;
  delayMs?: number; retryAt?: number;   // retryAt 是毫秒时间戳，界面用它做倒计时
  reason: string;                        // 给人看的短句，如"网络连接中断""上游服务繁忙"
  detail?: string }                      // 原始错误，折叠显示
```

- `phase: 'wait'`：显示"网络/上游中断：{reason}，第 {attempt} 次重试，{倒计时} 秒后"。
- `phase: 'recovered'`：条幅消失，补一行"已恢复"。
- `phase: 'gave_up'`：条幅变红，提示"已等待 N 分钟仍未恢复，网络好了点「继续」"。
- 任务状态仍是 `running`，**不新增状态值**，避免影响侧边栏。

```ts
// 主模型的任务清单。界面取任务里最后一个 plan 事件整体渲染。
{ t: 'plan'; items: { text: string; status: 'pending' | 'in_progress' | 'done' }[] }
```

扩展：

```ts
{ t: 'tool_end'; ...; preview?: string; durationMs?: number }
{ t: 'user'; text: string; attachments?: AttachmentMeta[] }
type AttachmentMeta = { id: string; name: string; mime: string; size: number; kind: 'image' | 'text' | 'binary' }
```

接口：

- `POST /api/attachments`：原始字节，`x-filename`。返回 `AttachmentMeta`。
- `GET /api/tasks/:id/attachments/:attId`：图片缩略图和下载，只返回属于该任务的文件。
- `POST /api/tasks` 和 `POST /api/tasks/:id/messages` 增加可选 `attachmentIds`。
- `GET /api/models` 的每个模型增加 `input: ('text'|'image')[]`，输入框据此决定能不能贴图。

## 4. web 工作（交给另一个 AI）

1. **输入框附件**（`Composer.tsx`）：粘贴图片（`paste` 事件里的 `clipboardData.files`）、拖拽文件、"+"选择文件；缩略图条，可删除；上传中有进度，失败可重试；当前主模型不能看图时，贴图给出明确提示。桌面版（Electron）里拖拽路径要走上传，不要直接读本地路径。
2. **时间线里显示附件**：用户消息下的缩略图/文件卡片，点开大图预览。
3. **打工卡片重做**（`WorkerRunCard.tsx`）：
   - 顶部一行实时状态：正在做什么（"正在编辑 src/a.ts"、"运行 npm test"、"思考中 12 秒"、"等待模型响应"）、已用步数、已用时间、最后活动时间（超过 30 秒没动静就标黄）。
   - 思考内容可展开（`thinking_delta` / `thinking_end` 已经有）。
   - 工具调用之间的旁白（`assistant_delta`）当作进度文字显示。
   - 每个工具调用一行：图标 + 人话摘要（读/改/运行 + 文件或命令）+ 耗时 + 结果摘要 `preview`，失败标红。
   - 重试条幅（第 3 节）。
4. **任务清单**：任务页顶部渲染最后一个 `plan` 事件（待办 / 进行中 / 完成三种图标，进行中的一项有动效），旁边显示"3/5 完成"。没有 `plan` 事件时不显示这一块。工单列表（`workerRuns`）保留在下面。
5. **"继续"按钮**：任务状态是 `error` 或 `aborted` 时显示，点击发"继续"。
6. 设置页（`SettingsDialog.tsx`）：每个模型一个"支持看图"勾选框；新建模型勾选"支持思考"时，最大输出默认填 32768。
7. `ModelPicker.tsx` 的 `pickLevel` 加 `role` 参数，打工模型默认 `low`（见第 6 节）。

## 5. 可靠性验证（回答"能不能保证和 Codex / ZCode 一样"）

不能保证，所以要有证据。验证分三层，**每一层的结果都要写进文档，包括失败的**：

1. **故障注入测试**（自动化，进 `npm test -w server`）：用假模型和假会话，覆盖——网络断开后恢复、连续 429、5xx、中转站特有文案、永久性错误不重试、退避期间点中止、恢复后又失败、重启时有工单在运行、卡住不出字、工具返回超大输出、工具抛异常、打工模型一直不返回。
2. **混沌代理 + 真实模型**：写 `server/scripts/chaos-proxy.mjs`，放在中转站前面，按设定随机断连、延迟、返回 502/429、截断流。让真实任务在这种环境下跑完，统计"自动恢复成功率"和"额外花费"。
3. **真实任务集**：10 到 15 个有代表性的任务（新建页面、修 bug、加测试、小重构、带图的需求），每个任务各跑一次"主+打工"和一次"单个强模型直接做"，记录通过率、花费、用时。**没有这张对比表，就不能说效果接近 Codex。**

已知差距（按公开资料和一般了解写的，不是本次逐项核实的）：

- Codex 有操作系统级沙箱。本项目的权限是工具调用层面的审批加 git worktree 隔离；用户选"完全访问"或批准了一条命令后，命令就拥有用户的全部权限。
- Codex 的提示词和工具格式针对它自己的模型调过很久。本项目的提示词只在 Claude Sonnet 5.5 和 DeepSeek V4.1 Flash 上跑过一轮（真实端到端 39 项检查，约 0.023 美元），样本很小。
- 打工模型是便宜模型，单步质量上限由它决定，靠主模型验收兜底。这个架构的价值是省钱，不是比单个强模型更准。
- 以上对第二轮新增功能（审批、压缩、合并、记忆）都还没有用真实模型验证过。

## 6. 用户已经做的决定（不要再问用户）

1. 打工模型能思考时，默认思考强度 `low`（主模型默认不变）。只影响新选模型时的默认值，不改用户已保存的选择。实现在 `web/src/components/ModelPicker.tsx` 的 `pickLevel`，加一个 `role: 'supervisor' | 'worker'` 参数：打工且模型支持 `low` 时返回 `low`，否则沿用现有逻辑。
2. 要做 `update_plan`（主模型可见任务清单），见 S2。
3. 应用重启后**不**自动续跑，只给"继续"按钮，见 S1。
4. 模型是否能看图由用户在设置页勾选，默认不能，见 S3。
5. 模型的 `maxTokens`：设置页新建**支持思考**的模型时，"最大输出"默认填 32768（不支持思考的仍是 8192）。已有模型不动。

## 7. 顺序和验收

顺序：S1（断线自愈）→ S2（进度数据）→ S3（附件）→ 第 5 节验证。web 端和 server 端并行，以第 3 节契约为界。

验收：
- 拔网线 / 让代理断连 60 秒，主模型和打工模型都能在恢复后接着做，界面全程能看到倒计时，任务没有变成 error。
- 断连超过 30 分钟，任务变 error，点"继续"能接着做。
- 重启服务后没有任何工单还显示"运行中"。
- 贴一张图，主模型能描述它；主模型不能看图时，发送被拒绝并有明确提示；图片和文件都不会出现在项目目录的 git 改动里。
- 打工模型运行时，用户能在界面上说出它此刻在做什么，不需要读命令列表。
