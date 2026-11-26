# 交接：第二轮（桌面版 + ZCode 级交互）当前进度与未完成项

> 写于 2026-11-27，因为上一位 AI 的额度用完。**先读这份，再读 `.kiro/specs/desktop-ux-v2/` 下的三个文件**（requirements 是"要做什么"，design 是"怎么做"，tasks 是粗清单）。
> 本文是**权威的进度记录**；`desktop-ux-v2/tasks.md` 里的复选框没有勾，以本文为准，做完请回去勾。
> 标记：✅ 做完且验证过 / 🟡 写了但没验证或没接上 / ❌ 没做。

## 0. 一句话现状

**后端和桌面壳基本完成，前端界面只做了一半。** 用户最在意的"交互像 ZCode"（任务列表、重命名、项目目录、动效、权限弹窗、上下文圆环）后端能力都有了，**但界面上几乎还看不到**，因为前端组件还是第一轮的旧版本。

## 1. 先让环境跑起来（照做，别跳过）

```powershell
cd C:\Users\Administrator\Desktop\codingBot
npm install          # 一次装完。如果之后报 Cannot find native binding，见第 6 节
npm run typecheck -w server
npm test -w server           # 期望：7 个文件 85 个测试全部通过
npm test -w desktop          # 期望：5 个通过
cd web; npx tsc --noEmit     # 现在期望：5 个错误（见 3.1），修完应为 0
```

提交记录（最后一次后端全绿的提交是 `faa2edd`）：
- `faa2edd` 第二轮后端 + 桌面壳代码。
- **工作区里还有没提交的 web 改动**（本次交接会一并提交为 `WIP`）。**web 的最后一个"完全通过"的提交是第一轮的 `d56fa8c`**；`faa2edd` 之后共享类型变了，web 一直没编译通过过。

## 2. 已经做完并验证过的（不要重做）

### 2.1 后端（`server/`，85 个测试）
| 能力 | 位置 | 验证 |
|---|---|---|
| 权限审批：三档 `ask` / `auto-edit` / `full`，打工模型的 `tool_call` 被拦截，等用户批准 | `engine/permissions.ts`、`engine/taskRunner.ts`（`permissionGate`、`requestApproval`、`resolveApproval`） | ✅ `test/permissions.test.ts` 13 个：批准前文件没被写、拒绝后继续不卡死、"本任务内都允许"、运行中切模式、**等待审批时中止不会挂住**、旧任务按 `full` 读取 |
| 任务状态新增 `waiting`；审批前先改状态再发事件（修过一个时序问题） | `taskRunner.requestApproval` | ✅ |
| 思考事件 `thinking_delta` / `thinking_end`（主、工都有） | `taskRunner.ts`、`dispatchWorker.ts` | 🟡 代码写了，**faux 模型不产生思考，没有测试覆盖**。可用 `@earendil-works/pi-ai` 的 `fauxThinking` 补 |
| 上下文：`context` 事件、`GET /api/tasks/:id/context`、`POST /api/tasks/:id/compact`、`compaction` 事件 | `taskRunner.ts` | ✅ 自动压缩**证明会触发**；手动压缩；对话太短时返回中文提示；运行中拒绝 |
| 重命名 / 置顶 / 归档 / 已读：`PATCH /api/tasks/:id` | `taskRunner.update`、`api/app.ts` | ✅ 含持久化、重启后保留 |
| 项目：`GET/POST/DELETE /api/projects`，最近项目存 `~/.codingbot/projects.json` | `storage/projectStore.ts`、`services.listProjects` | ✅ |
| 改动列表 `GET /api/tasks/:id/changes` | `engine/gitOps.ts`（`taskChanges`） | ✅ 已修改/新增/未跟踪文件，带增删行数 |
| 合并 `POST /api/tasks/:id/merge` | `gitOps.mergeTask` | ✅ 真实 git：成功合并、原目录有改动时拒绝、**冲突时完整回滚**（`merge --abort`） |
| 单实例数据目录锁 `server.lock` | `server/src/lock.ts` | ✅ 崩溃后自动接管 |
| 后端托管 `web/dist`（带 CSP）、`PORT=0` 随机端口并通过 `parentPort` 汇报 | `api/app.ts`、`index.ts` | ✅ 桌面自检通过 |
| 旧任务文件读取时补默认值 | `storage/taskStore.normalizeTask` | ✅ |

### 2.2 桌面壳（`desktop/`）
- ✅ Electron **45.5.0**（内置 Node 24.22.3）。主进程 `src/main.ts`：`utilityProcess` 启动后端、单实例、关闭前确认有任务在跑、服务崩溃页（`static/error.html`）、加载页、系统通知、日志写 `~/.codingbot/logs/server.log`。
- ✅ `src/preload.ts` 只暴露白名单：`pickFolder / openPath / notify / restartServer / openLogs / onOpenTask`。`src/security.ts` 的来源检查和 `openPath` 白名单有 **5 个单元测试**。
- ✅ **真实启动自检通过**：Electron 能运行现有后端（Node 24 下），随机端口，`window.codingbot.isDesktop === true`，页面渲染，并截到图 `docs/screenshots/00-desktop-first-launch.png`（**那是第一轮的旧界面**）。
  ```powershell
  # 需要先 build 三个包：npm run build -w server; npm run build -w web; npm run build -w desktop
  set CODINGBOT_HOME=C:\Users\Administrator\AppData\Local\Temp\cb-selftest-home
  node_modules\electron\dist\electron.exe desktop --self-test=C:\Users\Administrator\AppData\Local\Temp\selftest1.json
  ```
  成功时 `selftest1.json` 里 `ok:true`，并生成同名 `.png`。

### 2.3 第一轮（仍然有效，没重跑）
真实模型端到端 39 项 PASS（`server/scripts/e2e-real.mjs`，见 `docs/probes/RESULT.md`）。**第二轮的改动之后没有重跑**，也没有覆盖审批和合并。

## 3. 没做完的（按优先级，一项一项做）

### 3.1 P0：先让 web 编译通过（5 个错误）
1. `web/src/components/Composer.tsx:55`：`createTask` 现在必须带 `permissionMode`（从当前选择的模式取，默认 `state.settings.permissionMode`）。
2. `web/src/components/Sidebar.tsx:4-5`：`STATUS_TEXT` 和 `DOT` 要加 `waiting`（文案"等待确认"，黄色）。
3. `web/test/ui.test.tsx:56,66`：测试夹具里的 `Settings` 和 `TaskRecord` 要补新字段（`permissionMode`；`pinned/archived/titleEdited/unread/permissionMode/baseCommit/mergedAt/mergeCommit`）。
4. 改完后跑 `npm test -w web`。**这 23 个测试在 store 改动之后没跑过，不要假设还通过。**

### 3.2 P1：前端界面（这是用户点名要的，最影响观感）
已写好但**没接进页面**的零件：`components/Markdown.tsx`、`components/Thinking.tsx`、`components/ApprovalCard.tsx`；`styles.css` 里的动效类（`anim-msg`、`anim-pop`、`collapse`、`thinking-dots`、`shimmer-text`、`spinner`）和 Markdown/高亮样式；`timeline.ts` 已支持思考/审批/压缩/记忆/合并事件；`store.tsx` 已有全部新动作（见下）。

| 项 | 要做什么 | 参考（需求编号） |
|---|---|---|
| **Sidebar** | 重写：按项目分组（项目名 + 其下任务）、无项目区、顶部搜索、每组默认 5 个 + "显示更多"、置顶区、未读圆点、状态点（运行中带动画）。悬停显示 `⋯` 菜单 + 右键同样：**重命名（原位编辑，Enter 保存 Esc 取消）**、置顶、归档、删除、在资源管理器中打开。用 `actions.updateTask / removeTask / openInExplorer`。 | P1–P7 |
| **TaskView** | 用 `<Markdown>` 渲染主模型文字；用 `<ThinkingIndicator>/<ThinkingBlock>` 显示思考；渲染 `approval`、`compaction`、`memory`、`merged` 四类新时间线项；`ApprovalCard` 的 `onResolve` 接 `actions.resolveApproval(taskId, id, decision, feedback)`；消息进入加 `anim-msg`；工具调用收成"读取 3 个文件"一行摘要可展开；离开底部显示"回到最新"；头部加：改动按钮、合并按钮（`actions.merge`，二次确认）、在资源管理器中打开。 | C1–C9 |
| **改动面板** | 新组件：`GET /api/tasks/:id/changes`，列文件+增删行数，点开看 diff（`.diff-add/.diff-del/.diff-hunk` 样式已写）。非 git 任务显示 `reason`。 | C7 |
| **Composer** | ① 左下角**权限模式切换**（每次询问 / 自动编辑 / 完全访问），任务内用 `actions.updateTask(id,{permissionMode})`，首页用本地状态；**切到"完全访问"必须弹二次确认**（说明风险 + 勾选"我已了解风险"，参照 ZCode 的 `mode.yoloConfirmation.*`）。② 项目下拉（`state.projects` + "打开文件夹…" → `actions.pickFolder`，网页版没有 `window.codingbot` 时降级为手填；`state.draftProject` 存当前选择）。③ 运行中发送键变"停止"。④ **新建 `ContextRing.tsx`**：圆环显示 `state.context[taskId]` 的 `tokens/contextWindow`，悬停显示明细，带"压缩"按钮（`actions.compact`）。 | C5、A3、M2 |
| **桌面标题栏** | `main.ts` 用了 `titleBarStyle:'hidden'` + `titleBarOverlay`（高 36px，右上角是系统的最小化/最大化/关闭）。页面顶部必须：给侧栏和主面板顶部留 36px（`.titlebar-spacer`），可拖动区加 `.drag`，按钮加 `.no-drag`，**避免内容被右上角系统按钮压住**。网页版不需要。 | D4 |
| **Settings** | 加"记忆"页签：`GET /api/memory` 列出各项目记忆，可编辑保存（`PUT /api/memory`）；模型页加"新任务默认权限模式"；自定义 provider 表单里**上下文长度**旁加提示（见 3.4）。 | M4、M5 |
| **记忆提议卡片** | 时间线里的 `memory` 项：显示提议文字，按钮"记住 / 不用了" → `actions.resolveMemory`。 | M4 |

动效要求：所有动画都已在 `styles.css` 里做了 `prefers-reduced-motion` 降级，新增动画也要遵守。"正在思考"等用 **CSS**（用户已同意，不用 GIF）。

### 3.3 P2：测试（前端几乎没有第二轮的测试）
- `Markdown`：**注入测试**——`<script>`、`<img onerror>`、`javascript:` 链接必须被当文字或被丢弃；远程图片不加载。
- `timeline.ts`：补审批（请求→处理）、压缩（start/end）、记忆、合并、思考的用例。
- UI 交互：重命名、置顶/归档菜单、审批卡片三个按钮和拒绝反馈、权限模式切换及"完全访问"二次确认、项目下拉、网页版降级。
- 后端缺口：`resolveMemory` 全流程（提议→确认→写入→下一轮系统提示里带上）、思考事件（用 `fauxThinking`）、`propose_memory` 工具。
- 真实模型端到端：给 `server/scripts/e2e-real.mjs` 加"审批"和"合并"场景（`ask` 模式下 DeepSeek 被拒绝后是否遵守；合并后原目录文件正确）。**第二轮没有用真实模型验证过任何新功能。**

### 3.4 已知的坑 / 要在界面上讲清楚的事
- pi 压缩默认 `keepRecentTokens: 20000`、`reserveTokens: 16384`。**上下文窗口很小的自定义模型（如随手填 8000）几乎无法压缩。** 表单要提示"请按模型真实上下文长度填写"。`pi.ts` 里有个只用于测试的环境变量 `CODINGBOT_TEST_KEEP_RECENT_TOKENS`，不要在生产里用。
- 项目记忆**存在 `~/.codingbot/memory/*.md`，不是用户仓库的 `AGENTS.md`**（和 design 第 5 节不同，原因：worktree/非 git 都能用且不弄脏用户仓库）。已写入 `design.md` 的偏差说明需要补一条。
- "每次询问"模式下打工模型会停下等批准；用户不在电脑前任务会一直 `waiting`。
- 审批只作用于**打工模型**。主模型只读；`run_check` 执行的是用户配置的命令，视为已授权。
- 旧（第一轮）任务按 `full` 读取，与它们当时的实际行为一致。

### 3.5 P2：桌面截图验证（解决"界面没人看过"）
- 现在只有一张旧界面截图。需要一个脚本：用 `server/scripts/demo-server.ts` 的演示数据，在 Electron 里依次截 **首页、任务页（完成）、任务页（运行中带思考动画）、审批卡片、设置**，存到 `docs/screenshots/`，**逐张对照 ZCode 截图**写出差异。可以扩展 `desktop/src/main.ts` 的 `--self-test` 或另写 `desktop/scripts/screenshot.mjs`。
- `demo-server.ts` 在第二轮改动后**没有重跑**；要让它能演示审批（用 `ask` 模式）和思考（`fauxThinking`）。

### 3.6 P3：安装包（阶段 F，没开始）
- 装 `electron-builder`，NSIS x64，产物目录**放到 D 盘**（C 盘只剩约 3GB）。
- 需要验证：asar 里 pi 的 wasm（photon、quickjs）能加载（可能要 `asarUnpack`）；后端用编译后的 JS（`server/dist`）运行；`web/dist` 作为资源；打包后 `app.isPackaged` 路径（`main.ts` 里 `PACKAGED` 的判断依据是 `resources/app/server/index.js` 是否存在，**还没按真实打包布局验证**）。
- 根目录 `npm run build` 现在只构建 server 和 web，**要加上 desktop**。
- 写 README：安装说明、SmartScreen"未知发布者"提示（没有代码签名）、安装包约 100–150MB。

### 3.7 其它
- 根目录 `README.md` 和 `docs/README.md` 还是第一轮的内容，要补桌面版的运行/打包说明。
- `server/scripts/live-check.mjs`、`dev-check.mjs` 在第二轮后**没有重跑**。
- 已有 `docs/open-questions.md` 里 Q17（界面没被看过）要在 3.5 完成后关闭。

## 4. 已经做出的决定（不要再问用户）
- 权限三档 `ask / auto-edit / full`，默认 `auto-edit`；"完全访问"要二次确认。
- 两种记忆都做；项目记忆由主模型提议、用户确认后才写。
- 动画用 CSS，不用 GIF。
- 做"合并到原分支"：原目录有未提交改动时拒绝，二次确认，冲突自动回滚。
- 桌面壳用 Electron；网页版继续可用（桌面专属能力要能降级）。
- key 第一期明文存 `~/.codingbot/secrets.json`。

## 5. 数据与安全
- 用户的真实配置在 `C:\Users\Administrator\.codingbot\`，里面有**中转站的两把 key（明文）**。**不要读取、打印、提交它**；测试一律用临时 `CODINGBOT_HOME`。用户已被建议作废这两把 key。
- 用户有一个**正在运行的 `npm run dev`**（端口 3737 和 5173，`tsx watch`）。改 `server/src` 会触发它重启；见下一节的写文件问题。
- 没有任何远程仓库，提交作者是临时的 `codingbot-dev`。

## 6. 环境坑（都是真踩过的）
1. **PowerShell 工具的输出经常丢**。可靠做法：命令里 `> 文件 2>&1`，再用 `read_file` 读文件。长命令用 `Start-Process cmd.exe /c ... -WindowStyle Hidden` 放后台，再轮询结果文件。
2. **不要用 `%TEMP%` 给 node 当路径**（会变成 `ADMINI~1` 找不到）。用完整路径 `C:\Users\Administrator\AppData\Local\Temp\...`。
3. **写 `server/src/engine/taskRunner.ts` 这类大文件时，`fs_write` 失败过两次，其中一次把文件截成 0 字节**（`tsx watch` 在同时读写）。改它时：先写到临时文件，再用 PowerShell `Move-Item -Force` 整体替换；改完立刻检查文件大小（现在约 24KB）。`str_replace` 通常没问题。
4. `fs_append` 工具不可用；追加内容用 `str_replace` 锚定末尾。
5. **npm 在这台机器上会漏装 Windows 原生可选依赖**（esbuild、rolldown、lightningcss、tailwind oxide）。四个包已固定在根 `package.json` 的 `optionalDependencies`。若再报 `Cannot find native binding`：删 `node_modules` 和 `package-lock.json`，在根目录一次 `npm install`。
6. **Electron 二进制**：`node node_modules\electron\install.js`，下载缓存在 `%LOCALAPPDATA%\electron\Cache`（151MB）。之前因 C 盘满解压失败过。
7. **C 盘只剩约 3GB 且有别的程序在写**。大的东西（安装包产物、截图临时文件）放 D 盘（有 44GB）。
8. 沙箱：`C:\Users\Administrator\.kiro\settings\sandbox.json` 必须是 `"enabled": false`（用户已改），否则 npm 和联网都不行。**那个文件 AI 没有写权限，只能让用户改。**
9. Windows 上 git 检出会做换行转换：比较文件内容用 `git diff`，别比哈希；测试里比字符串要先统一换行。
10. 版本：TypeScript 7.0.2、vitest 5.1.2、vite 8.4.0（rolldown）、fastify 5.12.8、react 19.3。pi 固定 1.6.1，`Type` 必须从 `typebox` 导入。
11. 写 pi 自定义工具：名字要同时写进 `createAgentSession` 的 `tools` 白名单；`extensionFactories` **不受 `noExtensions` 影响**（已核对源码并测过），权限钩子靠它注入。
12. faux 假模型的 `usage.cost.total` 恒为 0，费用相关逻辑要另外构造；`registerFaux` 的 `contextWindow` 选项可测压缩。

## 7. 验收标准（做完第二轮的样子）
1. `npm run typecheck`、两边 `npm test`、`npm run build`（含 desktop）全绿。
2. 用 Electron 截图脚本得到上面 3.5 的全部截图，并与 ZCode 截图逐条对照。
3. 手动走一遍（或写成自动化）：新建项目任务 → 权限为"每次询问"时出现审批卡片 → 拒绝并写反馈 → 模型换做法 → 允许 → 任务完成 → 看改动 → 合并 → 重命名/置顶/归档 → 上下文圆环和手动压缩。
4. 真实模型端到端（`e2e-real.mjs` 扩展后）全部通过。
5. 打包出的安装包能在**没装 Node 的环境**里安装并完成一个任务（至少用去掉 PATH 里 Node 的方式模拟，并如实写明没有真机验证）。
6. `docs/open-questions.md` 的 Q17 关闭，`desktop-ux-v2/tasks.md` 勾选与本文一致。

---
**给接手 AI 的原则**：别把"代码写了"当成"做完了"。每一项都要有运行结果证明（测试、截图或真实调用）；没验证的如实标 🟡，不要写成 ✅。
