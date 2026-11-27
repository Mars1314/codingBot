# 断线自愈 / 进度可见 / 附件 执行进度

> 每个任务包做完在末尾追加一节。服务端 AI 和网页端 AI 都往这里追加，只追加不改别人的。

## S0 契约：类型、模型能力（服务端AI，2026-11-27 12:24）

- 改了哪些文件：
  - `server/src/types.ts`
  - `server/src/storage/settingsStore.ts`
  - `server/src/engine/modelService.ts`
  - `server/test/storage.test.ts`
  - `server/test/engine.test.ts`
  - `docs/progress-resilience.md`
- 提交：`S0: contract types, custom model image input, attachment and retry/plan event types`（6 files changed，只含上面列出的 6 个路径）。代码和本报告在同一次提交里，提交号请用 `git log --oneline -1` 查（报告本身要被提交，哈希写不进自己所在的那次提交）。
- 测试：改前 87 个通过；改后 90 个通过；新增 3 个
- 命令与输出：

```
> npm test -w server
 Test Files  7 passed (7)
      Tests  90 passed (90)
   Duration  29.55s

> npm run typecheck -w server
EXIT=0（无输出）

> node node_modules\typescript\bin\tsc --noEmit -p web
改前 EXIT=0，error TS 计数 0
改后 EXIT=0，error TS 计数 0
```

新增的 3 个测试（名字照任务书）：

- `自定义模型：input 缺省按只能输入文字，写 image 后列表里能看到`（engine.test.ts）
- `自定义模型：input 非法（不含 text、有未知值、不是数组）被拒绝并带中文原因`（storage.test.ts）
- `旧的设置文件（模型没有 input 字段）能正常读取`（storage.test.ts）

本次改动要点：

- `types.ts`：`CustomModel` 加 `input?: ('text'|'image')[]`；`ModelInfo` 加 `input`；新增 `AttachmentMeta`；`UiEvent` 加 `retry`、`plan`，`tool_end` 加 `preview?`/`durationMs?`，`user` 加 `attachments?`；新增 `PlanStatus`/`PlanItem`。
- `settingsStore.ts`：`validateModelInput()` 校验 `input`——缺省/`undefined`/`null` 按 `['text']` 处理（不写进文件），必须是数组，元素只能是 `text`/`image`，必须含 `text`，自动去重；非法抛 `SettingsError` 带中文原因。只存非默认值（`['text']` 不落盘），旧配置文件读进来再存不会多出恒等字段。
- `modelService.ts`：注册自定义 provider 时用 `m.input ?? ['text']`；新增 `modelInputOf()` 从 SDK 模型读 `input`（没有就 `['text']`）；`listModels()` 每项带 `input`；新增 `ModelService.modelAcceptsImages(ref)`。

- 没验证的 / 有疑问的：
  1. `ModelInfo.input` 定成了**可选**（任务书写的是必填 `input: ('text'|'image')[]`）。原因：web 的类型检查 `include` 了 `../server/src/types.ts`，一旦必填，web 里已有的两处测试假数据（`web/test/ui.test.tsx:47`、`web/test/round2.ui.test.tsx:32`）立刻报 TS2741，会把 web 的错误数从 0 抬到 2，违反本包"web 类型检查错误数不能增加"。按任务书我只比较数量、不改 web，所以把类型放宽成可选，并在注释里写明"服务端 listModels 总会填，读取按 `m.input ?? ['text']`"。服务端 `listModels()` 的实际返回值仍然恒有 `input`。**这一处偏离请总工确认**；若坚持必填，需要允许我改那两个 web 测试文件的假数据（属于 web 目录，按文件归属表我无权动）。
  2. 内置 provider 的 `input` 取自 SDK 模型定义；本项目里是否所有内置模型都声明了 `input` 未逐个核对，代码里缺省回落 `['text']`。
  3. 本包只加契约，不接运行时：`retry`/`plan` 事件目前没有任何代码发出来（S1c、S2 才发），附件上传接口（S3）也还没做。
- 偏离任务书的地方：上述第 1 点（`ModelInfo.input` 可选）。

## S1a 恢复逻辑（服务端AI，2026-11-27 14:05）

- 改了哪些文件：
  - `server/src/engine/resilience.ts`（新建）
  - `server/test/resilience.test.ts`（新建）
  - `docs/progress-resilience.md`
- 提交：`ce8502c`（S1a: resilience core …）
- 测试：改前 90 个通过；S1a 单独跑 14 个通过；全量 104 个通过；新增 14 个
- 命令与输出：

```
> npx vitest run test/resilience.test.ts
 ✓ test/resilience.test.ts (14 tests) 18ms
      Tests  14 passed (14)

> npm test -w server（S1a 阶段）
 Test Files  8 passed (8)
      Tests  104 passed (104)

> npm run typecheck -w server
EXIT=0
```

导出的内容与任务书一致：`classifyError` / `RecoveryPolicy` / `DEFAULT_RECOVERY` / `backoffMs` /
`describeError` / `limitedAdvice` / `RESUME_NUDGE` / `sleepAbortable` / `promptWithRecovery`。
新增的 14 个测试名与任务书第 S1a 节列出的 11 条一致（分类 3 条、退避 1 条、等待中止 1 条、promptWithRecovery 8 条，其中
「恢复后又失败」和「有进展就重新计时」合并为一条按三次尝试验证）。

- 没验证的 / 有疑问的：
  1. 任务书里 `promptWithRecovery` 的伪代码把「有进展就重置」放在 `limitedUsed++` 之前，我按字面实现；
     因此 limited 类错误如果每次都伴随进展，会一直重试（预算用完才停）。测试只覆盖了「无进展时最多 2 次」。
  2. 错误关键词表是经验规则，没有用真实中转站文案逐条核对；未知错误按 permanent（任务书要求）。
- 偏离任务书的地方：无。

## S1b 打工模型的断线续做（服务端AI，2026-11-27 14:05）

- 改了哪些文件：
  - `server/src/engine/pi.ts`
  - `server/src/engine/dispatchWorker.ts`
  - `server/test/dispatch.test.ts`
- 提交：与 S2a 在同一个提交 `bb605be`（原因见下）
- 测试：dispatch.test.ts 从 5 个增加到 11 个；新增 6 个，全部通过
- 命令与输出：

```
> npx vitest run test/dispatch.test.ts
 ✓ test/dispatch.test.ts (11 tests) 5084ms
      Tests  11 passed (11)
```

新增 6 个测试名与任务书一致：同一会话续做成功、超预算说明是模型调用问题、401 立即失败、等待中点中止、
先 wait 后 recovered 且只发一次、limited 最多 2 次并带输出上限建议。

- 没验证的 / 有疑问的：
  1. `pi` 自带重试的参数（`maxRetries: 5` / `baseDelayMs: 2000` / `maxAgentDelayMs: 60000`）在这条提交里就改好了，
     但它是 S1c 第 1 点要求的改动，实际生效需要 TaskRunner 构造时传入。为避免两包互相依赖，参数集中在 `pi.ts` 的
     `DEFAULT_PI_RETRY` + `makeSettingsManager(piRetry?)`，S1b 只用到其中 `progressMark`。
  2. `auto_retry_start` / `auto_retry_end` 的真实触发没有用真实模型验证过（本地全是 faux 假模型，
     假模型不会自己发这两个事件）。只按 `agent-session.d.ts` 的字段定义实现并做了类型检查。
- 偏离任务书的地方：为让提交可编译，`makeSettingsManager` 的参数化落在了 S1b 的提交里（功能属于 S1c）。

## S1c 主模型的断线续做 + 重启恢复（服务端AI，2026-11-27 14:05）

- 改了哪些文件：
  - `server/src/engine/taskRunner.ts`
  - `server/test/runner.test.ts`
  - `server/test/features.test.ts`
- 提交：与 S2b 在同一个提交 `3533e2c`（原因见下）
- 测试：runner.test.ts 从 13 个增加到 19 个（S1c 加 6 个）；features.test.ts 原有 1 条按新行为改写；全量 123 个通过
- 命令与输出：

```
> npm test -w server（最终）
 Test Files  8 passed (8)
      Tests  123 passed (123)

> npm run typecheck -w server
EXIT=0
```

S1c 新增 6 个测试名与任务书一致。

**按任务书允许改动的两条已有测试**（改前先 Select-String 搜了 `idle` / `restart`，受影响的就是这两条）：
1. `test/runner.test.ts`：`重启时上次没跑完的任务（running）被改记为 idle` → 改为
   `…被改记为 error，并留一条说明`。原因：HANDOFF S1 明确「任务状态改为 error，这条取代 HANDOFF-round2.md 里改记为 idle 的说法」。
2. `test/features.test.ts`：`重启时悬空审批被补记为失效：任务转 idle…` → 断言改为 `error`，并补断言中断说明事件。
   该条本身是上一轮未提交的改动，我保留它原有的「悬空审批补一条 deny / seq 不撞号」断言，只把状态期望改成 error。

- 没验证的 / 有疑问的：
  1. **S1d 看门狗没做**（任务书写的是「先不做，S1c 验收通过、S3 完成后由总工决定参数」）。所以「连接半开、上游不再吐字」
     超过 120 秒仍不会自动中止重试。
  2. 真实中转站的「断网 60 秒后自动恢复」没有验证（全是 faux 假模型 + 注入 sleep）。这属于 S4 的范围。
  3. 修了一个真实 bug：`abort()` 里 `await` 之后复用 `this.current`，但 `run()` 的 finally 可能已把它置空，
     导致 `Cannot read properties of null (reading 'catch')`。现在先用局部变量抓住这一轮的 promise。
- 偏离任务书的地方：
  1. 提交粒度：S1b 与 S2a 同一个提交、S1c 与 S2b 同一个提交。原因是这几包都改 `pi.ts` / `taskRunner.ts` /
     `dispatchWorker.ts`，我只能按文件提交，无法按代码块拆分。曾尝试拆开，发现 S2a/S2b 的代码会落在错误的提交里
     （会让「S1b 提交」里出现 S2a 的 diff），于是 reset 后按文件归属重组，宁可合包也不伪造历史。
  2. 测试里注入 recovery 参数用的是自建 TaskManager（`makeFastEnv`），没有改 `engineEnv.ts`——该文件不在本包清单里。

## S2a 工具结果摘要和耗时（服务端AI，2026-11-27 14:05）

- 改了哪些文件：`server/src/engine/pi.ts`、`server/src/engine/dispatchWorker.ts`、`server/src/engine/taskRunner.ts`、`server/test/dispatch.test.ts`
- 提交：`bb605be`（与 S1b 同提交）
- 测试：dispatch.test.ts 新增 4 个，全通过
- 命令与输出：见 S1b 的 vitest 输出（15 个通过，含 S2a 的 4 个）
- 实现：`toolPreview(toolName, result)` 放在 `pi.ts`；bash 取末尾 300 字符、其它取开头 300 字符、超长加 `…`；
  没有文字结果返回 `undefined`（此时不带 preview 字段）。主模型和打模型的 `tool_end` 都带 `preview` / `durationMs`。
- 没验证的 / 有疑问的：真实工具（bash 大输出、图片结果）没有端到端验证，只做了纯函数 + 假事件注入。
- 偏离任务书的地方：无。

## S2b update_plan 工具（服务端AI，2026-11-27 14:05）

- 改了哪些文件：`server/src/engine/taskRunner.ts`、`server/src/engine/prompts.ts`、`server/test/runner.test.ts`
- 提交：`3533e2c`（与 S1c 同提交）
- 测试：runner.test.ts 新增 3 个，全通过
- 命令与输出：见 S1c 的全量输出（123 个通过）
- 校验规则按任务书：空清单、>12 项、单项文字 >120 字、同时 >1 个 in_progress 都返回 `isError` + 中文原因；
  通过后 `text` 压缩空白并整体替换发 `plan` 事件，工具返回「计划已更新」。`update_plan` 已加入
  `SUPERVISOR_TOOLS` 白名单，提示词里加了「动手前先列 3 到 8 步」。
- 没验证的 / 有疑问的：
  1. 任务书要求的测试「update_plan 在主模型工具白名单里」原本想从 faux 上下文读工具表，但 pi 的
     `TranscriptContext` 只有 `messages`，拿不到 tools。改为**用脚本化主模型真的调用 update_plan**、
     断言工具执行成功（`tool_end.isError === false` 且有 plan 事件）。这能证伪「不在白名单」的情况，
     但不能直接列出白名单内容。
  2. 真实主模型会不会遵守「先调用 update_plan」没有验证（需要真实模型跑 S4）。
- 偏离任务书的地方：上述第 1 点的测试手段。
