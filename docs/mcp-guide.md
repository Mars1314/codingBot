# 码班（Maban）MCP 使用指南

码班内置了一个零外部依赖的标准 **MCP（Model Context Protocol）Server**（stdio 传输）。
通过它，你可以把 **Antigravity、Claude Desktop、Cursor、Claude Code、Windsurf、Cline** 等任意支持 MCP 的客户端作为「班头（强模型）」，直接指挥码班的工人模型在隔离工作区里并行写代码、跑检查；同时，**码班桌面版界面会实时同步显示任务清单、并行工单看板、工人思考与工具日志、权限审批和一键合并**。

---

## 1. 准备工作

1. **确保码班服务端入口已构建**（从源码运行时）：
   ```powershell
   npm ci
   npm run build -w server
   ```
   构建后会生成 `server/dist/mcp.js`（下文配置中的路径请替换为你本机的实际绝对路径）。

2. **启动码班并配好工人模型**：
   - 打开 **码班桌面版**（`maban.exe`），或在仓库根目录运行 `npm run dev`。
   - 进入码班 **设置 → 密钥** 与 **设置 → 模型**，确保配好了至少一个**工人模型**和对应 API Key（外部客户端接管后，码班不再调用自己的班头模型）。

---

## 2. 工作原理与服务发现

`server/dist/mcp.js` 通过标准输入/输出（NDJSON JSON-RPC 2.0）与 MCP 客户端通信，接到工具调用后自动寻找本地运行中的码班后端，按以下顺序探测：

1. 环境变量 `MABAN_URL`（例如 `http://127.0.0.1:3737`）
2. 数据目录下的发现文件 `%USERPROFILE%\.codingbot\server.json`（受 `CODINGBOT_HOME` 环境变量控制，码班启动时自动写入、关闭时清理）
3. 默认开发地址 `http://127.0.0.1:3737`

> 只要码班桌面版或 `npm run dev` 开着，MCP 就能自动连上当前实例；如果没开，工具会直接返回提示「请先打开码班桌面版（或在项目目录运行 `npm run dev`）」。

---

## 3. 各客户端接入配置

将下面的 `<repo>` 替换为你本机 `codingBot` 仓库的绝对路径（例如 Windows 下 `c:\\Users\\你的用户名\\Desktop\\codingBot`）。

### 3.1 通用 JSON 配置模板（适用于大多数支持 `mcpServers` 的客户端）

```json
{
  "mcpServers": {
    "maban": {
      "command": "node",
      "args": [
        "<repo>/server/dist/mcp.js"
      ]
    }
  }
}
```

如果不想先 `build`，也可以直接用 `tsx` 跑源码：

```json
{
  "mcpServers": {
    "maban": {
      "command": "npx",
      "args": [
        "--prefix",
        "<repo>/server",
        "tsx",
        "<repo>/server/src/mcp.ts"
      ]
    }
  }
}
```

### 3.2 常见客户端配置文件位置

| 客户端 | 配置文件路径（Windows / macOS & Linux） | 说明 |
|---|---|---|
| **Antigravity** | `%USERPROFILE%\.gemini\antigravity\mcp_config.json`（`~/.gemini/antigravity/mcp_config.json`） | 使用通用 `mcpServers` 模板 |
| **Claude Desktop** | `%APPDATA%\Claude\claude_desktop_config.json` / `~/Library/Application Support/Claude/claude_desktop_config.json` | 使用通用 `mcpServers` 模板，改完重启应用 |
| **Cursor** | `~/.cursor/mcp.json`（全局）或 `<项目>/.cursor/mcp.json`（项目级） | 使用通用 `mcpServers` 模板，在 Settings → MCP 刷新 |
| **Windsurf** | `%USERPROFILE%\.codeium\windsurf\mcp_config.json`（`~/.codeium/windsurf/mcp_config.json`） | 使用通用 `mcpServers` 模板 |
| **Claude Code** | 项目根目录 `.mcp.json`（`mcpServers` 格式），或直接命令行添加 | 见下方命令 |
| **Cline / Roo Code** | 插件设置里的 `cline_mcp_settings.json` | 使用通用 `mcpServers` 模板 |

**Claude Code 一行命令添加：**

```powershell
claude mcp add maban -- node c:\Users\Administrator\Desktop\codingBot\server\dist\mcp.js
```

**自定义数据目录或端口（可选）：**
如果你给码班设置了非默认的 `CODINGBOT_HOME` 或固定端口，可在配置里加上 `env`：

```json
{
  "mcpServers": {
    "maban": {
      "command": "node",
      "args": ["<repo>/server/dist/mcp.js"],
      "env": {
        "CODINGBOT_HOME": "D:\\my-maban-data",
        "MABAN_URL": "http://127.0.0.1:3737"
      }
    }
  }
}
```

---

## 4. 提供的工具一览（共 10 个）

| 工具名 | 用途 | 关键参数 |
|---|---|---|
| `maban_list_tasks` | 列出码班当前任务、状态、工作目录和费用 | 无 |
| `maban_list_models` | 列出已配置好 API Key 的可用模型 | 无 |
| `maban_create_task` | 创建外部班头任务（建 worktree / 协调），码班界面立刻可见 | `projectPath`, `prompt`, 可选 `workspace` (`isolated`/`inplace`), `permissionMode`, `worker` |
| `maban_update_plan` | 更新码班界面右侧的任务进度清单 | `taskId`, `items` (`[{ text, status: 'pending' \| 'in_progress' \| 'done' }]`) |
| `maban_dispatch_worker` | 派发 1 张工单给码班工人执行，返回汇报与真实 `git diff` | `taskId`, `order` |
| `maban_dispatch_batch` | 一次派发 2–16 张工单，独立分支并行，前置成功后自动启动后继 | `taskId`, `title`, `orders`, 可选 `step` |
| `maban_run_check` | 运行项目（或全局）检查命令并在界面输出检查卡片 | `taskId` |
| `maban_get_changes` | 获取工作区相对于起点的真实 git 改动清单与 diff | `taskId` |
| `maban_merge_task` | 将隔离 worktree 的改动一键合并回原分支（冲突自动回滚） | `taskId` |
| `maban_finish_task` | 收尾任务：闭合清单、比对冲突、写 `.maban/NOTES.md` 并置为 `idle` | `taskId`, 可选 `summary` |

---

## 5. 标准使用流程（建议直接复制给 AI 客户端）

在外部客户端里，你可以这样向你的顶级模型下指令：

> 用 `maban` MCP 工具在码班里协同完成这个需求：
> 1. 先调用 `maban_create_task` 在项目 `<项目路径>` 创建任务。
> 2. 自己读相关代码，用 `maban_update_plan` 列出施工步骤。
> 3. 把具体改动拆成明确工单，通过 `maban_dispatch_worker` 或 `maban_dispatch_batch` 派给码班工人执行。
> 4. 根据返回的真实 `git diff` 和 `maban_run_check` 结果验收；不满意就继续派工返工。
> 5. 全部验收通过后调用 `maban_finish_task` 收尾（需要合并时再调 `maban_merge_task`）。

### 在批次内设置依赖

假设第 1 张改接口，第 2 张写文档，第 3 张修改调用方。给第 3 张工单加上 `"dependsOn": [1]`，它就会在接口改好后启动，无须等文档。若要同时等接口和文档，填 `"dependsOn": [1, 2]`。编号从 1 开始，只能引用本批更早的工单。这个编号与清单中的 `step` 相互独立。

同批两张工单要修改同一文件或重叠目录时，需要用依赖明确先后。前置工单失败会跳过其下游，其他分支继续执行。外部调用仍在整批结束后返回汇总、命令记录和工作区 diff。收到错误时请查看汇报，按需补派失败和跳过的工单。

### 工单校验规则（避免被打回）
码班会在派工入口自动拦截含糊工单，外部客户端派工时需满足：
- `files`：非空数组，明确允许修改的文件或目录；
- `instructions` 至少 30 个字，写清改哪里、怎么改。
- `plan`：至少 2 步，每步至少 10 个字；
- `evidence`：至少 30 个字，把你查到的文件行号、现状代码和用户原话要点写进去；
- `acceptance`：必须可执行或可观察（如 `npm test 全绿`），不要写「功能正常」「没问题了」等空话。

---

## 6. 常见问题排查

- **提示「连接不上码班服务」**
  - 检查码班桌面版或 `npm run dev` 是否正在运行；
  - 检查码班与 MCP 配置里的 `CODINGBOT_HOME` 是否指向同一目录（默认都是 `%USERPROFILE%\.codingbot`）。
- **创建任务返回有未提交改动**
  - 当项目存在未提交改动且未指定 `workspace` 时，码班会返回未提交文件列表并拒绝静默隔离。让客户端重新调用 `maban_create_task` 并传入 `workspace: "isolated"`（从最新提交隔离开工）或 `workspace: "inplace"`（直接在原目录里改）即可。
- **Windows 路径报错或找不到 `mcp.js`**
  - JSON 里 Windows 反斜杠要写成双反斜杠 `\\`（或改用正斜杠 `/`）；
  - 确认已执行过 `npm run build -w server`，`server/dist/mcp.js` 真实存在。
