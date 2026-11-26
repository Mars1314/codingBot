# 文档索引

**当前状态（2026-11-26）**：调研和 spec 已完成，Q1~Q3 已决定并写入 spec，仓库里还没有任何业务代码。
**阶段 S 真实模型冒烟已完成，T1~T4 全部 PASS**（`probes/RESULT.md`），但样本小、有边界，见该文件"结论的边界"。
**实现进度（2026-11-26）**：`tasks.md` 的阶段 0 到 4 和 5.5 已完成并提交（后端 51 个测试、前端 23 个测试、两边类型检查和构建都通过）。运行方法见仓库根目录的 [README.md](../README.md)。
**还没做 / 没验证**：
1. ~~阶段 5.1–5.4 用最终应用加真实模型跑完整任务~~ 已完成：`server/scripts/e2e-real.mjs`，39 项 PASS，合计约 $0.023，结果与边界见 [probes/RESULT.md](probes/RESULT.md) 的“端到端”一节。**仍然没有的**：复杂任务的表现，以及“总工独做”的对照实验，所以省钱效果仍未验证。
2. 界面**没有在真实浏览器里目视检查过**（本机没有浏览器），见 Q17。
3. 更换已暴露的 key，见 Q14。

## 阅读顺序

| 顺序 | 文件 | 内容 | 谁读 |
|---|---|---|---|
| 1 | [01-product.md](01-product.md) | 产品定义：做什么、为什么、怎么管住便宜模型、分几期 | 所有人 |
| 2 | [00-research-notes.md](00-research-notes.md) | 价格、开源项目对比、pi SDK 已验证的用法、未验证项、界面色值 | 开发者 |
| 3 | [open-questions.md](open-questions.md) | 需要用户拍板或实现时必须验证的问题 | 用户、开发者 |
| 4 | [`.kiro/specs/supervisor-worker/requirements.md`](../.kiro/specs/supervisor-worker/requirements.md) | 第一期的需求和验收 | 执行模型 |
| 5 | [`.kiro/specs/supervisor-worker/design.md`](../.kiro/specs/supervisor-worker/design.md) | 技术栈、目录、类型、接口 | 执行模型 |
| 6 | [`.kiro/specs/supervisor-worker/tasks.md`](../.kiro/specs/supervisor-worker/tasks.md) | 按顺序执行的任务清单 | 执行模型 |
| 7 | [executor-prompt.md](executor-prompt.md) | 粘贴给便宜模型的开工指令 | 用户 |
| 8 | [`.kiro/specs/desktop-ux-v2/`](../.kiro/specs/desktop-ux-v2/requirements.md) | **第二轮**：桌面版 + 交互对齐 ZCode（现状差距、需求、设计、任务） | 所有人 |
| **9** | **[HANDOFF-round2.md](HANDOFF-round2.md)** | **第二轮的权威进度：做完了什么、没做什么、环境坑、验收标准。接手先读它** | **接手的 AI** |
| - | [probes/](probes/) 与 [probes/RESULT.md](probes/RESULT.md) | 已跑通的探针脚本和结果（含真实模型冒烟） | 开发者 |

## 约定

- 文档里的结论分三种标记：【已验证】本机跑过；【文档】只读了官方文档；【未验证】没试过。实现时遇到【未验证】必须先验证。
- 价格和模型名随时间变化，使用前以官方页面为准。
- 执行模型遇到 spec 没写清的地方，写进 `open-questions.md`，不要自己猜。
