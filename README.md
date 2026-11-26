# codingBot

主模型（前沿模型）负责拆解、派工和审查，打工模型（便宜的国产模型）在隔离目录里执行具体编码。多个任务可以同时进行，每个任务的会话、目录、费用互相独立。

文档入口：[docs/README.md](docs/README.md)。

## 环境要求

- Node.js 22.19 或更高
- Git（打工模型的 `bash` 工具在 Windows 上依赖 Git Bash）

## 安装和运行

```powershell
npm install                 # 在仓库根目录执行，一次装完
npm run dev                 # 启动后端 http://127.0.0.1:3737
npm run dev -w web          # 另开一个终端，启动前端 http://127.0.0.1:5173
```

浏览器打开 http://127.0.0.1:5173 。首次使用：

1. 右下角“设置” → “密钥”，为要用的 provider 填 API Key。
2. “模型”页签里选默认的主模型和打工模型，可选填检查命令（如 `npm test`），保存。
3. 回到首页，填写项目目录的完整路径，写需求，发送。输入框右下角的 `主`、`工` 可以随时换模型。

如果用中转站或其它兼容端点，在“自定义 provider”页签里添加，再到“密钥”页签给它填 key。

## 测试

```powershell
npm test                    # 后端：存储、引擎、接口（用假模型，不花钱）
npm test -w web             # 前端：时间线逻辑
npm run typecheck
node server/scripts/live-check.mjs   # 真实启动服务并自检（不需要 key）
node server/scripts/dev-check.mjs    # 开发模式自检：演示后端 + vite 代理（不需要 key）
```

端到端（会真实调用模型，花几美分）：先在环境变量里设置 `E2E_SUP_KEY`、`E2E_WRK_KEY`（可选 `E2E_BASE`、`E2E_SUP_MODEL`、`E2E_WRK_MODEL`、`E2E_MAX_USD`），再运行 `node server/scripts/e2e-real.mjs`。它用临时目录，key 不会落盘，超过预算自动中止。

## 数据保存在哪里

`%USERPROFILE%\.codingbot\`（用环境变量 `CODINGBOT_HOME` 可以改）：

| 路径 | 内容 |
|---|---|
| `settings.json` | 设置 |
| `secrets.json` | **API Key，明文保存**，靠系统文件权限保护 |
| `tasks/<id>/` | 每个任务的记录、事件日志、主/打工会话文件 |
| `worktrees/<id>/` | git 仓库任务的独立 worktree |

## 已知限制（请先读）

- **没有沙箱**。打工模型执行的命令以你当前用户的权限运行。git worktree 只隔离目录，不是安全边界。
- **API Key 明文保存**在 `secrets.json`，请勿在共用电脑上使用。
- 非 git 目录没有隔离，同一目录同时只允许一个运行中的任务。
- git worktree 只包含已提交的文件，项目里未提交的改动和未跟踪的文件不会出现在 worktree 里。
- Windows 上 worktree 检出的文件换行可能和原目录不同（git 的换行转换），比较文件哈希会不一致，请用 `git diff` 判断。
- 费用按模型返回的用量乘以模型目录里的单价估算。自定义 provider 的单价由你填写，填错会算错；中转站的实际扣费以它的后台为准。
- 经过第三方中转站时，你的提示词和项目代码都会经过它。
- 省钱效果没有经过对照实验验证，不要把设计文档里的估算当结论。

## Windows 上安装失败时

如果 `npm test` 或 `vite build` 报 `Cannot find native binding` 或找不到 `*.win32-x64-msvc.node`，是 npm 漏装了原生可选依赖。在仓库根目录删除 `node_modules` 和 `package-lock.json`，再执行一次 `npm install`。
