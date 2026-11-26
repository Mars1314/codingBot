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

---

# 端到端：用最终应用 + 真实模型（2026-11-27）

脚本 `server/scripts/e2e-real.mjs`。它启动真实的服务，**只通过应用自己的 HTTP 接口**完成配置、建任务、中止、重启和追问，用的是和冒烟相同的中转站与模型（主 `claude-sonnet-5-5`，工 `deepseek-v4.1-flash`，思考均为关闭）。数据目录和测试项目都在临时目录，结束后删除；key 只通过环境变量传入，已扫描确认不在任何文件和 git 历史里。

**结果：39 项全部 PASS，合计约 $0.023（按脚本里填的单价估算），预算上限 $0.6。**

## 场景

- **任务 A**：一个 git 项目，`math.js` 里 `add` 写成了 `a - b`，`node test.js` 失败。要求修复，不许改 `test.js` 和其它文件。
- **任务 B**：非 git 目录，要求打工依次写 10 个各 80 行的文件。与 A **同时**启动，等打工开始写第一个文件后中止。
- 然后重启服务，给 A 追问一句。

## 验证到的事实

| 项 | 观察 |
|---|---|
| 配置 | 通过接口添加自定义 provider、保存 key 和设置；接口响应里找不到完整 key；两个模型显示为已配置密钥 |
| 默认模型 | 创建任务时请求里没带模型，两个任务的快照都等于设置里的默认值 |
| 主模型行为 | 先 `read` 了 `math.js` 和 `test.js`，再 `dispatch_worker`（files 限定为 `math.js`），没有自己改文件；打工汇报后调用 `run_check`，退出码 0 后才给总结 |
| 打工模型行为 | `ls/cat` 看文件 → `edit` 只改 `return a + b` → 运行 `node test.js` 验证 → 按格式汇报 |
| 独立验证 | 我在脚本里自己在 worktree 重新跑了 `node test.js`，通过；`git status` 显示只改了 `math.js`；原项目目录 `git status` 为空 |
| 并发与中止 | 中止 B 时 A 仍在运行；B 的工单记为 aborted，之后没有新事件；A 不受影响，正常结束 |
| 重启 | 设置、两个 key、两个任务及其状态都在；无需重填 key |
| 追问 | 重启后追问 A，真实模型准确回答"只改了 `math.js`，把 `a - b` 改成了 `a + b`"，说明会话上下文被恢复；事件序号从重启前接着往后；没有再派工；费用累加在原任务上 |

## 费用观察

任务 A：主 $0.0114，工 $0.0013，合计约 $0.0127。**主模型的费用约是打工模型的 9 倍。** 这个任务太小，主模型光是读文件、写工单、读汇报就占了绝大部分。它印证了产品文档里的判断：省钱只会出现在工单足够大、打工模型要反复读写很多代码的任务上。小任务让主模型直接做反而更便宜。

## 过程中发现并澄清的事

1. 检查脚本最初用文件哈希判断 `test.js` 有没有被改，误报失败。原因是 **Windows 上 git 检出会做换行转换，worktree 里的文件与原目录哈希不同**（已用不调用模型的小脚本验证）。改成用 `git diff` 判断后正确。对用户的含义：worktree 里的文件换行可能与原目录不同，一般无害。
2. 对话记录里中止后出现了一个多余的 `run_check` 调用，我一度怀疑中止会让主模型多跑一轮或多开一个打工会话。写了两个会失败的测试去验证（中止后脚本里剩下的回复不被消耗；同一条消息里两个派工，中止第一个后第二个不启动打工），**两个在现有代码上都通过**，说明应用行为是对的：被中止后剩余的工具调用只是被 pi 标记为出错跳过。这两个测试留作回归测试。

## 没有覆盖的

- 只有一个简单任务，不能说明复杂任务、大项目或多个工单依赖时的表现。
- 没有"总工独做"的对照，**不能据此说监督模式省钱**。
- 同时只跑了 2 个任务；并发上限默认 3，更多任务没测过。
- 没测打工模型不遵守"只改允许的文件"时的行为（本次它遵守了）。
- 中文文件内容的 UTF-8 读写在冒烟的 T3 验证过，本次端到端没有再测。
