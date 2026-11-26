# 第二轮设计

> 标记沿用：【已验证】本机跑过；【文档】只看了类型定义或文档；【未验证】要在实现时先验证。

## 1. 桌面壳选型：Electron

| | Electron | Tauri |
|---|---|---|
| 能否直接跑现有后端 | 能，Electron 自带 Node | 不能，要另带一个 Node 运行时 |
| 与 ZCode 一致 | 是（ZCode 就是 Electron） | 否 |
| 安装包大小 | 约 100–150 MB | 小很多，但加上 Node 后优势不大 |
| 本机构建条件 | 只需 npm | 还要装 Rust 工具链 |

结论：Electron。版本 **45.5.0**（2026-11-24 发布，内置 Node 24.22.3、Chrome 156），满足 pi 要求的 Node ≥ 22.19【文档：releases.electronjs.org】。
附带好处：Electron 自带 Chromium，我可以用 `webContents.capturePage()` 自己截图核对界面，解决"本机没有浏览器、界面没人看过"的问题（原 Q17）。

### 1.1 进程结构

```
Electron 主进程 (desktop/main.ts)
 ├─ utilityProcess.fork(server/dist/index.js)   ← 现有后端，单独进程，崩了不拖垮窗口
 │    监听 127.0.0.1 的随机空闲端口，就绪后通过 parentPort 告诉主进程端口号
 └─ BrowserWindow → http://127.0.0.1:<端口>/   ← 后端同时托管 web/dist 静态文件
      preload.ts 通过 contextBridge 暴露 window.codingbot（白名单 IPC）
```

- 后端改动：① 支持 `PORT=0`（随机端口）并把实际端口报给父进程；② 托管 `web/dist`（同源，Host/Origin 检查自然通过）；③ 不再依赖 tsx，打包时用 `tsc` 编译后的 JS。
- 数据目录仍用 `CODINGBOT_HOME` 默认值 `%USERPROFILE%\.codingbot`，网页版和桌面版共用。
- 【未验证】后端在 Electron 的 Node 24 下能否通过现有测试（开发机是 Node 22.19）。用 `ELECTRON_RUN_AS_NODE=1` 跑一次测试集。
- 【未验证】pi 依赖里的 wasm 文件（photon、quickjs）在 asar 里能否加载，可能要 `asarUnpack`。

### 1.2 preload 暴露的接口（只有这些）

```ts
window.codingbot = {
  isDesktop: true,
  pickFolder(): Promise<string | null>,        // dialog.showOpenDialog({ properties: ['openDirectory'] })
  openPath(p: string): Promise<void>,          // shell.openPath，仅限已知项目目录和任务目录
  notify(title: string, body: string): void,   // 系统通知；点击后聚焦窗口并跳到对应任务
  window: { minimize(), toggleMaximize(), close(), isMaximized(): Promise<boolean> },
  onNewTask(cb): () => void,                   // Ctrl+N
}
```

- 主进程里每个 IPC 处理函数都检查 `event.senderFrame.url` 的 origin 是本应用的后端地址。
- `openPath` 只接受后端登记过的项目路径和任务工作目录，防止渲染进程被注入后打开任意路径。
- `BrowserWindow` 设置 `contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`；`setWindowOpenHandler` 和 `will-navigate` 拦截所有跳转，外部链接交给系统浏览器。
- 单实例：`app.requestSingleInstanceLock()`。

### 1.3 打包

`electron-builder`，目标 `nsis`（x64），产物 `release/codingBot-Setup-<版本>.exe`。没有代码签名证书，安装时会出现 SmartScreen"未知发布者"提示。国内下载 Electron 慢时用 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`。

## 2. 项目与任务（数据模型变更）

- `TaskRecord` 新增：`pinned: boolean`、`archived: boolean`、`titleEdited: boolean`、`permissionMode`（见第 4 节）、`unread: boolean`。旧任务文件读取时补默认值。
- 项目不单独建表：按 `projectPath`（Windows 下忽略大小写、统一分隔符）分组即可。"最近项目"列表存在 `settings.recentProjects`（最多 20 个）。
- 新接口：`PATCH /api/tasks/:id`（`title`、`pinned`、`archived`），`GET /api/projects`（项目及其任务数）。
- 重命名后调用 pi 的 `session.setSessionName()`【文档】，让会话文件里的名字一致。

## 3. 会话页

- Markdown：`react-markdown` + `remark-gfm` + `rehype-highlight`。react-markdown 默认不渲染原始 HTML，可防注入。代码块加复制按钮。
- 思考：pi 的 assistant 消息里有 `thinking` 内容块【文档：message-types.md】。后端新增事件 `thinking_delta` / `thinking_end`（带耗时）。思考强度为"关闭"或模型不返回思考内容时，用"从请求发出到第一个字"的等待时间显示"正在思考"。
- 动效：CSS transition + keyframes，不引入动画库；`@media (prefers-reduced-motion)` 时关闭。"正在思考"用 CSS/SVG 动画而不是 GIF：清晰、体积小、跟随主题色。⚠ 若用户指的是特定 GIF 素材，需要用户提供。
- 改动面板：新接口 `GET /api/tasks/:id/changes`，在工作目录执行 `git status --porcelain` 和 `git diff`（含未跟踪文件，用 `git add -N` 的等价处理或单独读文件），返回文件列表和统一 diff。非 git 任务提示"该任务没有隔离，无法计算改动"。
- 合并：新接口 `POST /api/tasks/:id/merge`。步骤：① 检查原项目目录 `git status --porcelain` 为空，否则拒绝；② 在 worktree 里 `git add -A` 并提交（提交信息为任务标题）；③ 在原目录 `git merge --no-ff codingbot/<id>`；④ 冲突时 `git merge --abort` 并返回冲突文件列表。全部用 `execFile` 参数数组。前端二次确认。

## 4. 权限模式

- 机制【文档，待验证】：pi 扩展的 `pi.on("tool_call", handler)`，处理函数返回 `{ block: true, reason }` 即可在执行前拦下工具调用；可以是 async，所以能等待用户点按钮。通过 `DefaultResourceLoader` 的 `extensionFactories` 只注入到打工会话。
  - 【未验证】`makeLoader` 里设了 `noExtensions: true`，它是否也会屏蔽 `extensionFactories`。若会，改为只关掉文件发现。
  - 【未验证】`ToolCallEvent` 的字段名（工具名、参数）以安装包里的类型定义为准。
- 判定规则：

| 工具 | 每次询问 | 自动编辑 | 完全访问 |
|---|---|---|---|
| read / grep / find / ls | 放行 | 放行 | 放行 |
| edit / write | 询问 | 放行 | 放行 |
| bash | 询问 | 询问 | 放行 |

- "本任务内同类操作都允许"记在 `TaskRunner` 内存里的 `allowed: Set<'edit'|'bash'>`，任务结束清空；之后可扩展为"始终允许此命令"。
- 新事件 `approval_request { id, runId, tool, summary, detail }`、`approval_resolved { id, decision, feedback }`；新接口 `POST /api/tasks/:id/approvals/:approvalId`（`allow` / `allow_task` / `deny` + `feedback`）。
- 任务状态新增 `waiting`（等待确认）。中止、删除任务时所有待审批请求按"拒绝"结束。
- 拒绝时 `reason` 写成"用户拒绝了这个操作。用户的反馈：…。请换一种做法或在汇报里说明。"，让打工模型继续而不是卡死。

## 5. 上下文与记忆

- 压缩【文档】：`SettingsManager` 的 `compaction: { enabled, reserveTokens, keepRecentTokens }`；会话方法 `compact()`、`getContextUsage()`、`isCompacting`；事件 `compaction_start` / `compaction_end`（带 `reason: 'manual' | 'threshold' | 'overflow'`）。后端把这两个事件转成 `compaction` UI 事件，并新增 `GET /api/tasks/:id/context`（用量）和 `POST /api/tasks/:id/compact`。
- 验证方法：用 faux 模型 + 很小的 `contextWindow`（如 4000）跑多轮对话，断言收到 `compaction_end` 且之后请求的消息数变少。
- 项目记忆 ⚠：读写项目根目录 `AGENTS.md`（git 任务读原项目的文件，worktree 里是同一份已提交内容）。新增主模型工具 `propose_memory(text)`：不直接写入，而是在会话里出一张卡片，用户点"记住"后才追加到文件。设置页"记忆"列出各项目的 `AGENTS.md`，可编辑。

## 6. 测试与核对

- 后端：继续用 faux 模型做单元 / 集成测试；权限、压缩、合并都要有测试。
- 前端：jsdom 交互测试。
- 视觉：桌面壳就绪后，加 `desktop/scripts/screenshot.mjs`，用 Electron 打开演示数据并截图首页、任务页、设置、审批卡片，存到 `docs/screenshots/`，和 ZCode 截图对照。
- 真实模型：每个阶段结束跑一次 `server/scripts/e2e-real.mjs`（加权限和合并的检查项）。
