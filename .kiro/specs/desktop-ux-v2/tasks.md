# 第二轮任务清单

> 顺序依据：桌面壳先做，因为文件夹选择、通知依赖它，而且有了 Electron 才能截图核对界面。每个阶段结束：类型检查 + 全部测试 + 截图 + 提交。
> 开工前需要用户回答 `docs/open-questions.md` Q20–Q23（或回复"按建议"）。

## 阶段 A：桌面壳
- [ ] A1 后端：支持随机端口并报告给父进程；托管 `web/dist`；`tsc` 编译产物能独立运行（不依赖 tsx）。测试：编译后启动，`/` 返回页面，`/api/settings` 正常。
- [ ] A2 `desktop/` 工程：Electron 45.5.0 主进程、preload、单实例、无边框窗口 + 自定义标题栏、服务崩溃页面。
- [ ] A3 preload 白名单接口和 IPC 来源检查（见 design 1.2）。测试：非本应用来源的 IPC 调用被拒绝。
- [ ] A4 在 Electron 内置 Node 下跑一遍后端测试集，记录结果。
- [ ] A5 截图脚本 `desktop/scripts/screenshot.mjs`，截首页、任务页、设置，存 `docs/screenshots/`。

## 阶段 B：项目与任务列表
- [x] B1 数据：`TaskRecord` 新字段 + 读取旧文件时补默认值 + `PATCH /api/tasks/:id` + `GET /api/projects` + `recentProjects`。（后端此前已完成；前端已接线）
- [x] B2 侧栏：项目分组、无项目任务区、搜索、"显示更多"、置顶区。（截图 01-home/02 已验证渲染）
- [x] B3 任务菜单：重命名（原位编辑）、置顶、归档、删除、在资源管理器中打开；右键同样。（jsdom 测试覆盖重命名/置顶）
- [x] B4 输入卡片项目下拉：最近项目 + 打开文件夹（桌面原生选择框，网页降级为手填）。（网页降级有测试；桌面选择框未逐一点击）
- [x] B5 Ctrl+N；任务完成 / 等待确认时的系统通知和侧栏未读提示。（store 已实现，未在真实窗口触发通知）

## 阶段 C：会话页
- [x] C1 Markdown + 代码高亮 + 复制按钮（不渲染原始 HTML，测试覆盖注入）。（markdown.test.tsx 6 个用例通过）
- [x] C2 思考事件与"正在思考 / 思考 · N 秒"组件。（前端与时间线测试通过；后端 runner.test.ts 用 fauxThinking 证明主/工都落成 thinking_delta/thinking_end，带全文与耗时）
- [x] C3 动效（消息进入、展开收起、状态点），`prefers-reduced-motion` 降级。（styles.css 已实现，无自动化视觉断言）
- [x] C4 工具调用收成摘要行；"回到最新"按钮；运行中发送键变"停止"。
- [x] C5 改动面板（`GET /api/tasks/:id/changes`）。（组件已接线；未截图验证面板内容）
- [x] C6 合并到原分支（`POST /api/tasks/:id/merge`），测试：原目录脏时拒绝、正常合并、冲突时完整回滚。（后端 gitOps 测试此前通过；界面未点合并）

## 阶段 D：权限模式
- [ ] D1 先验证：`tool_call` 钩子能拦截、能 await、`noExtensions` 是否屏蔽 `extensionFactories`、`ToolCallEvent` 字段名。写进 design 后再实现。
- [x] D2 后端审批流（事件、接口、`waiting` 状态、中止时自动拒绝、"本任务内都允许"）。（server permissions.test.ts 13 个通过）
- [x] D3 前端：模式切换（完全访问二次确认）、审批卡片、拒绝反馈。（jsdom 测试覆盖）
- [ ] D4 测试：三档各自的放行 / 询问规则；拒绝后打工继续；中止时不卡死；真实模型端到端加一个审批场景。（前三项后端已测，真实模型场景未做）

## 阶段 E：上下文与记忆
- [x] E1 压缩事件、用量接口、手动压缩；faux 小窗口测试证明自动压缩确实触发。（后端此前已验证）
- [x] E2 输入框上下文圆环 + 明细 + 压缩按钮；会话里的压缩提示。（截图 02/03 可见圆环比例）
- [x] E3 项目记忆：`propose_memory` 工具 + 确认卡片 + 设置页"记忆"。（设置页截图可见；后端全流程已由 runner.test.ts 端到端验证：提议→拒绝不写→再提议→同意写入→下一轮系统提示带上）
- [x] E4 自定义 provider 表单补"上下文长度要填准"的说明。（SettingsDialog 已加红字提示 + 输入框占位“上下文长度（按模型真实上限填）”；仅文字，无自动化断言）

## 阶段 F：安装包
- [ ] F1 electron-builder NSIS 打包；验证 asar 里 wasm 能加载。
- [ ] F2 在干净环境（没装 Node）安装并跑通一个任务；README 写安装说明和 SmartScreen 提示。
