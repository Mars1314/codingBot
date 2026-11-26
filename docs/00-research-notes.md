# 调研记录（2026-11-26）

> 目的：存档。后续任何人（包括便宜模型）接手前先读这份，避免重复调研。
> 标记：【已验证】= 我在本机跑过探针代码；【文档】= 只读了文档；【未验证】= 没试过。

## 1. 产品一句话

前沿模型（主模型/总工）负责拆工单、定验收、审查；便宜国产模型（打工模型）在隔离目录里干具体编码。多个任务可同时进行，每个任务会话完全隔离。界面参考 ZCode 桌面端截图。

## 2. 成本依据（官方标价，每百万 token，USD）

| 模型 | 输入 | 缓存命中 | 输出 | 来源 |
|---|---|---|---|---|
| Claude Opus 5.5 | 4 | 0.20 | 20 | [Anthropic 定价页](https://platform.claude.com/docs/en/about-claude/pricing) |
| DeepSeek Flash（高峰） | 0.30 | 0.006 | 1.20 | [DeepSeek 定价页](https://api-docs.deepseek.com/quick_start/pricing) |
| DeepSeek V4 Pro（高峰） | 1.32 | 0.044 | 3.96 | 同上 |

DeepSeek 非高峰半价（高峰：工作日 UTC 01-04、06-10，节假日全天非高峰）。
pi SDK 内置目录里的价格与上表一致【已验证】。
之前给出的"监督模式约为总工独做的 30%~70%"是按假设估算的，没有实测，必须用真实任务做对照后才能对外宣称。

## 3. 现成开源 harness 对比

| 项目 | 许可 | 语言 | 结论 |
|---|---|---|---|
| [earendil-works/pi](https://github.com/earendil-works/pi) | MIT | TS | **选作引擎**。有 SDK，可在进程内创建多个相互独立的 agent 会话，每个会话可指定不同模型，43 个内置 provider（含 deepseek、zai、moonshotai、minimax、anthropic、openrouter）。npm 包 `@earendil-works/pi-coding-agent@1.6.1`，要求 Node >= 22.19 |
| [zai-org/ZCode](https://github.com/zai-org/ZCode) | Apache-2.0 | TS/Electron | 截图里的界面就是它。**只当 UI 风格参考，不当底座**：提交历史被压成 2 个 commit、issues 关闭、PR 仅限协作者、2026-09 出过上传整个工作区含 git 历史的事件（官方已道歉并移除，见 [TNW](https://thenextweb.com/news/zai-zcode-open-source-commit-history-security-assessment)）。代码约 100 万行，不适合改 |
| [generalaction/emdash](https://github.com/generalaction/emdash) | Apache-2.0 | TS | 并行 agent + git worktree 的桌面应用，可参考 worktree 管理思路，但它调度的是外部 CLI，没有"主模型监督打工模型" |
| [aaif-goose/goose](https://github.com/aaif-goose/goose) | Apache-2.0 | Rust | 有 lead/worker，但是同一会话内按轮次切换模型，不是"主模型派工单给独立打工会话" |
| [anomalyco/opencode](https://github.com/anomalyco/opencode) | MIT | TS | 子 agent 的模型在 agent 配置里写死，调用时不能按次指定（见其 issue #6651、#26536） |

结论：没有现成项目直接满足需求。做法是用 pi SDK 当引擎，自己写调度层 + 前端。

## 4. 已验证的 pi SDK 用法（Windows，Node 22.19，pi 1.6.1）

探针脚本保存在 `docs/probes/`，可直接 `node` 运行（需先在同目录 `npm i @earendil-works/pi-coding-agent@1.6.1 typebox@1.3.27`）。

1. 【已验证】`ModelRuntime.create({ authPath, modelsPath })` 之后：
   - `getProviders()` 返回 43 个 provider；`getModels(providerId)` 返回模型，字段含 `id,name,api,baseUrl,provider,reasoning,thinkingLevelMap,input,cost,contextWindow,maxTokens`。
   - 内置模型示例：`deepseek/deepseek-flash`、`deepseek/deepseek-v4-pro`、`zai/glm-5.3`、`moonshotai/kimi-k2.7-code`、`minimax/MiniMax-M3`、`anthropic/claude-opus-5-5`。
2. 【已验证，复核过】`hasConfiguredAuth(providerId)` 无 key 时为 false；`await setRuntimeApiKey(providerId, key)` 后为 true。**但它只在内存生效**：再调用 `await settleCredentialWrites()` 后 `auth.json` 仍是 `{}`，用同一目录新建 `ModelRuntime` 实例后 `hasConfiguredAuth` 又变回 false（`probe5.mjs`）。所以"配置要保存"必须由我们自己存 key，并在启动时对每个 provider 调用 `setRuntimeApiKey`。
3. 【已验证】`registerProvider(id, { name, baseUrl, api, models:[…] })` 可注册自定义 OpenAI 兼容端点（`api: "openai-completions"`），注册后需再 `setRuntimeApiKey` 才算有鉴权。
4. 【已验证】`createAgentSession({ cwd, agentDir, modelRuntime, model, thinkingLevel, tools, customTools, resourceLoader, settingsManager, sessionManager })`：
   - `tools` 是白名单，**自定义工具的名字必须也写进 `tools`，否则不激活**。
   - `DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions:true, noSkills:true, noPromptTemplates:true, noThemes:true, appendSystemPrompt:[…] })` 后需 `await reload()`；`appendSystemPrompt` 和 cwd 下的 `AGENTS.md` 都会进系统提示。
   - `SessionManager.create(cwd, sessionDir)` 落盘为 JSONL；`SessionManager.open(file)` 可恢复，恢复后消息数正确。
5. 【已验证】`defineTool({ name, label, description, parameters: Type.Object({...}), executionMode:"sequential", execute(toolCallId, params, signal) })`。`Type` 从 **`typebox`** 包导入。【已验证】`@earendil-works/pi-ai@1.6.1` 根入口运行时 `Type` 为 `undefined`（`probe5.mjs`），而 pi 仓库 main 分支的示例写的是从 pi-ai 导入，二者对不上，应以已安装的 1.6.1 为准，且依赖要锁定版本。
6. 【已验证】主→工链路：主模型调用 `dispatch_worker` 工具，工具内部 `createAgentSession` 起一个独立打工会话，打工会话用 `write` 工具写出文件，工具返回打工的最后一条文本给主模型。事件类型：`agent_start, turn_start, message_start, message_update, message_end, tool_execution_start, tool_execution_end, turn_end, agent_end, agent_settled`。
7. 【已验证】`getSupportedThinkingLevels(model)` 从 `@earendil-works/pi-ai` 导入，可用来渲染"思考强度"下拉。
8. 【文档】费用：assistant 的 `message_end` 事件里 `message.usage.cost.total`；`session.getSessionStats().cost` 为会话累计。
9. 【文档】pi 没有权限系统，工具以当前用户权限运行（见其 [security.md](https://raw.githubusercontent.com/earendil-works/pi/main/packages/coding-agent/docs/security.md)）。git worktree 只是目录隔离，**不是安全边界**。

## 5. 未验证项（实现时必须先验证，不能假设）

- 真实 API 调用：探针用的是 pi 自带的 faux（脚本化）模型，费用恒为 0。真实费用累计、真实 DeepSeek/GLM 的工具调用是否稳定，都没测。
- `session.abort()` 能否在 `dispatch_worker` 里经 `signal` 级联中止打工会话（探针里写了监听但没触发过）。
- 同一进程里同时跑多个任务（多个主会话 + 多个打工会话）的稳定性。
- Windows 上 pi 的 `bash` 工具依赖 Git Bash（本机已装 git 2.48.1，路径需确认）；或改用 `powershell` 工具（见 pi 的 windows.md）。
- 探针输出里中文乱码是 Windows 控制台默认 GBK 造成的【已验证】：先执行 `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8` 再运行，工单标题"写 hello.txt"和汇报都正常显示。但打工模型写出的**中文文件内容**是否在磁盘上保持 UTF-8，还没测（tasks 5.4）。

## 6. 界面参考（来自 ZCode 的 `packages/ui/src/styles.css`，深色主题）

截图布局：左侧栏（新建任务 / 自动化 / 插件市场 / 项目与任务列表 / 底部用户与设置）；主区居中大标题（"晚上好呀，今天辛苦啦"），下方输入卡片：第一行"项目选择 / 分支 / worktree 开关"，中间输入框，底行左侧"+""权限模式"，右侧"模型选择""语音""发送"，输入框下方是几个快捷入口 chip。

色值（Tailwind neutral 色板）：
- 主背景 `neutral-900`，侧栏 `neutral-950`，卡片/输入框/弹层 `neutral-800`
- 文字 `neutral-200`，次要文字为其 60% 透明度
- 边框 `neutral-50` 的 10% 透明度；hover/选中 `white` 的 10%；表面 `white` 的 5%；用户消息气泡 `white` 的 8%
- 品牌色 `sky-500`；成功 `green-500`；错误 `red-500`；警告 `yellow-500`
- 基础字号 14px，字号层级为 14±(1,2,4)px
- 圆角偏大（卡片约 12-16px），无明显投影

## 7. 参考链接

- pi SDK 文档：https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md
- pi 模型配置：https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md
- pi Windows：https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/windows.md
