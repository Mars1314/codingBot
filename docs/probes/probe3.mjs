import { join } from "node:path";
import { tmpdir } from "node:os";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

const dir = join(tmpdir(), "pi-sdk-probe", "agent3");
const rt = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json") });
console.log("ANTHROPIC_IDS", rt.getModels("anthropic").map((m) => m.id).join(", "));
for (const [p, id] of [["deepseek", "deepseek-flash"], ["deepseek", "deepseek-v4-pro"], ["zai", "glm-5.3"], ["moonshotai", "kimi-k2.7-code"]]) {
	const m = rt.getModel(p, id);
	console.log(`${p}/${id}`, "thinkingLevelMap=", JSON.stringify(m?.thinkingLevelMap), "baseUrl=", m?.baseUrl, "maxTokens=", m?.maxTokens);
}
const opus = rt.getModels("anthropic").find((m) => m.id.includes("opus-5-5"));
console.log("OPUS55", opus ? `${opus.id} | ${opus.name} | ${JSON.stringify(opus.cost)} | thinking=${JSON.stringify(opus.thinkingLevelMap)}` : "not found");
const prov = rt.getProvider("deepseek");
console.log("PROVIDER_OBJ_KEYS", Object.keys(prov ?? {}).join(","));
