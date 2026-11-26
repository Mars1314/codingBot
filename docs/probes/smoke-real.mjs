// 阶段 S：真实模型冒烟。验证四个假设：
//   T1 真实费用 > 0    T2 打工模型能成功调用 write 和 bash
//   T3 中文文件按 UTF-8 读写正常    T4 中止主会话后打工会话也停止
//
// 用法（PowerShell，key 只放环境变量，不要写进文件，脚本不会打印 key）：
//   cd <装好依赖的目录>     # 需要 @earendil-works/pi-coding-agent@1.6.1、@earendil-works/pi-ai@1.6.1、typebox@1.3.27
//   [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
//   $env:SMOKE_SUP_PROVIDER="anthropic"; $env:SMOKE_SUP_MODEL="claude-opus-5-5"; $env:SMOKE_SUP_KEY="..."
//   $env:SMOKE_WORKER_PROVIDER="deepseek"; $env:SMOKE_WORKER_MODEL="deepseek-flash"; $env:SMOKE_WORKER_KEY="..."
//   node smoke-real.mjs
//
// 每个角色(SUP / WORKER)支持的环境变量：
//   SMOKE_<R>_PROVIDER  内置 provider id（用自定义端点时可省略）
//   SMOKE_<R>_MODEL     模型 id（必填）
//   SMOKE_<R>_KEY       API key（内置 provider 若已用自己的环境变量配好，可省略）
//   SMOKE_<R>_BASEURL   设置后改为注册自定义端点（用于代理/网关），此时下面两项生效
//   SMOKE_<R>_API       openai-completions（默认）| anthropic-messages | openai-responses
//   SMOKE_<R>_COST      "输入,输出,缓存读,缓存写"，每百万 token 美元，默认 "1,1,0,0"
//   SMOKE_<R>_THINKING  思考强度，默认 off
//   SMOKE_<R>_REASONING "1" 表示该自定义模型支持思考，默认 0
//   SMOKE_<R>_COMPAT    JSON，传给模型的 compat 配置（如 DeepSeek 要求回传 reasoning_content 时用）
// 其它：SMOKE_MAX_USD 总花费上限，默认 0.5，超过自动中止。

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Type } from "typebox";
import {
	createAgentSession,
	DefaultResourceLoader,
	defineTool,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";

const env = process.env;
const MAX_USD = Number(env.SMOKE_MAX_USD ?? "0.5");
const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function record(id, pass, detail) {
	results.push({ id, pass });
	console.log(`${pass ? "PASS" : "FAIL"} ${id} ${detail}`);
}

function roleCfg(role) {
	const R = role.toUpperCase();
	return {
		role,
		provider: env[`SMOKE_${R}_PROVIDER`],
		model: env[`SMOKE_${R}_MODEL`],
		key: env[`SMOKE_${R}_KEY`],
		baseUrl: env[`SMOKE_${R}_BASEURL`],
		api: env[`SMOKE_${R}_API`] ?? "openai-completions",
		cost: env[`SMOKE_${R}_COST`] ?? "1,1,0,0",
		thinking: env[`SMOKE_${R}_THINKING`] ?? "off",
		reasoning: env[`SMOKE_${R}_REASONING`] === "1",
		compat: env[`SMOKE_${R}_COMPAT`] ? JSON.parse(env[`SMOKE_${R}_COMPAT`]) : undefined,
	};
}

const base = join(tmpdir(), "codingbot-smoke");
rmSync(base, { recursive: true, force: true });
const agentDir = join(base, "agent");
mkdirSync(agentDir, { recursive: true });
const rt = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") });

async function resolveModel(cfg) {
	if (!cfg.model) throw new Error(`缺少 SMOKE_${cfg.role.toUpperCase()}_MODEL`);
	let providerId = cfg.provider;
	if (cfg.baseUrl) {
		providerId = `smoke-${cfg.role}`;
		const [i, o, cr, cw] = cfg.cost.split(",").map(Number);
		rt.registerProvider(providerId, {
			name: providerId,
			baseUrl: cfg.baseUrl,
			api: cfg.api,
			models: [{ id: cfg.model, name: cfg.model, reasoning: cfg.reasoning, input: ["text"], cost: { input: i, output: o, cacheRead: cr, cacheWrite: cw }, contextWindow: 128000, maxTokens: 8192, ...(cfg.compat ? { compat: cfg.compat } : {}) }],
		});
	}
	if (!providerId) throw new Error(`缺少 SMOKE_${cfg.role.toUpperCase()}_PROVIDER`);
	if (cfg.key) await rt.setRuntimeApiKey(providerId, cfg.key);
	if (!rt.hasConfiguredAuth(providerId)) throw new Error(`${providerId} 没有可用的 key`);
	const model = rt.getModel(providerId, cfg.model);
	if (!model) throw new Error(`找不到模型 ${providerId}/${cfg.model}`);
	return model;
}

const supCfg = roleCfg("sup");
const wrkCfg = roleCfg("worker");
const supModel = await resolveModel(supCfg);
const wrkModel = await resolveModel(wrkCfg);
console.log(`主模型 ${supModel.provider}/${supModel.id}，打工模型 ${wrkModel.provider}/${wrkModel.id}，费用上限 $${MAX_USD}`);
console.log(`目录里的单价(每百万 token): 主 ${JSON.stringify(supModel.cost)}  工 ${JSON.stringify(wrkModel.cost)}`);

const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: true, maxRetries: 2 }, defaultProjectTrust: "never", cacheWarming: "off" });
async function loader(cwd, extra) {
	const l = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, appendSystemPrompt: [extra] });
	await l.reload();
	return l;
}

const SUP_PROMPT = "你是总工。你不直接修改文件。用 dispatch_worker 把活派给打工，每次只派一个工单，读汇报后给出一句话总结。";
const WRK_PROMPT = "你是打工工程师。只完成工单要求的事。完成后用 `## 汇报` 开头简短汇报，列出做过的验证。";

// 跑一次完整的 主→工 流程。onWorkerStarted 在打工会话创建后回调。
async function runScenario(name, prompt, { onWorkerStarted } = {}) {
	const work = join(base, name);
	mkdirSync(work, { recursive: true });
	const state = { supCost: 0, wrkCost: 0, wrkTools: [], worker: null, aborted: false, supervisor: null };
	const guard = () => {
		if (state.supCost + state.wrkCost > MAX_USD && !state.aborted) {
			state.aborted = true;
			console.log(`!! 超过费用上限 $${MAX_USD}，自动中止`);
			state.supervisor?.abort();
		}
	};

	const dispatch = defineTool({
		name: "dispatch_worker",
		label: "派工",
		description: "把一个工单派给打工模型。参数：title 标题，instructions 具体要做什么。返回打工的汇报。",
		parameters: Type.Object({ title: Type.String(), instructions: Type.String() }),
		executionMode: "sequential",
		async execute(_id, params, signal) {
			const { session: worker } = await createAgentSession({
				cwd: work, agentDir, modelRuntime: rt, model: wrkModel, thinkingLevel: wrkCfg.thinking,
				tools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
				resourceLoader: await loader(work, WRK_PROMPT), settingsManager,
				sessionManager: SessionManager.inMemory(work),
			});
			state.worker = worker;
			worker.subscribe((e) => {
				if (e.type === "tool_execution_end") {
					const text = (e.result?.content ?? []).map((c) => c.text ?? "").join("");
					state.wrkTools.push({ name: e.toolName, isError: !!e.isError, text });
				}
				if (e.type === "message_end" && e.message.role === "assistant") {
					state.wrkCost += e.message.usage?.cost?.total ?? 0;
					guard();
				}
			});
			const onAbort = () => worker.abort();
			signal?.addEventListener("abort", onAbort);
			onWorkerStarted?.(state);
			try {
				await worker.prompt(`标题：${params.title}\n说明：${params.instructions}`);
			} finally {
				signal?.removeEventListener("abort", onAbort);
			}
			const summary = (worker.getLastAssistantText() ?? "").slice(0, 4000);
			return { content: [{ type: "text", text: summary || "(打工没有汇报)" }], details: {} };
		},
	});

	const { session: supervisor } = await createAgentSession({
		cwd: work, agentDir, modelRuntime: rt, model: supModel, thinkingLevel: supCfg.thinking,
		tools: ["read", "grep", "find", "ls", "dispatch_worker"], customTools: [dispatch],
		resourceLoader: await loader(work, SUP_PROMPT), settingsManager,
		sessionManager: SessionManager.inMemory(work),
	});
	state.supervisor = supervisor;
	supervisor.subscribe((e) => {
		if (e.type === "message_end" && e.message.role === "assistant") {
			state.supCost += e.message.usage?.cost?.total ?? 0;
			guard();
		}
	});
	return { state, work, supervisor, run: () => supervisor.prompt(prompt) };
}

// ---- 场景 A：T1 T2 T3 ----
console.log("\n== 场景 A：正常完成一个工单 ==");
const A = await runScenario(
	"a",
	"请只派一个工单，让打工完成：1) 创建 hello.txt，内容是 hi；2) 用 bash 工具执行 `echo smoke-ok`，并在汇报里贴出输出；3) 创建 中文.txt，内容是 你好，世界",
);
const t0 = Date.now();
try {
	await A.run();
} catch (e) {
	console.log("场景 A 抛出异常:", e?.message ?? String(e));
}
console.log(`场景 A 耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s，总工结论: ${(A.supervisor.getLastAssistantText() ?? "").slice(0, 300)}`);
const total = A.state.supCost + A.state.wrkCost;
console.log(`费用: 主 $${A.state.supCost.toFixed(5)}  工 $${A.state.wrkCost.toFixed(5)}  合计 $${total.toFixed(5)}`);
record("T1 真实费用大于 0（主和工都应非 0）", A.state.supCost > 0 && A.state.wrkCost > 0, `主 ${A.state.supCost} 工 ${A.state.wrkCost}`);
const wrote = A.state.wrkTools.some((t) => t.name === "write" && !t.isError);
const bashOk = A.state.wrkTools.some((t) => t.name === "bash" && !t.isError && t.text.includes("smoke-ok"));
const errs = A.state.wrkTools.filter((t) => t.isError).map((t) => `${t.name}: ${t.text.slice(0, 120)}`);
record("T2 打工成功调用 write 和 bash", wrote && bashOk, `write ok=${wrote} bash ok=${bashOk} 工具调用共 ${A.state.wrkTools.length} 次${errs.length ? "；错误：" + errs.join(" | ") : ""}`);
const zhPath = join(A.work, "中文.txt");
let zhOk = false;
if (existsSync(zhPath)) {
	const s = readFileSync(zhPath).toString("utf8");
	zhOk = s.includes("你好，世界") && !s.includes("\uFFFD");
}
record("T3 中文文件按 UTF-8 读回正确", zhOk, existsSync(zhPath) ? "文件存在" : "文件不存在");
A.supervisor.dispose();
A.state.worker?.dispose();

// ---- 场景 B：T4 中止级联 ----
console.log("\n== 场景 B：中止主会话，看打工会话是否停止 ==");
const B = await runScenario(
	"b",
	"请只派一个工单，让打工依次创建 f1.txt 到 f8.txt，每个文件 100 行互不相同的内容，每个文件单独一次 write 调用，不要合并。",
);
const countFiles = () => readdirSync(B.work).filter((f) => /^f\d+\.txt$/.test(f)).length;
const bRun = B.run().catch((e) => console.log("场景 B 主会话结束/异常:", e?.message ?? String(e)));
const waitStart = Date.now();
while (!B.state.wrkTools.length && Date.now() - waitStart < 60000 && !B.state.aborted) await sleep(250);
if (!B.state.worker) {
	record("T4 中止后打工会话停止", false, "打工会话没有启动，无法测试（可能是主模型没有调用 dispatch_worker）");
} else {
	const at = countFiles();
	await B.supervisor.abort();
	const abortAt = Date.now();
	let stoppedAfter = null;
	while (Date.now() - abortAt < 5000) {
		if (!B.state.worker.isStreaming) { stoppedAfter = Date.now() - abortAt; break; }
		await sleep(250);
	}
	const c1 = countFiles();
	await sleep(3000);
	const c2 = countFiles();
	const stable = c2 <= c1;
	record("T4 中止后打工会话停止", stoppedAfter !== null && stable, `abort 时已有 ${at} 个文件；停止用时 ${stoppedAfter ?? ">5000"}ms；中止后 1s 内 ${c1} 个、再过 3s 后 ${c2} 个`);
}
await Promise.race([bRun, sleep(3000)]);
B.supervisor.dispose();
B.state.worker?.dispose();

const totalAll = A.state.supCost + A.state.wrkCost + B.state.supCost + B.state.wrkCost;
console.log(`\n全部花费合计 $${totalAll.toFixed(5)}（上限 $${MAX_USD}）`);
console.log(results.every((r) => r.pass) ? "RESULT: 全部 PASS" : `RESULT: 有失败项：${results.filter((r) => !r.pass).map((r) => r.id.split(" ")[0]).join(",")}`);
process.exit(0);
