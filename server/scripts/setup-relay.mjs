// 把一个“中转站”配成两个自定义 provider（主模型和打工模型各一个），保存密钥，并设为默认模型。
// 走的是应用自己的接口，效果和在设置页里手动配置一样；数据写进应用当前使用的数据目录。
//
// 用法（PowerShell，key 只放环境变量，脚本不会打印或写入别处）：
//   $env:SETUP_SUP_KEY="..."; $env:SETUP_WRK_KEY="..."
//   node scripts/setup-relay.mjs
// 可选环境变量：
//   SETUP_BASE        中转站地址，默认 https://8888ok.cc
//   SETUP_SUP_MODEL   主模型，默认 claude-sonnet-5-5
//   SETUP_WRK_MODEL   打工模型，默认 deepseek-v4.1-flash
//   PORT              已运行的后端端口，默认 3737。没有在运行时，会临时启动一个（端口 PORT+2）。
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const env = process.env;
if (!env.SETUP_SUP_KEY || !env.SETUP_WRK_KEY) {
  console.log('缺少环境变量 SETUP_SUP_KEY / SETUP_WRK_KEY');
  process.exit(2);
}
const BASE = (env.SETUP_BASE ?? 'https://8888ok.cc').replace(/\/+$/, '');
const SUP_MODEL = env.SETUP_SUP_MODEL ?? 'claude-sonnet-5-5';
const WRK_MODEL = env.SETUP_WRK_MODEL ?? 'deepseek-v4.1-flash';
const serverDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let port = Number(env.PORT ?? 3737);
let child = null;
const call = async (method, url, body) => {
  const res = await fetch(`http://127.0.0.1:${port}${url}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
  return { status: res.status, data };
};
const alive = async () => {
  try { return (await call('GET', '/api/settings')).status === 200; } catch { return false; }
};
async function startTemp() {
  port += 2;
  child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], { cwd: serverDir, env: { ...env, PORT: String(port) }, stdio: 'ignore' });
  for (let i = 0; i < 60; i++) { await sleep(500); if (await alive()) return true; }
  return false;
}
const must = (r, what) => {
  if (r.status < 200 || r.status >= 300) throw new Error(`${what} 失败：HTTP ${r.status} ${r.data?.error ?? ''}`);
  return r;
};

const providers = [
  {
    id: 'relay-sup', name: `中转站 · ${SUP_MODEL}`, baseUrl: BASE, api: 'anthropic-messages',
    models: [{ id: SUP_MODEL, name: SUP_MODEL, reasoning: false, contextWindow: 200000, maxTokens: 8192, cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 } }],
  },
  {
    id: 'relay-wrk', name: `中转站 · ${WRK_MODEL}`, baseUrl: `${BASE}/v1`, api: 'openai-completions',
    models: [{ id: WRK_MODEL, name: WRK_MODEL, reasoning: true, contextWindow: 128000, maxTokens: 8192, cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 }, compat: { requiresReasoningContentOnAssistantMessages: true, thinkingFormat: 'deepseek' } }],
  },
];

try {
  let usingExisting = await alive();
  console.log(usingExisting ? `使用已在运行的后端（端口 ${port}）` : '没有检测到运行中的后端，临时启动一个');
  if (!usingExisting && !(await startTemp())) throw new Error('临时后端启动失败');

  const before = (await call('GET', '/api/settings')).data;
  console.log(`配置前：主模型=${before.supervisor ? before.supervisor.modelId : '未设置'}，打工模型=${before.worker ? before.worker.modelId : '未设置'}，自定义 provider ${before.customProviders.length} 个，检查命令=${before.checkCommand ?? '未设置'}`);

  for (const p of providers) must(await call('POST', '/api/custom-providers', p), `添加 provider ${p.id}`);
  must(await call('PUT', '/api/providers/relay-sup/key', { key: env.SETUP_SUP_KEY }), '保存主模型密钥');
  must(await call('PUT', '/api/providers/relay-wrk/key', { key: env.SETUP_WRK_KEY }), '保存打工模型密钥');

  // 只改主、工模型，其余设置（并发数、检查命令等）保持原样
  const cur = (await call('GET', '/api/settings')).data;
  must(
    await call('PUT', '/api/settings', {
      ...cur,
      supervisor: { provider: 'relay-sup', modelId: SUP_MODEL, thinkingLevel: 'off' },
      worker: { provider: 'relay-wrk', modelId: WRK_MODEL, thinkingLevel: 'off' },
    }),
    '保存默认模型',
  );

  // ---- 验证（不打印任何密钥）
  const after = (await call('GET', '/api/settings')).data;
  const models = (await call('GET', '/api/models')).data.filter((m) => m.provider.startsWith('relay-'));
  const prov = (await call('GET', '/api/providers')).data.filter((p) => p.id.startsWith('relay-'));
  const leak = JSON.stringify([after, models, prov]);
  console.log(`默认主模型：${after.supervisor.provider} / ${after.supervisor.modelId}`);
  console.log(`默认打工模型：${after.worker.provider} / ${after.worker.modelId}`);
  console.log('provider：' + prov.map((p) => `${p.id}（密钥 ${p.keyMask}）`).join('，'));
  console.log('模型：' + models.map((m) => `${m.id}（${m.hasAuth ? '已配置密钥' : '未配置密钥'}）`).join('，'));
  const ok =
    models.length === 2 && models.every((m) => m.hasAuth) &&
    prov.every((p) => p.hasKey) &&
    !leak.includes(env.SETUP_SUP_KEY) && !leak.includes(env.SETUP_WRK_KEY) &&
    after.checkCommand === before.checkCommand && after.maxConcurrentTasks === before.maxConcurrentTasks;
  console.log(ok ? 'RESULT: 配置完成并已验证' : 'RESULT: 验证未通过，请检查上面的输出');

  // 自己启动的临时后端：重启一次，确认配置确实落盘了
  if (child) {
    child.kill();
    await sleep(1500);
    child = null;
    port -= 2;
    port += 2;
    child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], { cwd: serverDir, env: { ...env, PORT: String(port) }, stdio: 'ignore' });
    let up = false;
    for (let i = 0; i < 60 && !up; i++) { await sleep(500); up = await alive(); }
    const m2 = up ? (await call('GET', '/api/models')).data.filter((m) => m.provider.startsWith('relay-')) : [];
    const s2 = up ? (await call('GET', '/api/settings')).data : null;
    console.log(`重启后验证：模型 ${m2.length} 个，全部已配置密钥=${m2.length === 2 && m2.every((m) => m.hasAuth)}，默认主模型=${s2?.supervisor?.modelId ?? '丢失'}`);
  }
  process.exitCode = ok ? 0 : 1;
} catch (e) {
  console.log('失败：', e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  child?.kill();
}
