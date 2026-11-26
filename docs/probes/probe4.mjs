// End-to-end check of the supervisor -> worker pattern using pi's faux (scripted) provider.
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	defineTool,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";

const base = join(tmpdir(), "pi-sdk-probe", "e2e");
rmSync(base, { recursive: true, force: true });
const agentDir = join(base, "agent");
const work = join(base, "work");
mkdirSync(agentDir, { recursive: true });
mkdirSync(work, { recursive: true });

const rt = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") });
const sup = fauxProvider({ provider: "faux-sup", models: [{ id: "sup-1", name: "Faux Supervisor", reasoning: true, cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } }] });
const wrk = fauxProvider({ provider: "faux-wrk", models: [{ id: "wrk-1", name: "Faux Worker", cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 } }] });
rt.registerNativeProvider(sup.provider);
rt.registerNativeProvider(wrk.provider);
console.log("PROVIDER_IDS", sup.provider.id, wrk.provider.id);
const supModel = rt.getModel(sup.provider.id, "sup-1");
const wrkModel = rt.getModel(wrk.provider.id, "wrk-1");
console.log("MODELS_RESOLVED", !!supModel, !!wrkModel, "authSup", rt.hasConfiguredAuth(sup.provider.id));
console.log("SUP_THINKING_LEVELS", JSON.stringify(getSupportedThinkingLevels(supModel)));

const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, defaultProjectTrust: "never", cacheWarming: "off" });
async function loader(extra) {
	const l = new DefaultResourceLoader({ cwd: work, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, appendSystemPrompt: [extra] });
	await l.reload();
	return l;
}

wrk.setResponses([
	fauxAssistantMessage([fauxToolCall("write", { path: "hello.txt", content: "hi from worker\n" })], { stopReason: "toolUse" }),
	fauxAssistantMessage("## 汇报\n- 状态：完成"),
]);
sup.setResponses([
	fauxAssistantMessage([fauxToolCall("dispatch_worker", { title: "写 hello.txt" })], { stopReason: "toolUse" }),
	(context) => {
		const last = context.messages[context.messages.length - 1];
		const txt = last?.role === "toolResult" ? last.content.map((c) => c.text ?? "").join("") : "(no tool result)";
		return fauxAssistantMessage(fauxText(`总工收到汇报: ${txt.slice(0, 60)}`));
	},
]);

const dispatchWorker = defineTool({
	name: "dispatch_worker",
	label: "派工",
	description: "派工给打工模型",
	parameters: Type.Object({ title: Type.String() }),
	executionMode: "sequential",
	async execute(toolCallId, params, signal) {
		const { session: worker } = await createAgentSession({
			cwd: work, agentDir, modelRuntime: rt, model: wrkModel, thinkingLevel: "off",
			tools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
			resourceLoader: await loader("ROLE: worker"), settingsManager,
			sessionManager: SessionManager.create(work, join(base, "workers")),
		});
		const types = [];
		let workerCost = 0;
		worker.subscribe((e) => {
			types.push(e.type);
			if (e.type === "message_end" && e.message.role === "assistant") workerCost += e.message.usage?.cost?.total ?? 0;
		});
		const onAbort = () => worker.abort();
		signal?.addEventListener("abort", onAbort);
		try {
			await worker.prompt(`工单: ${params.title}`);
		} finally {
			signal?.removeEventListener("abort", onAbort);
		}
		const summary = worker.getLastAssistantText() ?? "";
		console.log("WORKER_EVENT_TYPES", [...new Set(types)].join(","));
		console.log("WORKER_COST", workerCost, "WORKER_SESSION_FILE_EXISTS", !!worker.sessionFile && existsSync(worker.sessionFile));
		worker.dispose();
		return { content: [{ type: "text", text: `worker summary: ${summary}` }], details: { toolCallId } };
	},
});

const { session: supervisor } = await createAgentSession({
	cwd: work, agentDir, modelRuntime: rt, model: supModel, thinkingLevel: "high",
	tools: ["read", "grep", "find", "ls", "dispatch_worker"], customTools: [dispatchWorker],
	resourceLoader: await loader("ROLE: supervisor"), settingsManager,
	sessionManager: SessionManager.create(work, join(base, "supervisor")),
});
const supTypes = [];
let supCost = 0;
supervisor.subscribe((e) => {
	supTypes.push(e.type);
	if (e.type === "tool_execution_start") console.log("SUP_TOOL_START", e.toolName, JSON.stringify(e.args));
	if (e.type === "tool_execution_end") console.log("SUP_TOOL_END", e.toolName, "isError", e.isError);
	if (e.type === "message_end" && e.message.role === "assistant") supCost += e.message.usage?.cost?.total ?? 0;
});
await supervisor.prompt("请创建 hello.txt");
console.log("SUP_EVENT_TYPES", [...new Set(supTypes)].join(","));
console.log("SUP_LAST_TEXT", supervisor.getLastAssistantText());
console.log("SUP_COST", supCost, "STATS_COST", supervisor.getSessionStats().cost);
console.log("FILE_WRITTEN", existsSync(join(work, "hello.txt")) ? JSON.stringify(readFileSync(join(work, "hello.txt"), "utf8")) : "missing");
const sf = supervisor.sessionFile;
console.log("SUP_SESSION_FILE_EXISTS", !!sf && existsSync(sf));
supervisor.dispose();

// Resume from file with a different thinking level
const { session: resumed } = await createAgentSession({
	cwd: work, agentDir, modelRuntime: rt, model: supModel, thinkingLevel: "low",
	tools: ["read", "grep", "find", "ls", "dispatch_worker"], customTools: [dispatchWorker],
	resourceLoader: await loader("ROLE: supervisor"), settingsManager,
	sessionManager: SessionManager.open(sf),
});
console.log("RESUMED_MESSAGE_COUNT", resumed.messages.length, "thinking", resumed.thinkingLevel);
resumed.dispose();
