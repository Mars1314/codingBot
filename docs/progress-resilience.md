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
