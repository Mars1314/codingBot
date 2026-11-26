import { mkdirSync, writeFileSync } from "node:fs";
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

const base = join(tmpdir(), "pi-sdk-probe");
const agentDir = join(base, "agent2");
const work = join(base, "work");
const sessDir = join(base, "sessions");
mkdirSync(agentDir, { recursive: true });
mkdirSync(work, { recursive: true });
mkdirSync(sessDir, { recursive: true });
writeFileSync(join(work, "AGENTS.md"), "PROJECT_RULE_MARKER: use tabs.\n");

const rt = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") });
rt.registerProvider("cb-custom", {
	name: "Custom Test",
	baseUrl: "http://127.0.0.1:9/v1",
	api: "openai-completions",
	models: [{ id: "m1", name: "M1", reasoning: false, input: ["text"], cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8192 }],
});
console.log("AUTH_custom_before_key", rt.hasConfiguredAuth("cb-custom"));
await rt.setRuntimeApiKey("cb-custom", "$literal-looking!key");
console.log("AUTH_custom_after_key", rt.hasConfiguredAuth("cb-custom"));

const dispatchTool = defineTool({
	name: "dispatch_worker",
	label: "Dispatch",
	description: "test tool",
	parameters: Type.Object({ title: Type.String() }),
	executionMode: "sequential",
	async execute(_id, params) {
		return { content: [{ type: "text", text: `ok ${params.title}` }], details: {} };
	},
});

const settingsManager = SettingsManager.inMemory({
	compaction: { enabled: true },
	retry: { enabled: true, maxRetries: 2 },
	defaultProjectTrust: "never",
	cacheWarming: "off",
});

const resourceLoader = new DefaultResourceLoader({
	cwd: work,
	agentDir,
	settingsManager,
	noExtensions: true,
	noSkills: true,
	noPromptTemplates: true,
	noThemes: true,
	appendSystemPrompt: ["ROLE_MARKER: you are the supervisor."],
});
await resourceLoader.reload();

const model = rt.getModel("cb-custom", "m1");
for (const [label, tools] of [
	["with custom name in allowlist", ["read", "grep", "find", "ls", "dispatch_worker"]],
	["without custom name in allowlist", ["read", "grep", "find", "ls"]],
]) {
	const { session } = await createAgentSession({
		cwd: work,
		agentDir,
		modelRuntime: rt,
		model,
		thinkingLevel: "off",
		tools,
		customTools: [dispatchTool],
		resourceLoader,
		settingsManager,
		sessionManager: SessionManager.create(work, sessDir),
	});
	console.log(`\n[${label}] ACTIVE_TOOLS`, session.getActiveToolNames().join(","));
	const sp = session.systemPrompt ?? "";
	console.log(`[${label}] SYSPROMPT_LEN`, sp.length, "has ROLE_MARKER", sp.includes("ROLE_MARKER"), "has AGENTS.md", sp.includes("PROJECT_RULE_MARKER"));
	console.log(`[${label}] SESSION_FILE`, session.sessionFile);
	console.log(`[${label}] MODEL`, `${session.model?.provider}/${session.model?.id}`, "thinking", session.thinkingLevel);
	session.dispose();
}
