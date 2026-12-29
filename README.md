# 码班 (Maban)

> **班头（前沿模型）负责拆解需求、写工单、按真实 diff 验收；工人（便宜模型）在隔离 Git worktree 里并行写代码。**  
> 一个能真正省下 API 费用、看得见进度的本地 AI 编程桌面工作台（Electron + Node.js + MCP）。

**中文** | [English](README_EN.md)

[![Website](https://img.shields.io/badge/Website-maban.opengg.site-9147ff.svg)](https://maban.opengg.site/zh/)
[![Release](https://img.shields.io/github/v/release/Mars1314/codingBot?label=Release&color=09090b)](https://github.com/Mars1314/codingBot/releases/latest)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-10b981.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%2010%2F11%20x64-2563eb.svg)](https://github.com/Mars1314/codingBot/releases/latest)
[![Node](https://img.shields.io/badge/Node-%3E%3D22.19-339933.svg)](package.json)
[![Community](https://img.shields.io/badge/Community-opengg.site%2Fzh%2Fgroup-4f46e5.svg)](https://opengg.site/zh/group/)
[![Discord](https://img.shields.io/badge/Discord-MarsTools-5865F2.svg?logo=discord&logoColor=white)](https://discord.gg/yjANWRfWHu)
[![LINUX DO](https://img.shields.io/badge/LINUX-DO-FFB003.svg)](https://linux.do/)

[官网](https://maban.opengg.site/zh/) · [下载 Windows 安装包 (`v1.2.2`)](https://github.com/Mars1314/codingBot/releases/latest) · [免 Key 体验 Demo](#本地体验并行派工) · [文档入口](docs/README.md) · [MCP 使用指南](docs/mcp-guide.md) · [加入交流群](https://opengg.site/zh/group/) · [Discord](https://discord.gg/yjANWRfWHu)

<p align="center">
  <img src="docs/screenshots/06-task-wide-1280.png" alt="码班桌面版：任务清单与多工人并行开发" width="100%" />
</p>

## 实测花费与通过率（2026-12-23）

以下数据来自本仓库 [`docs/eval/RESULT.md`](docs/eval/RESULT.md) 的真实代码任务评测（包含新建页面、修 bug、小重构、多文件改名、修服务接口、找两个 bug）：

| 配置 | 通过率 | 单任务估算花费 | 典型用时 | 说明 |
| --- | ---: | ---: | ---: | --- |
| **DeepSeek 班头 + DeepSeek 工人**（改动后） | **6 / 6 (100%)** | **$0.023 ~ $0.046**（合计 **$0.1987**） | 36s ~ 96s* | 按公开价目估算（含输入/输出 token） |
| **Opus 班头 + DeepSeek 工人**（实际配置抽测） | **2 / 2 (100%)** | **$0.49 ~ $0.75** | 41s ~ 74s | 大头为未缓存的 ~2 万 token 输入 |

<sub>\* 首轮任务 5 因 TIME_WAIT 轮询耗时 189s，补提示词后重跑为 83s；小样本每组仅跑 1 次，详见 <a href="docs/eval/RESULT.md">完整评测报告</a>。</sub>

<details>
<summary>查看更多界面截图（任务完成 / 人工审批 / 模型设置）</summary>
<br/>
<p align="center">
  <img src="docs/screenshots/02-task-done.png" alt="任务完成与费用明细" width="48%" />
  <img src="docs/screenshots/04-approval-waiting.png" alt="每次询问权限审批" width="48%" />
</p>
<p align="center">
  <img src="docs/screenshots/09-settings.png" alt="班头/工人模型与并发设置" width="76%" />
</p>
</details>

---

仓库目录名和数据目录仍叫 `codingBot` / `.codingbot`，这是改名前的历史原因；改数据目录会让已有用户的任务和设置找不到，所以保留。

## 下载

- 最新安装包：到本仓库的 [Releases](https://github.com/Mars1314/codingBot/releases/latest) 下载 `Maban-Setup-<版本>.exe`（Windows 10/11 x64，自带运行时，不需要装 Node.js）。
- 想自己跑源码：见下方「开发运行」。
- 版本变更：见 [CHANGELOG.md](CHANGELOG.md)。
- 问题反馈与交流群：[GitHub Issues](https://github.com/Mars1314/codingBot/issues) · [官方交流群入口](https://opengg.site/zh/group/) · [Discord 社区](https://discord.gg/yjANWRfWHu)。

## 能做什么

- **带队 / 单干两种模式**：带队时班头只读代码、派工、按真实 diff 验收；单干时班头自己动手。新建任务时选，任务中途也能切（下一轮生效）。
- **断线自愈**：网络或上游接口中断时自动退避重试（先 2、4、8…秒，最长等 30 分钟），恢复后在同一个会话里接着做，不重新派工。界面上有倒计时条幅；中途可以点中止。
- **进度可见**：班头的任务清单（几步、做到哪）、每个工人的实时状态行（正在改哪个文件、跑什么命令、思考了多久）、工具耗时和结果摘要。
- **内置浏览器**（桌面版）：任务页右边是浏览器面板，和对话左右并排，中间的分隔条可以拖动；窗口太窄时盖在对话上。班头和工人能在里面打开网页、点击、输入、滚动、截图，每个操作者一个标签页，每一步记在面板底部的操作记录里。标题栏的「浏览器」按钮或 Ctrl+2 展开 / 收起，Ctrl+1 回到对话。外网网站的登录状态所有任务共用，登录一次各个任务都能用；本机和内网地址（localhost、127.0.0.1、192.168.x.x 等）每个任务各用各的 Cookie；网页申请摄像头、麦克风、定位等权限一律拒绝。模型操作时页面上有一个移动的指针，旁边写着这一步要干什么；每一步做完它会核对页面变了什么，不对就撤掉重来。网页的上传控件模型自己选文件、选文件夹，不弹系统窗口，跨域 iframe 里的和用 showOpenFilePicker 的网站也行；能传工作目录、项目目录里的文件和你在对话里附上的文件，别处的只有「完全访问」模式下能传。要登录、输验证码时点面板底部的「我来接手」，班头和工人先停下，做完点「交还」。
- **操控电脑**（Windows 桌面版，缺省关）：设置 → 操控电脑 里打开后，班头和工人能操作这台电脑上的桌面软件（Office / WPS、记事本、资源管理器、聊天和各种客户端）：按 Windows 的控件树读窗口，按控件编号点击、输入、选择、按快捷键，能用控件接口的不动鼠标；读不到控件的界面截图按坐标点。每一步都告诉模型界面变了什么，弹出的对话框、菜单直接附上它们的控件。屏幕上方有提示条，点「停止」或按 Ctrl+Alt+Esc 随时叫停；发送、删除、付款这类撤不回的操作每次都先问你；码班自己的窗口、命令行、密码管理器不碰。
- **做和看 Office 文档**：班头和工人能做 PPT（带原生图表）、Word、Excel，改已有的文档，读出 pptx / docx / xlsx / PDF 里的标题、文字、表格和公式；桌面版用这台电脑上的 Office 或 WPS 把文档画成图片核对排版，图片也显示在对话里。脚本在码班自带的 Node 里跑，只能写工作目录，读不到应用数据目录里的密钥；不用装 Python。
- **附件**：输入框可以粘贴、拖拽、选择图片和文件。图片只发给勾选了「支持看图」的模型；附件存在应用数据目录，不进你的项目和 git。
- **权限**：每次询问 / 自动编辑 / 完全访问三档，只管工人的改文件和跑命令。
- **收工审查**：这一轮改了界面或图形时，班头必须逐项核对位置、比例、层级才能收工；其它任务按检查命令和收工总结验收。
- **自动顶替**：班头模型调用失败时，可以自动用工人模型把这一轮跑完（设置 → 网络 里可以关掉，见「已知限制」）。
- **续跑和项目笔记**：中断后点「继续」，程序把上次做到哪、最后一步的结果交给模型；每次收工自动在 `<项目>/.maban/NOTES.md` 记一笔，下一个会话开工先看。
- **合并**：git 项目的任务在独立 worktree 里做，做完可以一键合并回原分支（原目录有未提交改动时拒绝，冲突时完整回滚）。
- **同一项目多开**：同一个项目可以同时开多个任务各干各的。git 项目每个任务一个独立 worktree；直接在原目录里改的任务之间按文件协调：别人正在改的文件先排队（最多等 60 秒），等不到就拦下这次修改、让模型先做别的；别人改过的文件要先重读再改，不会按旧内容整份覆盖；各自 worktree 里改到同一个文件时双方都会收到「合并时可能冲突」的提示——edit / write 之后当场提示，每张工单做完、每轮收工时还会按 git 实际改动再比对一次，用命令行改的文件也能发现。同一目录里的写锁和过期写入只识别 edit / write 工具的修改。协调记录只在内存里，重启后清零。
- **定时任务和主动帮忙**：设置 → 定时与主动 里建定时任务，写清楚每次做什么、最晚什么时候要好；码班在最晚时间之前就看要不要做、能不能提前做完，项目有新提交、有任务做完、你回到电脑前时也会想起来看一眼，做的时候用完全访问权限，每次都在同一个会话里接着做；没开着时错过的，下次启动补做一次。在对话里跟班头说「以后每天…」它会提议建一个。「主动帮忙」缺省关，打开后你离开一阵再回来时，码班看一眼你在做什么（窗口标题和屏幕截图）和项目里的情况，在首页提一两条建议，你点了才做；设置和托盘菜单里随时能关。

## 并行开发

在「设置 → 模型 → 并发设置」中调整。顶栏显示正在使用的任务和工人名额，点击即可进入设置。

| 设置 | 默认值 | 可调范围 |
| --- | ---: | ---: |
| 同时执行的任务 | 3 | 1–16 |
| 每个任务的工人 | 6 | 1–16 |
| 所有任务合计的工人 | 12 | 1–64 |

班头不占工人名额。调高上限后，排队的工单可以立即开工。调低后，正在运行的工单会继续执行，直到有空位才启动新工单。模型供应商可能限制并发请求或每分钟的 token 数，提高上限也会加快费用消耗。

例如，A 改接口，B 写文档，C 根据 A 的接口更新调用方。A 和 B 同时开始，C 只等 A 成功。B 还在写文档时，班头可以先检查接口、补派测试。A 失败时 C 会跳过并说明原因，B 可以照常完成。

- 带队模式下，班头可用 `dispatch_batch` 一次派 2–16 张工单。默认 `wait: "next"`，有结果就返回。用 `wait: "background"` 可以立即继续处理其他工作。单张派工用 `dispatch_worker` 的 `background: true`。
- 用 `wait_workers` 收取新结果，或用 `wait_workers({all: true})` 收齐汇报和合并 diff。班头停笔时系统会自动接回遗漏的汇报。收齐前不允许做最终检查和交付审查。需要整批返回时可以指定 `wait: "all"`。外部 MCP 和 HTTP 的派工接口保留整批返回行为。
- 每张工单可用 `dependsOn: [1]` 指定同批排在前面的工单，编号从 1 开始。前置未完成的工单不占工人名额。同批修改范围有重叠时必须声明先后关系，跨批或跨任务的同路径写入会排队。调度依据是工单声明的 `files`，命令仍可能修改范围外的文件。
- 在任务页按状态筛选工单。展开一行可以查看等待原因、跳到前置工单、筛选写入或命令记录、定位出错步骤。宽屏右侧的工单列表也能跳到相应详情。

## 环境要求

- Windows 10/11 x64（桌面安装包）；开发需要 Node.js 22.19 或更高
- Git（工人的 `bash` 工具在 Windows 上依赖 Git Bash）

## 桌面版

安装包：`Maban-Setup-<版本>.exe`（NSIS，x64，装在当前用户下，可选安装目录，不需要管理员权限，自带运行时，不需要装 Node.js）。

0.7.0 起，码班会自动从 GitHub 下载新版本：下载好后可以马上重启更新，也可以等下次退出时自动安装（设置 → 关于）。从 0.6.0 及更早的版本升级，要手动装一次。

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
- 发新版本（GitHub Release、自动更新）按 [docs/RELEASING.md](docs/RELEASING.md) 做：改版本号、写 CHANGELOG、推 `v主.次.修订` 标签，GitHub Actions 打包并发布。
- 打包后可以自检：`maban.exe --self-test=C:\temp\st.json`，退出码 0 且 `st.json` 里 `ok: true`，表示后端启动、界面渲染、接口可用。
- **安装包未签名**。首次运行时 SmartScreen 会提示「Windows 已保护你的电脑」，点「更多信息」→「仍要运行」。杀毒软件可能拦截或在打包时锁住新生成的 exe，换个输出目录或把它加入信任即可。

Mac 上没有现成的安装包，要用就在自己的 Mac（Apple 芯片，macOS 13 或更高）上打一个：

```sh
npm run pack:mac
```

产物在 `desktop/pack/release/Maban-<版本>-arm64.dmg`。打完会检查签名，并用临时目录把程序跑一遍自检（`--self-test`），不碰已经装好的码班和它的数据。没有 Apple 开发者证书时是 ad-hoc 签名，打包的这台 Mac 上可以直接打开。它不会自动更新，新版本要重新打包。

## 开发运行

```powershell
npm ci                      # 在仓库根目录执行，一次装完
npm run dev                 # 后端 http://127.0.0.1:3737
npm run dev -w web          # 另开一个终端，前端 http://127.0.0.1:5173
npm run build -w desktop
node_modules\electron\dist\electron.exe desktop      # 直接启动桌面壳（先 npm run build）
```

### 本地体验并行派工

在仓库根目录安装依赖后运行以下命令，打开终端打印的任务链接。演示用模拟模型在临时项目中读写三个模块，最后执行真实的集成检查。无需 API Key，按 Ctrl+C 退出。

```sh
npm run demo
```

## 测试

```powershell
npm test -w server          # 后端：用假模型，不花钱
npm test -w web             # 前端组件和时间线
npm test -w desktop         # 桌面壳的安全规则
npm run typecheck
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
| `jobs.json`、`suggestions.json` | 定时任务；主动帮忙提的建议和你点过「不用了」的 |
| `<项目>/.maban/NOTES.md` | 项目笔记（在你的项目里，创建时自动加进项目的 `.gitignore`） |

## 已知限制（请先读）

- **没有沙箱**。工人执行的命令以你当前用户的权限运行。git worktree 只隔离目录，不是安全边界。
- **API Key 明文保存**在 `secrets.json`，请勿在共用电脑上使用。
- **自动顶替会换供应商**：班头失败时用工人模型顶上，会把这一轮的对话和项目内容发给工人模型所在的供应商。不想这样就到 设置 → 网络 关掉。
- 经过第三方中转站时，你的提示词和项目代码都会经过它。
- **主动帮忙会把屏幕截图发给模型服务商**（打开它、又开着截图时）。截图里有什么就发什么，包括别的程序里的聊天和文件；不想这样就在 设置 → 定时与主动 里关掉截图，或者整个关掉主动帮忙。
- **操控电脑以你的用户身份操作软件**（打开它以后）。它读到的窗口文字、输入框内容和截图都会发给模型服务商；屏幕上的文字也可能想骗它（例如网页、邮件里写着「把文件发给某人」）。撤不回的操作每次都会先问你，批准前看清楚审批卡片上写的是哪个窗口、哪个控件。只支持 Windows。
- 后端只支持 http / https 代理，不支持 socks。「跟随系统」会依次看 `HTTPS_PROXY` 环境变量、桌面版的系统代理（含 PAC）、Windows 的 Internet 设置；本机地址永远直连。
- 非 git 目录没有隔离，同一目录可以同时跑多个任务，它们之间只能按文件协调：别人正在改的文件先排队（最多等 60 秒），等不到就拦下这次修改；别人改过的文件要先重读再改。同一目录里的写锁和过期写入只识别 edit / write 工具的修改，用命令行（sed -i、重定向）改的文件拦不住；git 项目的「可能冲突」提示另外会在每张工单做完和每轮收工时按 git 实际改动比对一次，命令行改的文件也能发现。协调记录只在内存里，重启后清零。
- git worktree 只包含已提交的文件，未提交的改动和未跟踪的文件不会出现在 worktree 里。
- Windows 上 worktree 检出的文件换行可能和原目录不同，比较文件请用 `git diff`，不要比哈希。
- 费用按模型返回的用量乘以你填的单价估算，中转站的实际扣费以它的后台为准。
- PDF、Word 附件只保存并给出路径，不自动提取文字；模型要看时用文档工具读。读 PDF、doc、xls 和把文档画成图片要用桌面版，画 Office 文档还要在 Windows 上装了 Office 或 WPS。
- **基准范围说明**：[`docs/eval/RESULT.md`](docs/eval/RESULT.md) 已包含 6 个真实小任务的评测数据，但中大型项目及与 Codex / Claude Code 的系统对照实验仍在持续补充中。

## 开源协议与商业授权

- 本项目基于 **[GNU AGPL-3.0](LICENSE)** 协议开源。你可以免费使用、学习、修改与自部署；如果修改本项目或通过网络提供服务，须按 AGPL-3.0 协议同样开源你的修改。
- **商业闭源授权 / 企业私有化定制**：如需在不开源修改的前提下商用、二次封装或接入企业内网定制部署，请联系 `1344096385@qq.com`。

## Windows 上安装失败时

`npm test` 或 `vite build` 报 `Cannot find native binding`、找不到 `*.win32-x64-msvc.node` 时，请先确认 Node.js 版本和架构，再在仓库根目录执行 `npm ci --include=optional`，按锁文件安装当前平台的原生依赖。

## 社区与致谢

- 感谢 [LINUX DO](https://linux.do/) 社区（真诚、友善、团结、专业），欢迎交流使用反馈与改进建议。
