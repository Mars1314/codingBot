# 文档索引

运行和打包方法见仓库根目录的 [README.md](../README.md)。

## 现在的状态（2026-12-01）

- 功能：第一轮（网页版）、第二轮（桌面版 + 交互）、断线自愈 / 进度可见 / 附件、网络代理都已做完。
- 测试：server 293、web 124、desktop 5，全部通过；三个包类型检查和构建通过；两个免密钥自检脚本（live-check、dev-check）通过。
- 真实模型验证（claude-sonnet-5-5，经中转站）：附件、任务清单、工人断网 90 秒后在同一会话续做、退避等待中中止，见 [REVIEW-and-todo.md](REVIEW-and-todo.md) 第 6 节。
- **还没有的**：带队和单干的对照实验（R6，要花钱，等你给预算）、许可证（R4，等你选）、新界面的截图。

## 现行文档（先读这些）

| 文件 | 内容 |
|---|---|
| [REVIEW-and-todo.md](REVIEW-and-todo.md) | 总工审查：发现的问题、修了哪些、还剩什么、给执行 AI 的任务书（R1–R8） |
| [RELEASING.md](RELEASING.md) | 发布新版本：发版步骤、自动更新靠的约定、本机验证更新、提交和 push 的规矩、Mac 版的打包和签名 |
| [mcp-guide.md](mcp-guide.md) | 码班 MCP 使用指南：将 Antigravity / Claude / Cursor 等外部工具接入码班当班头 |
| [01-product.md](01-product.md) | 产品定义：做什么、为什么、怎么管住便宜模型 |
| [open-questions.md](open-questions.md) | 需要用户拍板或实现时必须验证的问题 |
| [eval/](eval/) | 可靠性验证：方案、任务集、混沌断网结果、小任务集结果 |
| [probes/verify-real.mjs](probes/verify-real.mjs) | 用真实模型逐项核对附件、清单、断网恢复、中止的验收脚本 |

## 历史记录（做过的轮次，按时间）

这些文件记录当时的计划和进度，其中的「待做」「已知问题」可能已经过时，以 REVIEW-and-todo.md 为准。

| 文件 | 内容 |
|---|---|
| [00-research-notes.md](00-research-notes.md) | 价格、开源项目对比、pi SDK 已验证的用法、界面色值 |
| [`.kiro/specs/supervisor-worker/`](../.kiro/specs/supervisor-worker/requirements.md) | 第一轮的需求、设计、任务清单 |
| [executor-prompt.md](executor-prompt.md) | 第一轮粘贴给执行模型的开工指令 |
| [probes/RESULT.md](probes/RESULT.md) | 第一轮真实模型冒烟和端到端结果（39 项检查，约 $0.023） |
| [`.kiro/specs/desktop-ux-v2/`](../.kiro/specs/desktop-ux-v2/requirements.md) | 第二轮：桌面版 + 交互对齐 ZCode 的差距分析、需求、设计、任务 |
| [HANDOFF-round2.md](HANDOFF-round2.md) / [HANDOFF-round2b.md](HANDOFF-round2b.md) | 第二轮的交接和前端接线情况。注意：「重启后任务改记为 idle」已被下面一轮改成 error |
| [HANDOFF-resilience-attachments.md](HANDOFF-resilience-attachments.md) | 断线自愈、进度可见、附件的方案和契约 |
| [executor-tasks-resilience.md](executor-tasks-resilience.md) | 上面这一轮给执行 AI 的任务书（S0–S4、W1–W5） |
| [progress-resilience.md](progress-resilience.md) | 上面这一轮执行 AI 写的逐包报告 |
| [screenshots/](screenshots/) | 2026-11-27 的界面截图，早于打工卡片重做、清单、重试条幅，不代表现在的样子 |

## 约定

- 结论分三种标记：【已验证】本机跑过；【文档】只读了官方文档；【未验证】没试过。实现时遇到【未验证】必须先验证。
- 价格和模型名随时间变化，使用前以官方页面为准。
- 执行模型遇到没写清的地方，写进 `open-questions.md`，不要自己猜。
