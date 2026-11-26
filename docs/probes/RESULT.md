# 探针结果

环境：Windows，Node v22.19.0，npm 11.6.0，git 2.48.1，`@earendil-works/pi-coding-agent@1.6.1`，`typebox@1.3.27`。
运行日期：2026-11-26。运行位置：`%TEMP%\pi-sdk-probe`（**不是仓库内**）。tasks.md 的 0.2 仍需在仓库的 `server` 目录里复跑一次。

注意：Windows 控制台默认 GBK，直接运行会把中文显示成乱码。运行前先执行
`[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`。

| 脚本 | 验证内容 | 结果 |
|---|---|---|
| `probe.mjs` | 列出 provider 与模型；`setRuntimeApiKey` 前后的鉴权状态；`registerProvider` 自定义端点 | 43 个 provider；deepseek 2 个模型；无 key 时 `hasConfiguredAuth` 为 false，设置运行时 key 后为 true；自定义 provider 注册成功且鉴权为 true |
| `probe2.mjs` | `tools` 白名单对自定义工具的影响；`appendSystemPrompt` 与 `AGENTS.md` 是否进入系统提示 | 自定义工具名在白名单里才激活；两种提示都进入系统提示 |
| `probe3.mjs` | Anthropic 模型 ID；各厂商 `thinkingLevelMap` | 含 `claude-opus-5-5`（输入 4、输出 20、缓存读 0.2、缓存写 5）；deepseek、zai 的 `thinkingLevelMap` 各不相同，UI 的思考强度必须用 `getSupportedThinkingLevels(model)` 取 |
| `probe4.mjs` | 主模型调用 `dispatch_worker`，内部起独立打工会话，打工写文件，主模型收到汇报，并恢复会话 | 全部通过：`FILE_WRITTEN "hi from worker\n"`；打工与主会话各有 JSONL 文件；恢复后消息数为 5。使用假模型，费用为 0 |
| `probe5.mjs` | 三项复核 | `Type` 在 pi-ai 根入口运行时为 `undefined`，须从 `typebox` 导入；`setRuntimeApiKey` 后即使 `settleCredentialWrites()`，`auth.json` 仍为 `{}`，新建 `ModelRuntime` 实例后鉴权丢失；中文在 UTF-8 控制台下显示正常 |

## 尚未覆盖

真实模型调用、真实费用、中止级联、多任务并发、Git Bash 工具。见 `open-questions.md` 的 Q5、Q8、Q10 与 tasks 第 5 阶段。

---

# 阶段 S：真实模型冒烟（2026-11-26 22:5x）

脚本 `smoke-real.mjs`，结果 **T1~T4 全部 PASS**，全程花费约 $0.023（脚本按自己填的单价算的）。

## 使用的配置（不含 key）

| 角色 | 模型 | 协议 | baseUrl | 其它 |
|---|---|---|---|---|
| 主 | `claude-sonnet-5-5` | `anthropic-messages` | `https://8888ok.cc`（第三方中转站） | 单价按 Anthropic 官方 2 / 10 / 0.1 / 2.5；思考 off |
| 工 | `deepseek-v4.1-flash` | `openai-completions` | `https://8888ok.cc/v1` | 单价按 DeepSeek 官方高峰价 0.3 / 1.2 / 0.006 / 0；`reasoning: true`；`compat: {"requiresReasoningContentOnAssistantMessages":true,"thinkingFormat":"deepseek"}`；思考 off |

两个模型在这个中转站上都同时支持 Anthropic 和 OpenAI 协议（`relay-check.mjs` 实测，状态码均为 200）。

## 结果

| 项 | 结果 | 数据 |
|---|---|---|
| T1 真实费用 > 0 | PASS | 主 $0.01316，工 $0.00153，合计 $0.01469 |
| T2 打工调用 write 和 bash | PASS | 4 次工具调用，无错误；`bash` 输出了 `smoke-ok`（Windows 上可用） |
| T3 中文 UTF-8 | PASS | `中文.txt` 读回包含 `你好，世界`，无替换字符 |
| T4 中止级联 | PASS | 打工写出 1 个文件后中止；中止后打工会话不再流式输出；之后 4 秒内文件数保持 1 |

场景 A 耗时 41.6 秒，总工最终结论与实际文件一致。

## 结论的边界（不要夸大）

1. **T1 只证明"用量统计链路通了"**。单价是我们在脚本里填的，通过只说明中转站返回了 token 用量、计算正确；**不证明中转站实际扣费与这个数一致**。要对账：对比中转站后台的余额变化和脚本输出的 $0.02347。
2. **T4 证据中等**：只跑了一次，没有"不中止"的对照组，所以"本来也会很快停"不能完全排除。后续由 tasks 2.5 里用假模型写确定性的中止测试补强。
3. `compat` 配置是否必需没有验证（没做去掉它的对照）。先保留。
4. 主模型走中转站时，**一句"只回复 ok"就计了 522 个输入 token**（不带任何工具，`relay-check.mjs` 里 curl 直测），说明中转站或模型侧每次请求额外附加约 500 token；DeepSeek 那条是 33 token，没有这个现象。主模型每次调用都会多这笔开销。
5. 样本很小（1 个简单工单），**不能据此判断便宜模型能否完成真实的复杂工单**，也不能据此判断监督模式是否省钱。那需要第二期的对照实验。
