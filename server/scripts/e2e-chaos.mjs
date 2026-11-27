// S4b 端到端混沌验证：把中转站地址指向本地混沌代理，跑真实任务，期间断网，看是否自动恢复。
//
// 用法（密钥只从环境变量读，绝不打印、绝不落盘）：
//   $env:CODINGBOT_E2E_KEY_SUP='<主模型 key>'
//   $env:CODINGBOT_E2E_KEY_WRK='<打工模型 key>'
//   node server/scripts/e2e-chaos.mjs --max-usd=1
//
// 其它可选：
//   --tasks=a,b      跑哪几个任务（默认 a,b）
//   --write          把报告写到 docs/eval/S4-chaos-result.md
// 说明：
//   - 使用临时 CODINGBOT_HOME，不碰 ~/.codingbot 的配置、任务和密钥文件。
//   - 只从真实 settings.json 读取模型的 ctx/maxTokens/cost 等元数据（不含密钥），把 baseUrl 换成代理地址。
//   - 花费按模型配置的单价估算，不是中转站的真实账单；超过 --max-usd 立即中止所有任务。
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';
import { startChaosProxy } from './chaos-proxy.mjs';

const argv = process.argv.slice(2);
const argVal = (name, def) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : def;
};
const hasFlag = (name) => argv.includes(`--${name}`);
const MAX_USD = Number(argVal('max-usd', process.env.CODINGBOT_E2E_MAX_USD ?? '1'));
const WHICH = String(argVal('tasks', 'a,b')).split(',').filter(Boolean);

let keySup = process.env.CODINGBOT_E2E_KEY_SUP ?? '';
let keyWrk = process.env.CODINGBOT_E2E_KEY_WRK ?? '';
let keysFrom = 'env';

// 1) 读真实设置里的模型元数据（没有密钥）
const realSettingsPath = path.join(homedir(), '.codingbot', 'settings.json');
const real = existsSync(realSettingsPath) ? JSON.parse(readFileSync(realSettingsPath, 'utf8')) : null;
const supProvider = real?.supervisor?.provider ?? 'relay-sup';
const wrkProvider = real?.worker?.provider ?? 'relay-wrk';
const supModelId = real?.supervisor?.modelId ?? 'claude-sonnet-5-5';
const wrkModelId = real?.worker?.modelId ?? 'deepseek-v4.1-flash';
const supProviderCfg = real?.customProviders?.find((p) => p.id === supProvider);
const wrkProviderCfg = real?.customProviders?.find((p) => p.id === wrkProvider);
if (!supProviderCfg || !wrkProviderCfg) {
  console.error('真实设置里找不到自定义 provider 的配置（需要 baseUrl/api/models），无法搭建代理链路');
  process.exit(1);
}
const supOrigin = new URL(supProviderCfg.baseUrl).origin;
const wrkOrigin = new URL(wrkProviderCfg.baseUrl).origin;
const wrkPathPrefix = new URL(wrkProviderCfg.baseUrl).pathname.replace(/\/$/, ''); // 形如 /v1
const supPathPrefix = new URL(supProviderCfg.baseUrl).pathname.replace(/\/$/, '');

// 环境变量没有时，退回到本机密钥库：只在内存里读取，绝不打印、不复制、不写回
if (!keySup || !keyWrk) {
  const secretsPath = path.join(homedir(), '.codingbot', 'secrets.json');
  if (existsSync(secretsPath)) {
    const store = JSON.parse(readFileSync(secretsPath, 'utf8'));
    keySup = keySup || store[supProvider] || '';
    keyWrk = keyWrk || store[wrkProvider] || '';
    keysFrom = 'local-secrets';
  }
}
if (!keySup || !keyWrk) {
  console.error('没有可用的密钥：请设置 CODINGBOT_E2E_KEY_SUP / CODINGBOT_E2E_KEY_WRK（脚本不会打印它们的值）');
  process.exit(1);
}
console.log(`密钥来源：${keysFrom === 'env' ? '环境变量' : '本机密钥库（内存读取，未打印、未复制）'}`);

// 2) 临时数据目录 + 设置（baseUrl 指向代理）
const home = mkdtempSync(path.join(tmpdir(), 'cb-e2e-chaos-'));
process.env.CODINGBOT_HOME = home;
mkdirSync(home, { recursive: true });

const supProxy = await startChaosProxy({ target: supOrigin, port: 0 });
const wrkProxy = wrkOrigin === supOrigin ? null : await startChaosProxy({ target: wrkOrigin, port: 0 });
const supBaseUrl = `http://127.0.0.1:${supProxy.port}${supPathPrefix}`;
const wrkBaseUrl = `http://127.0.0.1:${(wrkProxy ?? supProxy).port}${wrkPathPrefix}`;

const settings = {
  supervisor: { provider: supProvider, modelId: supModelId, thinkingLevel: 'off' },
  worker: { provider: wrkProvider, modelId: wrkModelId, thinkingLevel: 'off' },
  maxConcurrentTasks: 1,
  maxWorkerRunsPerTask: 4,
  checkCommand: `node -e "console.log('check ok')"`,
  checkTimeoutSec: 60,
  permissionMode: 'full',
  customProviders: [
    { ...supProviderCfg, baseUrl: supBaseUrl },
    { ...wrkProviderCfg, baseUrl: wrkBaseUrl },
  ],
};
writeFileSync(path.join(home, 'settings.json'), JSON.stringify(settings, null, 2), 'utf8');

// 3) 启动服务（都是内存里的 key，不落盘）
const { Services } = await import('../src/services.js');
const svc = await Services.create();
await svc.models.runtime.setRuntimeApiKey(supProvider, keySup);
await svc.models.runtime.setRuntimeApiKey(wrkProvider, keyWrk);
svc.settings = settings;
await svc.models.apply(settings, {}); // 重新注册 provider（会清掉刚设的 key）
await svc.models.runtime.setRuntimeApiKey(supProvider, keySup);
await svc.models.runtime.setRuntimeApiKey(wrkProvider, keyWrk);
const supOk = svc.models.listModels(supProvider).find((m) => m.id === supModelId)?.hasAuth === true;
const wrkOk = svc.models.listModels(wrkProvider).find((m) => m.id === wrkModelId)?.hasAuth === true;
console.log(`接线自检：主模型 ${supProvider}/${supModelId} 可用=${supOk}；打工模型 ${wrkProvider}/${wrkModelId} 可用=${wrkOk}`);
if (!supOk || !wrkOk) {
  console.error('模型没有拿到密钥，无法继续（不会打印密钥）');
  process.exit(1);
}

const pricing = {
  sup: supProviderCfg.models.find((m) => m.id === supModelId)?.cost ?? { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  wrk: wrkProviderCfg.models.find((m) => m.id === wrkModelId)?.cost ?? { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
};

// 4) 跑任务
const project = (name) => {
  const d = mkdtempSync(path.join(tmpdir(), `cb-e2e-proj-${name}-`));
  writeFileSync(path.join(d, 'README.md'), '# e2e 项目\n\n这是给可靠性验证用的临时项目。\n');
  return d;
};

const TASKS = {
  a: {
    name: '小任务：新建文件',
    prompt: '在项目根目录新建 hello.txt，内容就一行：hello。做完简短汇报。',
    downSec: 20,
    downAfterMs: 3000,
  },
  b: {
    name: '中任务：改文件 + 跑检查',
    prompt: '把 README.md 末尾追加一行「NOTE: e2e」。追加后调用 run_check 跑一下检查命令，汇报结果。',
    downSec: 45,
    downAfterMs: 3000,
  },
};

const report = { startedAt: new Date().toISOString(), maxUsd: MAX_USD, home, keysFrom, pricing, proxy: { sup: supProxy.port, wrk: (wrkProxy ?? supProxy).port }, tasks: [], totalUsd: 0 };
let aborted = false;

for (const key of WHICH) {
  const spec = TASKS[key];
  if (!spec) continue;
  const rec = { key, name: spec.name, retries: [], errors: [], status: null, cost: { supervisor: 0, worker: 0 }, startedAt: Date.now() };
  const runner = await svc.manager.create({
    prompt: spec.prompt,
    projectPath: project(key),
    supervisor: settings.supervisor,
    worker: settings.worker,
    permissionMode: 'full',
  });
  const taskId = runner.task.id;

  const unsub = svc.hub.subscribe(taskId, ({ event: e }) => {
    if (e.t === 'retry') rec.retries.push({ scope: e.scope, phase: e.phase, attempt: e.attempt, delayMs: e.delayMs ?? null, reason: e.reason });
    else if (e.t === 'error') rec.errors.push(e.message.slice(0, 300));
    else if (e.t === 'status') rec.status = e.status;
    else if (e.t === 'cost') {
      rec.cost = { ...e.cost };
      const now = e.cost.supervisor + e.cost.worker;
      report.totalUsd = report.tasks.reduce((s, t) => s + t.cost.supervisor + t.cost.worker, 0) + now;
      if (report.totalUsd > MAX_USD && !aborted) {
        aborted = true;
        console.error(`\n[预算] 估算花费 ${report.totalUsd.toFixed(4)} 超过上限 ${MAX_USD}，中止所有任务`);
        void runner.abort().catch(() => {});
      }
    }
  });

  // 在任务进行中制造断网
  const downTimer = setTimeout(() => {
    supProxy.setDown(spec.downSec);
    (wrkProxy ?? supProxy).setDown(spec.downSec);
    rec.downAt = new Date().toISOString();
    rec.downSec = spec.downSec;
  }, spec.downAfterMs);

  const waits = [];
  try {
    await Promise.race([runner.whenIdle(), new Promise((_, rej) => setTimeout(() => rej(new Error('任务总超时（10 分钟）')), 600000))]);
  } catch (e) {
    rec.errors.push(String(e.message ?? e));
  }
  clearTimeout(downTimer);
  // 等断网窗口结束，避免影响下一个任务
  waitDown: {
    const remain = (rec.downSec ?? 0) * 1000 - (Date.now() - (new Date(rec.downAt ?? 0).getTime() || Date.now()));
    if (remain > 0) await new Promise((r) => setTimeout(r, remain + 2000));
  }
  unsub();
  rec.finalStatus = runner.task.status;
  rec.endedAt = Date.now();
  rec.usd = rec.cost.supervisor + rec.cost.worker;
  rec.workerRuns = runner.task.workerRuns.map((w) => ({ status: w.status, summary: (w.summary ?? '').slice(0, 120) }));
  report.tasks.push(rec);
  console.log(`\n任务 ${key}（${spec.name}）：最终状态=${rec.finalStatus}  估算花费=$${rec.usd.toFixed(4)}  重试事件=${rec.retries.length}`);
  for (const r of rec.retries) console.log(`   retry ${r.scope} ${r.phase} attempt=${r.attempt} delay=${r.delayMs}ms ${r.reason}`);
  for (const e of rec.errors) console.log(`   error: ${e}`);
}

report.totalUsd = report.tasks.reduce((s, t) => s + t.usd, 0);
report.aborted = aborted;

// 5) 报告
const md = [
  `# S4b 混沌验证结果（${report.startedAt}）`,
  '',
  `- 预算上限：$${MAX_USD}；估算总花费：$${report.totalUsd.toFixed(4)}${aborted ? '（已触发预算中止）' : ''}`,
  `- 代理：主模型 ${report.proxy.sup}，打工模型 ${report.proxy.wrk}（本地，转发到真实中转站）`,
  '',
  '| 任务 | 断网 | 最终状态 | 估算花费 | 重试事件 |',
  '|---|---|---|---|---|',
  ...report.tasks.map((t) => `| ${t.name} | ${t.downSec ?? 0}s | ${t.finalStatus ?? '-'} | $${t.usd.toFixed(4)} | ${t.retries.length} |`),
  '',
  ...report.tasks.flatMap((t) => [
    `## ${t.name}`,
    '',
    `- 最终状态：${t.finalStatus}`,
    `- 重试时间线：${t.retries.length === 0 ? '（无）' : ''}`,
    ...t.retries.map((r) => `  - ${r.scope} ${r.phase} 第 ${r.attempt} 次，等待 ${r.delayMs}ms：${r.reason}`),
    `- 工单：${t.workerRuns.map((w) => `${w.status}${w.summary ? `（${w.summary}）` : ''}`).join('；') || '（无）'}`,
    t.errors.length ? `- 错误：${t.errors.join(' / ')}` : '- 错误：无',
    '',
  ]),
].join('\n');

const outPath = path.join(process.cwd(), 'docs', 'eval', 'S4-chaos-result.md');
if (hasFlag('write')) {
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, md, 'utf8');
  console.log(`\n报告已写入 ${outPath}`);
}
console.log('\n' + md);

await svc.shutdown();
await supProxy.close();
if (wrkProxy) await wrkProxy.close();
process.exit(aborted ? 2 : 0);
