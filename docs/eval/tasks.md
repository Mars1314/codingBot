# S4c 真实任务集（小规模）

> 每个任务都有**可执行检查**，用命令判定通过，不靠人眼。检查在任务结束后由 `server/scripts/eval-run.mjs` 跑。
> 任务只写临时目录，不动仓库，不进 git。

| # | 任务 | 初始文件 | 提示词要点 | 通过检查（exit 0 即通过） |
|---|---|---|---|---|
| 1 | 新建页面 | 无 | 在项目根目录创建 `index.html`，含一个 `<h1>` 标题和一个 `<p>` 段落 | `node -e "const s=require('fs').readFileSync('index.html','utf8'); if(!/<h1>/.test(s)||!/<p>/.test(s)) process.exit(1)"` |
| 2 | 修 bug | `sum.js` 里 `sum` 写错（`a - b`） | 修好 `sum.js`，让 `sum(1,2)` 等于 3，不要改动导出 | `node -e "const {sum}=require('./sum.js'); if(sum(1,2)!==3) process.exit(1)"` |
| 3 | 小重构 | `utils.js` 里字符串 `'你好，世界'` 重复三次 | 把重复字符串提取成一个常量 `GREETING`，行为不变 | `node -e "const s=require('fs').readFileSync('utils.js','utf8'); if(!/const GREETING\s*=/.test(s)) process.exit(1); const u=require('./utils.js'); if(u.a()!=='你好，世界') process.exit(1)"` |

## 两种模式

- **A：主 + 打工**（本项目架构）——`eval-run.mjs` 实际跑的就是这个。
- **B：单个强模型直接做**——**本版未跑**。原因：本项目主模型的工具白名单是
  `read/grep/find/ls/dispatch_worker/run_check/propose_memory/update_plan`，**没有 edit/write**，
  它无法直接改文件；要跑 B 得单独写一个 pi 会话壳（用打工模型的工具集 + 强模型），
  属于新代码而不是配置切换。在 1 美元预算内没有做，如实标注。

## 已知局限

- 3 个任务、每个跑 1 次，**没有统计意义**，只能说明「在本机、这套模型上，这几个任务能不能做完」。
- 检查只看行为结果，不看代码质量（例如重构是否真的优雅）。
