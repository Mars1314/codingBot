# 任务清单

> 规则（给执行模型）：
> 1. 严格按顺序做，一次只做一条，做完勾选再做下一条。
> 2. 每条的"验收"必须真的运行并通过，才算完成；不要只说"应该可以"。
> 3. 只改本条列出的文件。需要改别的文件时，先停下来，把原因写进 `docs/open-questions.md`。
> 4. 不要新增依赖，除非本条明确写了。
> 5. 遇到与 `design.md` 冲突的情况，以 `design.md` 为准；`design.md` 没写的，不要自己发明。
> 6. 测试一律使用 faux 模型，不要用真实 API key。

## 阶段 0：脚手架

- [x] 0.1 初始化工作区
  - 创建根 `package.json`（`"private": true`，`workspaces: ["server","web"]`，scripts：`dev`、`build`、`test`）。
  - 创建 `server/package.json`（`type: module`，依赖 `fastify`、`@fastify/websocket`、`@earendil-works/pi-coding-agent@1.6.1`、`@earendil-works/pi-ai@1.6.1`、`typebox@1.3.27`；开发依赖 `typescript`、`tsx`、`vitest`、`@types/node`）和 `tsconfig.json`（strict）。
  - 验收：`npm install` 成功；`npx tsc --noEmit -p server` 无错误。
- [x] 0.2 把 `docs/probes/*.mjs` 在 `server` 目录下各跑一次，确认当前机器上仍能通过（`probe4.mjs` 应输出 `FILE_WRITTEN "hi from worker\n"`）。
  - 验收：把输出贴到 `docs/probes/RESULT.md`。
- [x] 0.3 `.gitignore`：`node_modules`、`dist`、`.codingbot`、`*.log`。

## 阶段 S：真实模型冒烟（必须先做，结果决定是否继续）

> 目的：验证设计里最关键的四个假设。不写业务代码。需要真实 key，默认花费上限 $0.50。
> 脚本 `docs/probes/smoke-real.mjs` 已写好，只通过了语法检查，**还没有用真实模型跑过**。脚本头部注释写明了环境变量。
> key 只能放环境变量，**不要写进任何文件，不要打印**。

- [x] S1 向用户索取：主模型和打工模型各自的 provider、模型 id、key。若用户走代理或网关，要 baseUrl 和协议。
- [x] S2（2026-11-26 已跑，T1~T4 全部 PASS）在装好依赖的目录里运行 `node docs/probes/smoke-real.mjs`（先把控制台切成 UTF-8）。脚本逐项输出 PASS/FAIL：
  - T1 真实费用：主、工两侧的 `usage.cost.total` 都大于 0。
  - T2 工具调用：打工会话成功调用过 `write`，且 `bash` 成功输出了 `smoke-ok`。
  - T3 中文：打工写出的 `中文.txt` 按 UTF-8 读回包含 `你好，世界`。
  - T4 中止：主会话 abort 后 5 秒内打工会话停止，且之后不再产生新文件。
- [x] S3 把完整输出（key 不会出现在输出里，仍需肉眼确认）追加到 `docs/probes/RESULT.md`。
- [x] S4（结果为全部 PASS，继续阶段 1；注意 RESULT.md 里"结论的边界"）按结果处理（**由用户决定，执行模型不得自行改设计**）：
  - 全部 PASS：继续阶段 1。
  - T1 失败（费用为 0）：停。记录模型目录里的 `cost` 值，写进 `open-questions.md`。
  - T2 失败：停。记录报错。若是 `bash` 报找不到 shell，对应 Q5；若是模型不会调用工具，可能需要换打工模型。
  - T3 失败：停。记录现象，等用户决定。
  - T4 失败：已有备选方案，可直接实施：`TaskRunner` 保存当前打工会话的引用，`abort()` 时除了中止主会话，再直接调用 `workerSession.abort()`，并在 `dispatchWorker` 的 `finally` 里保证 `dispose()`。实施后重跑 S2。

## 阶段 1：存储与设置（对应 R1.5、R7.1）

- [x] 1.1 `server/src/types.ts`：按 `design.md` 第 4 节原样写入。
  - 验收：`tsc --noEmit` 通过。
- [x] 1.2 `server/src/paths.ts` 与 `storage/jsonFile.ts`（原子写：写 `.tmp` 再 `rename`；读不存在的文件返回默认值）。
  - 测试：写入后读出相同；写入过程中途抛错不会破坏旧文件。
- [x] 1.3 `storage/settingsStore.ts`：`load()`、`save(settings)`，保存前校验（`maxConcurrentTasks` 1–10，`maxWorkerRunsPerTask` 1–100，`checkTimeoutSec` 5–1800，`checkCommand` 为 null 或非空字符串，自定义 provider id 规则）。
  - 测试：保存 → 新建 store 实例再读取 → 内容一致（模拟重启）；非法值抛出带中文原因的错误。
- [x] 1.4 `storage/secretsStore.ts`：`set/delete/get/list`，另外导出 `mask(key)`。
  - 测试：`mask('sk-abcdefgh1234')` 为 `sk-…1234`；长度小于 8 返回 `****`；序列化任何公开返回值时都找不到完整 key。

## 阶段 2：引擎（对应 R1、R4）

- [x] 2.1 `engine/modelRuntime.ts`：`getRuntime()`、`applySettingsAndSecrets()`、`listModels()`。
  - 测试：配置 faux provider 后 `listModels()` 含该模型且 `hasAuth` 为 true；删除密钥后变 false；自定义 provider 注册后可在列表中出现。
- [x] 2.2 `engine/workspace.ts`：`createWorkspace`、`removeWorkspace`。
  - 测试（用 `os.tmpdir()` 下临时 git 仓库）：git 仓库得到 worktree 和分支；普通目录得到 `isolation:'none'`；路径含空格也能工作。
- [x] 2.3 `engine/prompts.ts`：两段系统提示，原文取自 `design.md` 5.3。
- [x] 2.4 `engine/scheduler.ts`。
  - 测试：上限为 2 时，第 3 个 `acquire` 保持等待，`release` 一个后立即放行；重复 `release` 不出错；FIFO。
- [x] 2.5 `engine/dispatchWorker.ts`。
  - 测试（faux）：主模型脚本调用工具 → 打工脚本用 `write` 写文件 → 主模型收到汇报；超过次数上限返回 `isError`；`signal` abort 后 run 状态为 `aborted`。
- [x] 2.5b `engine/runCheck.ts`（见 design 5.4b，对应 R4.7、R4.8、R4.10）。
  - 测试：命令 `node -e "process.exit(1)"` 返回退出码 1 且 `isError` 为 false；命令 `node -e "setTimeout(()=>{},60000)"` 配合 5 秒超时返回"超时"，且之后进程已不存在（检查进程树被杀）；输出超过 6000 字符时只返回末尾并带省略标记；`checkCommand` 为 null 时返回"未配置检查命令"；工具参数里传入的任何多余字段都被忽略。
- [x] 2.6 `engine/taskRunner.ts`。
  - 测试（faux）：完整跑通一个任务，`events.jsonl` 有 `user`、`tool_start`、`worker_run`、`assistant_end`、`cost`；`task.json` 状态变为 `idle`；重启（新建实例）后能续聊。
- [x] 2.7 并发隔离测试：同时启动两个任务，各自使用不同的 faux 打工模型，断言任务 A 的 `events.jsonl`、`task.json`、文件目录都不含任务 B 的内容，且模型名各自正确（对应 R2.5、R3.7）。

## 阶段 3：接口（对应 R1–R5）

- [x] 3.1 `api/routes.ts`：按 `design.md` 第 6 节实现全部 HTTP 路由。
  - 测试（用 fastify 的 `inject`）：`GET /api/providers` 响应中不出现完整 key；非法 `projectPath` 返回 400；`POST /api/tasks` 的模型快照与请求一致。
- [x] 3.2 `api/ws.ts`：订阅、推送、`since` 补发。
  - 测试：订阅任务 A 的客户端收不到任务 B 的事件；断开重连带 `since` 能补齐。
- [x] 3.3 `index.ts`：启动顺序 = 读取 settings/secrets → `applySettingsAndSecrets()` → 恢复任务（`running` 改 `idle`）→ 监听 `127.0.0.1:3737`。
  - 验收：启动后 `curl http://127.0.0.1:3737/api/models` 返回 JSON；用 `netstat` 确认只监听 127.0.0.1。

## 阶段 4：前端

> **验证边界（2026-11-26）**：这台机器上没有 Edge、Chrome 或 Firefox，所以界面**没有在真实浏览器里目视检查过**。已经验证的：类型检查、生产构建、23 个 jsdom 交互测试（点击、请求体、切换任务、实时事件去重）、开发模式下页面/Tailwind 编译/经 vite 代理的 `/api` 与 `/ws`（`server/scripts/dev-check.mjs`）。**没有验证的：实际的视觉布局、间距、颜色观感、响应式表现。** 用户第一次打开后请重点看这些，有问题再改。
> 想看效果但不想配 key：在 server 目录运行 `node --import tsx scripts/demo-server.ts`，再在 web 目录运行 `npx vite`，打开 http://127.0.0.1:5173 。

- [x] 4.1 `web` 脚手架（Vite + React + TS + Tailwind v4），`styles.css` 写入 `design.md` 第 7 节的主题变量，`vite.config.ts` 把 `/api` 与 `/ws` 代理到 3737。
  - 验收：`npm run dev -w web` 页面可打开，背景色为 `#171717`。
- [x] 4.2 `api.ts`（带类型的 fetch 封装）与 `store.tsx`（任务列表、当前任务、事件流、设置）。
- [x] 4.3 `Sidebar.tsx` + `Home.tsx` + `Composer.tsx` + `ModelPicker.tsx`：布局参照 `docs/00-research-notes.md` 第 6 节；输入框底行右侧有 `主`、`工` 两个选择器。
  - 验收：选择器只允许选已配置 key 的模型；修改后点发送，`POST /api/tasks` 的 body 里带有所选 `supervisor`、`worker`（用浏览器开发者工具或测试断言）。
- [x] 4.4 `SettingsDialog.tsx`：模型、密钥、自定义 provider 三个页签；"模型"页签里另加"检查命令"输入框（可空）和超时秒数，旁边提示"以当前用户权限执行"。
  - 验收（手动，写进 `docs/smoke.md`）：填 key → 保存 → 关闭页面 → 重启服务 → 重新打开，主/工模型仍在，key 只显示掩码，且无需重填即可发起任务（对应 R1.6）。
- [x] 4.5 `TaskView.tsx` + `WorkerRunCard.tsx`：实时显示事件流、工单卡片、费用、中止按钮；刷新页面后历史可恢复。
- [x] 4.6 任务切换隔离验收：同时打开两个任务，来回切换，各自内容不串（对应 R3.7）。

## 阶段 5：收尾

> 5.1~5.4 已用最终应用和真实模型验证（`server/scripts/e2e-real.mjs`，39 项 PASS，结果记在 `docs/probes/RESULT.md` 的“端到端”一节，没有另建 smoke.md）。5.4 的中文文件读写由阶段 S 的 T3 验证，端到端没有重复。**这些只覆盖一个简单任务，不代表复杂任务的表现。**

- [x] 5.1 用真实 key 跑一个小任务（例如"在项目里新增一个 README 并写三行介绍"），主模型选前沿模型，打工模型选 DeepSeek Flash。
  - 记录到 `docs/smoke.md`：任务是否完成、主/工费用、是否出现 pi 报错、`usage.cost.total` 是否非 0。
  - 若费用为 0，检查模型目录里该模型的 `cost` 并记录，不要擅自改计费逻辑。
- [x] 5.2 中止验收：任务运行到打工阶段时点中止，确认打工会话也停止（对应 R4.6），记录结果。
- [x] 5.3 在 Windows 上验证打工模型的 `bash` 工具可用（Git Bash）；若不可用，把现象写入 `docs/open-questions.md`，由用户决定是否改用 `powershell` 工具，**不要自行更换**。
- [x] 5.4 用中文文件名和中文内容各创建一次文件，确认读写无乱码。
- [x] 5.5 写 `README.md`：安装、启动命令、数据目录位置、已知限制（无沙箱、key 明文存储）。
