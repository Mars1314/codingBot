import { join } from "node:path";
import { tmpdir } from "node:os";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

const dir = join(tmpdir(), "pi-sdk-probe", "agent");
const rt = await ModelRuntime.create({
	authPath: join(dir, "auth.json"),
	modelsPath: join(dir, "models.json"),
});

const providers = rt.getProviders();
console.log("PROVIDER_COUNT", providers.length);
console.log("PROVIDERS", providers.map((p) => `${p.id}|${p.name ?? ""}`).join("  "));

const wanted = ["deepseek", "anthropic", "zai", "zai-coding-cn", "moonshot", "moonshotai", "kimi-coding", "minimax", "minimax-cn", "openrouter", "alibaba", "dashscope", "qwen"];
for (const pid of wanted) {
	const models = rt.getModels(pid);
	if (models.length === 0) continue;
	console.log(`\nMODELS ${pid} (${models.length})`);
	for (const m of models.slice(0, 12)) {
		console.log(
			`  ${m.id} | name=${m.name} | api=${m.api} | reasoning=${m.reasoning} | ctx=${m.contextWindow} | cost=${JSON.stringify(m.cost)}`,
		);
	}
}

const sample = rt.getModels("deepseek")[0] ?? rt.getModels()[0];
console.log("\nMODEL_KEYS", Object.keys(sample ?? {}).join(","));
console.log("HAS_AUTH_deepseek", rt.hasConfiguredAuth("deepseek"));
await rt.setRuntimeApiKey("deepseek", "sk-test-not-real");
console.log("HAS_AUTH_deepseek_after_runtime_key", rt.hasConfiguredAuth("deepseek"));
const avail = await rt.getAvailable();
console.log("AVAILABLE_AFTER_RUNTIME_KEY", avail.map((m) => `${m.provider}/${m.id}`).slice(0, 10).join(", "));

// Custom provider registration
try {
	rt.registerProvider("cb-custom", {
		name: "Custom Test",
		baseUrl: "https://example.invalid/v1",
		api: "openai-completions",
		apiKey: "sk-custom-test",
		models: [
			{
				id: "my-model",
				name: "My Model",
				reasoning: false,
				input: ["text"],
				cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 16384,
			},
		],
	});
	const custom = rt.getModel("cb-custom", "my-model");
	console.log("CUSTOM_REGISTERED", !!custom, custom ? `${custom.provider}/${custom.id} api=${custom.api} baseUrl=${custom.baseUrl}` : "");
	console.log("HAS_AUTH_custom", rt.hasConfiguredAuth("cb-custom"));
} catch (e) {
	console.log("REGISTER_PROVIDER_ERROR", e?.message ?? String(e));
}
