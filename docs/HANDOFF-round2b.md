# 交接：第二轮（续）—— 前端界面接线完成情况

> 写于 2026-11-27（接 `HANDOFF-round2.md` 之后），依据 `HANDOFF-round2.md` 第 3.1 节开始的清单。
> 标记沿用：✅ 做完且验证过（本次运行过） / 🟡 写了但没验证 / ❌ 没做。

## 0. 本次实际运行结果（可直接复核）

| 检查 | 命令 | 结果 |
|---|---|---|
| web 类型检查 | `cd web; npx tsc --noEmit` | ✅ 0 错误（原 5 个错误已修） |
| web 测试 | `cd web; npx vitest run` | ✅ 5 个文件 44 个测试全通过（原 23 个，新增 21 个） |
| server 测试 | `npm test -w server` | ✅ 7 个文件 85 个测试全通过 |
| server 类型检查 | `npm run typecheck -w server` | ✅ 0 错误 |
| desktop 测试 | `npm test -w desktop` | ✅ 1 个文件 5 个测试全通过 |
| 构建 | `npm run build`（现含 desktop） | ✅ server/web/desktop 均构建成功 |

Electron 截图（真实启动、随机端口、真实渲染）已存到 `docs/screenshots/`：
- `01-home.png` 首页（项目下拉、权限切换、主/工模型）
- `02-task-done.png` 已完成任务页（Markdown 文本、工单卡片、检查卡片、上下文圆环 2k/128k）
- `03-task-running.png` 运行中任务页（工单卡片展开流式输出、执行中状态、“停止”键）
- `04-approval-waiting.png` **审批卡片**（`ask` 模式，黄色“需要批准 / 修改文件·写入文件 APPROVAL.md”，含“允许 / 本任务内都允许 / 拒绝…”三个按钮，权限显示“每次询问”，上方有折叠的“思考 · 持续了几秒”）
- `09-settings.png` 设置页（模型页 + “记忆”页签 + 新任务默认权限模式）

审批截图对应的任务状态已用
`Get-Content $CODINGBOT_HOME\tasks\*\task.json | Select-String '"status": "waiting"'`
核对为 `True`（即后端确实停在等审批，而不是界面假象）。

复现方式（先 `npm run build`）：
```powershell
set CODINGBOT_HOME=C:\Users\Administrator\AppData\Local\Temp\cb-shots-home
node_modules\electron\dist\electron.exe desktop --shots=C:\Users\Administrator\AppData\Local\Temp\shots
```

## 1. 已完成（✅）

### 3.1 P0：web 编译通过
- `Composer.tsx`：`createTask` 现在带 `permissionMode`。
- `Sidebar.tsx`：`STATUS_TEXT` / `DOT` 增加 `waiting`（“等待确认”，黄色 + pulse）。
- `test/ui.test.tsx`：补齐 `Settings.permissionMode` 与 `TaskRecord` 的 8 个新字段。
- 另外修了测试夹具缺失的 `GET /api/projects` 路由（否则 15 个 UI 测试全挂）。

### 3.2 P1：前端界面接线
- **Sidebar**：按项目分组 + 无项目区；顶部搜索；每组默认 5 个 + “显示更多”；置顶区；未读圆点；状态点动画；悬停 `⋯` 与右键同菜单（重命名原位编辑 Enter 保存 / Esc 取消、置顶、归档、在资源管理器中打开、删除二次确认）。
- **TaskView**：主模型文字走 `<Markdown>`（含复制按钮）；思考指示/折叠块；工具调用收成摘要行可展开；渲染 `approval` / `compaction` / `memory` / `merged` 四类时间线项；消息 `anim-msg` 进入动画；“回到最新”按钮；头部“改动 / 合并 / 打开目录”；运行中显示“停止”。
- **新增 `ChangesPanel.tsx`**：`GET /api/tasks/:id/changes`，列文件+增删行数，展开看 diff（`.diff-add/.diff-del/.diff-hunk`），非 git 显示 `reason`。
- **新增 `ContextRing.tsx`**：`tokens/contextWindow` 圆环，悬停明细，点击手动压缩。
- **Composer**：左下角权限三档切换（任务内 `updateTask`，首页本地状态）；切“完全访问”弹二次确认（风险说明 + 勾选“我已了解风险”才可确认）；项目下拉（最近项目 + 打开文件夹，网页版降级为手填/浏览）；运行中发送键变“停止”（有输入时仍可插话）；`Ctrl+N` 已在 store。
- **设置**：新增“记忆”页签（`GET/PUT /api/memory`，可编辑保存）；模型页新增“新任务默认权限模式”。
- **桌面标题栏**：侧栏与主面板顶部加 `.drag .titlebar-spacer`（36px），避免被系统按钮压住。

### 3.3 P2：测试
- `test/markdown.test.tsx`（6 个）：标题/列表/表格/代码块渲染；`<script>`、`<img onerror>`、`javascript:` 链接、远程图片均不执行/不加载；http 链接带 `noreferrer`。
- `test/round2.test.tsx`（7 个）：思考（主/工）、审批请求→处理、pendingApprovals、压缩 start/end、记忆提议、合并。
- `test/round2.ui.test.tsx`（8 个）：项目分组、右键重命名发 PATCH、置顶、审批允许、拒绝+反馈、切完全访问二次确认、上下文圆环、网页版降级。
- Markdown 组件此前 `Markdown.tsx` 链接 `onClick={() => void desktop()}` 为无意义调用，保留不影响安全（URL 已限定 http(s)，未引入 rehype-raw）。

### 3.5 截图验证
- 已按要求生成首页、任务页（完成）、任务页（运行中）、设置四张截图，并已人工查看确认渲染正确（见第 0 节）。`docs/open-questions.md` 的 Q17（界面没人看过）可关闭。

### 3.6 安装包（部分）
- 根 `npm run build` 已补上 desktop（`npm run build -w desktop`）。
- `desktop/src/main.ts` 新增 `--shots=` 自检截图模式，截图时自动 `disableHardwareAcceleration()`（规避 Intel 集显下的 `UnknownVizError`）。

## 2. 未完成 / 未验证（如实标注）

- ❌ **NSIS 安装包（阶段 F1/F2）未开始**：`electron-builder` 未安装、未配置；未验证 asar 内 pi 的 wasm；未在没装 Node 的环境安装验证。
- ❌ **真实模型端到端未重跑**：`server/scripts/e2e-real.mjs` 未在第二轮改动后运行，未加“审批 / 合并”场景。本轮所有验证都基于 faux 假模型与 jsdom / Electron 演示数据。
- 🟡 **思考事件**：前端组件与时间线测试已覆盖，但后端 faux 模型不产生真实思考内容，未用 `fauxThinking` 做后端端到端。
- 🟡 **`resolveMemory` 后端全流程**：前端卡片与时间线已测；后端“提议→确认→写入→下一轮系统提示带上”未做端到端测试。
- 🟡 **合并 / 改动的界面**：组件与接口已接，但截图里未点到“改动”面板与“合并”确认流程（后端 `gitOps` 测试此前已通过）。
- 🟡 **桌面标题栏**：只加了 spacer 与 drag 区；未在真实窗口里拖动/双击最大化验证。
- ❌ **README / docs/README**：仍是第一轮内容，未补桌面版运行与打包说明、SmartScreen 提示。
- ❌ `server/scripts/live-check.mjs`、`dev-check.mjs` 未重跑。

## 3. 截图脚本使用说明（以后复跑）

```powershell
# 1) 构建
npm run build
# 2) 造演示数据（会写入临时 CODINGBOT_HOME）
$env:CODINGBOT_HOME='C:\Users\Administrator\AppData\Local\Temp\cb-shots-home'
$env:PORT='3939'
cd server; node --import tsx scripts/demo-server.ts
# 3) 等日志出现 "demo ready on" 后，结束 demo-server 进程
# 4) 用同一个 CODINGBOT_HOME 启动 Electron 截图
cd ..
node_modules\electron\dist\electron.exe desktop --shots=C:\Users\Administrator\AppData\Local\Temp\shots
```

注意：
- 同一 URL 只改 `#hash` 不会重新加载文档，所以设置页截图前要先跳 `about:blank` 再加载 `#/settings`。
- 截图成功后 `result.json` 里每个键是页面 `innerText` 前 500 字，可据此判断是否真的切到了目标页面。

## 4. 环境坑（新增）

1. 本机 Intel 集显下 `webContents.capturePage()` 偶尔报 `UnknownVizError`；截图模式已关硬件加速并加 4 次重试。
2. 截图时若用 `executeJavaScript` 点击会带出文本选中高亮，已加 `window.getSelection()?.removeAllRanges()`。
3. 本轮出现过间歇性的“路径被其他任务占用”写入拦截（`SUBAGENT_PATH_OWNED`，但子任务列表为空）；等几秒或结束残留 `electron.exe --shots` 进程后可恢复。

## 5. 本轮补充（2026-11-27 续做，全部实跑验证）

| 检查 | 命令 | 结果 |
|---|---|---|
| server 类型检查 | `npm run typecheck -w server` | ✅ 0 错误 |
| server 测试 | `npm test -w server` | ✅ 7 文件 / **87** 测试全通过（原 85 + 新增 2 个） |
| web 类型检查 | `cd web; node …typescript/bin/tsc --noEmit` | ✅ 0 错误 |
| web 测试 | `cd web; npx vitest run` | ✅ 5 文件 / 44 测试全通过 |

新增并实际跑通的测试 / 修复：
- **修复（真 bug）**：重启后，`waiting` 任务会被降级为 `idle`，但事件流里悬空的 `approval_request` 仍渲染成可点的“需要批准”卡片（点了会 409，因为内存里的待审批已经没了）。改法：`TaskRunner.restore()` 先给每条未回应的审批补发 `approval_resolved {decision:'deny', feedback:'应用重启，这条审批已失效…'}`，再统一 `setStatus('idle')`；`taskStore.normalizeTask` 不再抢先改写 `waiting→idle`。
  - 回归测试 `features.test.ts`「重启时悬空审批被补记为失效」：造出「事件流末尾是 approval_request + task.json 是 waiting」的现场，重启后断言任务转 idle、事件流多一条 `deny`、seq 连续不撞号。✅ 通过。
- **思考事件后端测试** `runner.test.ts`「思考事件…」：用 `fauxThinking` 让主/工各产生 thinking，断言主/工都落成 `thinking_delta`/`thinking_end`、文本与耗时正确、打工思考挂在本轮 runId 上。✅ 通过。
- **项目记忆全流程后端测试** `runner.test.ts`「项目记忆全流程…」：提议 → 拒绝不写 → 再提议 → 同意写入记忆文件 → 下一轮主模型系统提示里确实带上 `## 项目记忆` 与该内容。✅ 通过。
- `test/engineEnv.ts` 的 `registerFaux` 增加 `reasoning` 选项（默认 false，不影响原有测试）。

## 6. 仍未完成（如实标注，未验证）

- ❌ NSIS 安装包（F1/F2）：electron-builder 未装未配；asar 内 wasm 加载、无 Node 环境安装均未验证。
- ❌ 真实模型端到端（`server/scripts/e2e-real.mjs`）未重跑；审批 / 合并的真实模型场景未做（D4 的真实模型部分仍未做）。
- 🟡 改动面板 / 合并流程未用 Electron 点击截图验证；标题栏拖动 / 双击最大化未在真实窗口验证。
- ❌ `server/scripts/live-check.mjs`、`dev-check.mjs` 未重跑。

## 7. 下一轮建议顺序

1. 装 `electron-builder`，NSIS x64，产物放 D 盘；验证 asar/wasm；写 README（含 SmartScreen 提示）。
2. 扩展 `e2e-real.mjs`：加 `ask` 模式审批（拒绝后继续）与合并（原目录干净/冲突回滚）真实模型场景。
3. 用 `fauxThinking` 补后端思考事件测试；补 `resolveMemory` 后端全流程测试。
4. 补“改动面板 / 合并”的 Electron 截图（截图脚本里点按钮即可）。

## 8. 打包 + 真实模型端到端（2026-11-27 晚，本次实跑）

### 8.1 打包（✅ 完成并验证）

- 打包工具放在 `desktop/pack/`（独立 `node_modules`，因为 npm workspaces 根目录装 `electron-builder` 会报 `Cannot read properties of null (reading 'location')`）。
  - `desktop/pack/stage.mjs`：把 `desktop/dist`、`desktop/static`、`web/dist`、`server/dist` 组装进 `desktop/pack/stage/`，服务端生产依赖装在 app 根目录（`server/index.js` 向上查找 `node_modules`），并写 `server/package.json` 的 `{"type":"module"}`。
  - `desktop/pack/electron-builder.yml`：NSIS x64，`asarUnpack: node_modules/**/*.wasm`，`signAndEditExecutable: false`。
  - 根 `package.json` 加了 `npm run pack`（build → 安装打包工具 → 出包）。
- 产物：`desktop/pack/release/codingBot-Setup-0.2.0.exe`，约 126 MB。
- 验证矩阵（全部实跑）：
  | 检查 | 结果 |
  |---|---|
  | `npm run pack` 出包 | ✅ |
  | asar 里含 `server/index.js`、`@earendil-works/pi-ai`、`fastify` 等生产依赖（14503 条） | ✅ |
  | 两个 wasm 在 `app.asar.unpacked`（photon `photon_rs_bg.wasm`、quickjs `quickjs.wasm`） | ✅ |
  | 解包目录 `codingBot.exe --self-test` → `ok:true, packaged:true` | ✅ |
  | **PATH 里完全去掉 Node** 再 `--self-test` → 仍 `ok:true`（证明不依赖系统 Node） | ✅ |
  | NSIS `/S` 静默安装 → 从安装目录启动 `--self-test` → `ok:true` | ✅ |
  | 静默卸载 → 注册表项已清除 | ✅ |
- 坑：打包时 `electron-builder` 报 `UNKNOWN: unknown error, open ...codingBot.exe`，是本机 360 锁了新生成的 exe；换输出目录即好。README 已写明。
- 未做：应用图标（用 Electron 默认图标）；安装包未签名（README 写了 SmartScreen 提示）。

### 8.2 真实模型端到端（⏳ 见下）

- `e2e-real.mjs` 本次已实跑，暴露脚本自身问题并已修正（不是产品 bug）：
  - 默认权限模式已从 `full` 改为 `auto-edit`，打工模型跑 `bash`（`node test.js`）在 `auto-edit` 下仍会弹审批；脚本没人点批准导致任务卡在 `waiting` 直到超时（445s）。修法：脚本里两个任务显式 `permissionMode: 'full'`（审批流程由 8.3 的 ask 场景单独验证）。
  - 该脚本的 `git()` 本来就没覆盖 `core.autocrlf`，和 app 一致，git 检查本来就通过（勿加 `-c core.autocrlf=false`，否则会把 worktree 的换行转换误判成改动）。
- 新增 `server/scripts/e2e-approval-merge.mjs`：ask 模式「拒绝 → 继续」、`allow_task` 对同类自动放行、合并「原目录脏被拒 / 冲突自动回滚 / 成功」，冲突场景直接用 git 造、不额外花模型钱。
  - 首跑 3 项失败，均定位为脚本问题并已改：
    1. `allow_task` 只对**同类**操作生效（`allowedKinds` 按 edit/bash 分），跨类型（如再次派工）仍会询问——设计行为。原断言"之后一张都不该弹"错误，改为"同类后续审批被自动放行（decision=allow）"。
    2. 该脚本原来 `git()` 带了 `-c core.autocrlf=false`，而 app `gitOps.ts` 用系统默认 `core.autocrlf=true`；两边不一致导致"合并/冲突回滚后工作区干净"被误判。已去掉该覆盖，与 app 对齐。
- ✅ 修正后复跑结果（真实模型：主 claude-sonnet-5-5，工 deepseek-v4.1-flash，经中转站）：
  | 脚本 | 结果 | 花费（估算） |
  |---|---|---|
  | `e2e-real.mjs` | **39 项全 PASS**（任务 A 32s 修好 bug、worktree 隔离、任务 B 中止、重启后续聊） | $0.029 |
  | `e2e-approval-merge.mjs` | **26 项全 PASS**（ask 审批：拒绝后继续 / 重复处理 409 / allow_task；合并：原目录脏被拒、冲突自动回滚、成功合并、再次合并被拒） | $0.019 |
- 结论：D4 的真实模型部分补齐；审批与合并在真实模型下行为符合设计。以前失败的项全是脚本假设问题，产品代码本次**没有改动**。
- 仍未做：改动面板 / 合并的 Electron 点击截图、标题栏拖动与双击最大化的真实窗口验证、`live-check.mjs` / `dev-check.mjs` 复跑、应用图标、代码签名。
