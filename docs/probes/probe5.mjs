// Verifies three claims written in docs/00-research-notes.md
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as ai from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

// 1. Is `Type` exported at runtime from pi-ai root?
console.log("CLAIM1 pi-ai exports Type at runtime:", typeof ai.Type);

// 2. Does setRuntimeApiKey persist to auth.json after writes settle?
const dir = join(tmpdir(), "pi-sdk-probe", "agent5");
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const authPath = join(dir, "auth.json");
const rt = await ModelRuntime.create({ authPath, modelsPath: join(dir, "models.json") });
await rt.setRuntimeApiKey("deepseek", "sk-fake-persist-check");
await rt.settleCredentialWrites();
console.log("CLAIM2 auth.json exists:", existsSync(authPath), "content:", existsSync(authPath) ? readFileSync(authPath, "utf8").replace(/sk-fake-persist-check/g, "<KEY-PRESENT>") : "-");
console.log("CLAIM2 listCredentials:", JSON.stringify((await rt.listCredentials()).map((c) => ({ ...c, key: undefined }))));

// 3. A new runtime instance on the same dir: is the key still there?
const rt2 = await ModelRuntime.create({ authPath, modelsPath: join(dir, "models.json") });
console.log("CLAIM2 new instance hasConfiguredAuth(deepseek):", rt2.hasConfiguredAuth("deepseek"));

// 4. Chinese text survives (print with explicit escapes so console encoding can't hide a problem)
const s = "写 hello 文件";
console.log("CLAIM3 codepoints:", [...s].map((c) => c.codePointAt(0).toString(16)).join(" "));
