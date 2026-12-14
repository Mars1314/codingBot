# 码班

班头（前沿模型）负责拆解需求、写工单、验收；工人（便宜的模型）在隔离目录里写代码。多个任务可以同时进行，每个任务的会话、目录、费用互相独立。也可以切成「单干」，由班头一个人直接改。

仓库目录名和数据目录仍叫 `codingBot` / `.codingbot`，这是改名前的历史原因；改数据目录会让已有用户的任务和设置找不到，所以保留。

文档入口：[docs/README.md](docs/README.md) · 外部工具接入：[MCP 使用指南](docs/mcp-guide.md)。

## 下载

- 最新安装包：到本仓库的 [Releases](https://github.com/Mars1314/codingBot/releases/latest) 下载 `Maban-Setup-<版本>.exe`（Windows 10/11 x64，自带运行时，不需要装 Node.js）。
- 想自己跑源码：见下方「开发运行」。
- 版本变更：见 [CHANGELOG.md](CHANGELOG.md)。

## 能做什么

- **带队 / 单干两种模式**：带队时班头只读代码、派工、按真实 diff 验收；单干时班头自己动手。新建任务时选，任务中途也能切（下一轮生效）。
- **断线自愈**：网络或上游接口中断时自动退避重试（先 2、4、8…秒，最长等 30 分钟），恢复后在同一个会话里接着做，不重新派工。界面上有倒计时条幅；中途可以点中止。
- **进度可见**：班头的任务清单（几步、做到哪）、每个工人的实时状态行（正在改哪个文件、跑什么命令、思考了多久）、工具耗时和结果摘要。
- **附件**：输入框可以粘贴、拖拽、选择图片和文件。图片只发给勾选了「支持看图」的模型；附件存在应用数据目录，不进你的项目和 git。
- **权限**：每次询问 / 自动编辑 / 完全访问三档，只管工人的改文件和跑命令。
- **收工审查**：这一轮改了界面或图形时，班头必须逐项核对位置、比例、层级才能收工；其它任务按检查命令和收工总结验收。
- **自动顶替**：班头模型调用失败时，可以自动用工人模型把这一轮跑完（设置 → 网络 里可以关掉，见「已知限制」）。
- **续跑和项目笔记**：中断后点「继续」，程序把上次做到哪、最后一步的结果交给模型；每次收工自动在 `<项目>/.maban/NOTES.md` 记一笔，下一个会话开工先看。
- **合并**：git 项目的任务在独立 worktree 里做，做完可以一键合并回原分支（原目录有未提交改动时拒绝，冲突时完整回滚）。
- **同一项目多开**：同一个项目可以同时开多个任务各干各的。git 项目每个任务一个独立 worktree；直接在原目录里改的任务之间按文件协调：别人正在改的文件先排队（最多等 60 秒），等不到就拦下这次修改、让模型先做别的；别人改过的文件要先重读再改，不会按旧内容整份覆盖；各自 worktree 里改到同一个文件时双方都会收到「合并时可能冲突」的提示——edit / write 之后当场提示，每张工单做完、每轮收工时还会按 git 实际改动再比对一次，用命令行改的文件也能发现。同一目录里的写锁和过期写入只识别 edit / write 工具的修改。协调记录只在内存里，重启后清零。

## 环境要求

- Windows 10/11 x64（桌面安装包）；开发需要 Node.js 22.19 或更高
- Git（工人的 `bash` 工具在 Windows 上依赖 Git Bash）

## 桌面版

安装包：`Maban-Setup-<版本>.exe`（NSIS，x64，装在当前用户下，可选安装目录，不需要管理员权限，自带运行时，不需要装 Node.js）。

首次使用：

1. 设置 → 密钥：给要用的供应商填 API Key。用中转站就先到「自定义 provider」里添加，再填 key。图片要发给哪个模型，就在那里给它勾「支持看图」。
2. 设置 → 模型：选默认的班头和工人，可选填检查命令（例如 `npm test`）。
3. 开着代理软件的话：设置 → 网络，保持「跟随系统」，点「测试连接」确认能通。
4. 回到首页，打开项目目录，写需求，发送。

自己打包：

```powershell
npm run pack
```

产物在 `desktop\pack\release\Maban-Setup-<版本>.exe`。说明：

- `electron-builder` 装在 `desktop/pack` 下单独的 `node_modules` 里：在 npm workspaces 根目录安装它会报 `Cannot read properties of null (reading 'location')`。
- 打包后可以自检：`maban.exe --self-test=C:\temp\st.json`，退出码 0 且 `st.json` 里 `ok: true`，表示后端启动、界面渲染、接口可用。
- **安装包未签名**。首次运行时 SmartScreen 会提示「Windows 已保护你的电脑」，点「更多信息」→「仍要运行」。杀毒软件可能拦截或在打包时锁住新生成的 exe，换个输出目录或把它加入信任即可。

## 开发运行

```powershell
npm install                 # 在仓库根目录执行，一次装完
npm run dev                 # 后端 http://127.0.0.1:3737
npm run dev -w web          # 另开一个终端，前端 http://127.0.0.1:5173
npm run build -w desktop
node_modules\electron\dist\electron.exe desktop      # 直接启动桌面壳（先 npm run build）
```

## 测试

```powershell
npm test -w server          # 后端：用假模型，不花钱
npm test -w web             # 前端组件和时间线
npm test -w desktop         # 桌面壳的安全规则
npm run typecheck -w server ; npx tsc --noEmit -p web ; npm run typecheck -w desktop
node server/scripts/live-check.mjs   # 真实启动服务并自检（不需要 key）
node server/scripts/dev-check.mjs    # 开发模式自检：演示后端 + vite 代理（不需要 key）
```

会真实调用模型、花钱的脚本（都用临时数据目录，超过预算自动中止）：

| 脚本 | 内容 | key 从哪来 |
|---|---|---|
| `server/scripts/e2e-real.mjs` | 两个任务并发、中止、修 bug、重启后续聊 | 环境变量 `E2E_SUP_KEY` / `E2E_WRK_KEY`（可选 `E2E_BASE`、`E2E_SUP_MODEL`、`E2E_WRK_MODEL`、`E2E_MAX_USD`） |
| `server/scripts/e2e-approval-merge.mjs` | 「每次询问」下的拒绝和放行；合并被拒、冲突回滚、正常合并 | 同上 |
| `server/scripts/e2e-chaos.mjs` | 经混沌代理断网，看能否自动恢复 | `CODINGBOT_E2E_KEY_SUP` / `CODINGBOT_E2E_KEY_WRK`，没设时从本机密钥库内存读取 |
| `docs/probes/verify-real.mjs` | 附件、清单、工人断网 90 秒恢复、退避中止 | 本机密钥库，内存读取，不打印 |
| `server/scripts/eval-run.mjs` | 小任务集通过率 | 同 e2e-chaos |

## 数据保存在哪里

`%USERPROFILE%\.codingbot\`（环境变量 `CODINGBOT_HOME` 可以改）：

| 路径 | 内容 |
|---|---|
| `settings.json` | 设置（含网络代理；代理密码明文） |
| `secrets.json` | **API Key，明文保存**，靠系统文件权限保护 |
| `tasks/<id>/` | 每个任务的记录、事件日志、班头和工人的会话文件、附件 |
| `worktrees/<id>/` | git 项目任务的独立 worktree |
| `<项目>/.maban/NOTES.md` | 项目笔记（在你的项目里，创建时自动加进项目的 `.gitignore`） |

## 已知限制（请先读）

- **没有沙箱**。工人执行的命令以你当前用户的权限运行。git worktree 只隔离目录，不是安全边界。
- **API Key 明文保存**在 `secrets.json`，请勿在共用电脑上使用。
- **自动顶替会换供应商**：班头失败时用工人模型顶上，会把这一轮的对话和项目内容发给工人模型所在的供应商。不想这样就到 设置 → 网络 关掉。
- 经过第三方中转站时，你的提示词和项目代码都会经过它。
- 后端只支持 http / https 代理，不支持 socks。「跟随系统」会依次看 `HTTPS_PROXY` 环境变量、桌面版的系统代理（含 PAC）、Windows 的 Internet 设置；本机地址永远直连。
- 非 git 目录没有隔离，同一目录可以同时跑多个任务，它们之间只能按文件协调：别人正在改的文件先排队（最多等 60 秒），等不到就拦下这次修改；别人改过的文件要先重读再改。同一目录里的写锁和过期写入只识别 edit / write 工具的修改，用命令行（sed -i、重定向）改的文件拦不住；git 项目的「可能冲突」提示另外会在每张工单做完和每轮收工时按 git 实际改动比对一次，命令行改的文件也能发现。协调记录只在内存里，重启后清零。
- git worktree 只包含已提交的文件，未提交的改动和未跟踪的文件不会出现在 worktree 里。
- Windows 上 worktree 检出的文件换行可能和原目录不同，比较文件请用 `git diff`，不要比哈希。
- 费用按模型返回的用量乘以你填的单价估算，中转站的实际扣费以它的后台为准。
- PDF、Word 附件只保存并给出路径，不提取文字。
- **效果没有经过对照实验**：「带队比单干省钱」「接近 Codex」都还没有数据支持，见 `docs/REVIEW-and-todo.md` 的 R6。

## Windows 上安装失败时

`npm test` 或 `vite build` 报 `Cannot find native binding`、找不到 `*.win32-x64-msvc.node`，是 npm 漏装了原生可选依赖。在仓库根目录删除 `node_modules` 和 `package-lock.json`，再执行一次 `npm install`。
