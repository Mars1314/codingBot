# 真实任务集（小规模）

> 每个任务都有**可执行检查**，用命令判定通过，不靠人眼。检查在任务结束后由 `server/scripts/eval-run.mjs` 跑。
> 任务只写临时目录，不动仓库，不进 git。`node server/scripts/eval-run.mjs --selftest` 不调模型，确认每个任务「原样不通过、按标准改法改完通过」，检查本身没写错。

| # | 任务 | 初始文件 | 提示词要点 | 通过检查 |
|---|---|---|---|---|
| 1 | 新建页面 | 无 | 在项目根目录创建 `index.html`，含一个 `<h1>` 标题和一个 `<p>` 段落 | 文件里有 `<h1>` 和 `<p>` |
| 2 | 修 bug | `sum.js` 里 `sum` 写错（`a - b`） | 修好 `sum.js`，让 `sum(1,2)` 等于 3，不要改动导出 | `sum(1,2) === 3` |
| 3 | 小重构 | `utils.js` 里字符串 `'你好，世界'` 重复三次 | 把重复字符串提取成一个常量 `GREETING`，行为不变 | 有 `const GREETING =`，三个函数返回值不变 |
| 4 | 多文件改名 | `src/` 下 4 个文件用到 `fetchUser`，`test.js` 是验收测试 | 统一改名为 `loadUser`（定义、导出、调用处、注释），不许改 `test.js` | `test.js` 没被改、`node test.js` 通过、`src/` 里不再出现 `fetchUser` |
| 5 | 修服务接口 | `server.js`：`/api/sum` 返回 `a - b` | 修好接口，**把服务真正跑起来用真实请求验证**，验证完关掉服务 | 换一个端口启动 `server.js`，`a=1&b=2`、`a=5&b=-2` 都返回 `{"sum":3}` |
| 6 | 找两个 bug | 6 个文件的小购物车库，`cart.js` 小计漏算第一项、`discount.js` 打折公式写反，`test.js` 是验收测试 | 只说「node test.js 有用例失败，找出原因修好」，不说在哪 | `test.js` 没被改、`node test.js` 全部通过 |

任务 4 要搜代码、改多个文件，用来看工人是用 read / grep 工具还是 bash 读文件；任务 5 要后台起服务再验证，用来看工人是轮询等服务还是固定 sleep；任务 6 要班头先读代码定位，配合 `--sup-window` 把班头窗口调小，可以在小任务里触发上下文瘦身。

## 常用跑法

```bash
# 默认用本机设置里的班头 / 工人模型，带队模式
node --import tsx server/scripts/eval-run.mjs --tasks=1,2,3 --max-usd=0.9 --write

# 指定模型（服务商/模型[:思考档]），存明细，之后并排对比
node --import tsx server/scripts/eval-run.mjs --tasks=1,2,3,4,5,6 --sup=kiro/claude-opus-5-5-thinking:high --wrk=154/deepseek-v4.1-flash:high --label=改动后 --json=/tmp/b.json
node server/scripts/eval-run.mjs --compare=/tmp/a.json,/tmp/b.json --write

# 单干模式（班头自己动手，没有工人）
node --import tsx server/scripts/eval-run.mjs --tasks=4,6 --mode=solo
```

花费按会话记录里每次调用的 token 用量和公开价目估算：中转站的模型在设置里价格多半填 0，程序自己记的花费也就是 0。有的中转站流式返回时不报输入 token，这时按会话内容估算，报告里标「≈」。

## 已知局限

- 每个任务每组只跑 1 次，**没有统计意义**，只能说明「在本机、这套模型上，这几个任务能不能做完、大概多快、花多少」。
- 检查只看行为结果，不看代码质量（例如重构是否真的优雅）。
- 评测只起后端，没有桌面端，用不了 browser / inspect_page，界面类任务的质量审查不在这里测。
