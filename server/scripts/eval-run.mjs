// S4c-lite 真实任务对比（模式 A：主 + 打工）。检查用命令判定，不看人眼。
// 用法：
//   node --import tsx server/scripts/eval-run.mjs --max-usd=0.9 --tasks=1,2,3 --write
// 说明：临时 CODINGBOT_HOME / 临时项目目录；密钥只在内存里用（环境变量优先，其次本机密钥库，均不打印不落盘）。
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const argv = process.argv.slice(2);
const argVal = (n, d) => {
  const hit = argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.slice(n.length + 3) : d;
};
const MAX_USD = Number(argVal('max-usd', '0.9'));
const WHICH = String(argVal('tasks', '1,2,3')).split(',').filter(Boolean);

const real = existsSync(path.join(homedir(), '.codingbot', 'settings.json'))
  ? JSON.parse(readFileSync(path.join(homedir(), '.codingbot', 'settings.json'), 'utf8'))
  : null;
const supProvider = real?.supervisor?.provider;
const wrkProvider = real?.worker?.provider;
let keySup = process.env.CODINGBOT_E2E_KEY_SUP ?? '';
let keyWrk = process.env.CODINGBOT_E2E_KEY_WRK ?? '';
if (!keySup || !keyWrk) {
  const sp = path.join(homedir(), '.codingbot', 'secrets.json');
  if (existsSync(sp)) {
    const store = JSON.parse(readFileSync(sp, 'utf8'));
    keySup = keySup || store[supProvider] || '';
    keyWrk = keyWrk || store[wrkProvider] || '';
  }
}
if (!keySup || !keyWrk) {
  console.error('没有可用密钥（不会打印其值）');
  process.exit(1);
}

const home = mkdtempSync(path.join(tmpdir(), 'cb-eval-'));
process.env.CODINGBOT_HOME = home;
writeFileSync(path.join(home, 'settings.json'), JSON.stringify({
  supervisor: real.supervisor,
  worker: real.worker,
  maxConcurrentTasks: 1,
  maxWorkerRunsPerTask: 6,
  checkCommand: null,
  checkTimeoutSec: 120,
  permissionMode: 'full',
  customProviders: real.customProviders,
}, null, 2));

const { Services } = await import('../src/services.js');
const svc = await Services.create();
await svc.models.runtime.setRuntimeApiKey(supProvider, keySup);
await svc.models.runtime.setRuntimeApiKey(wrkProvider, keyWrk);
svc.settings = JSON.parse(readFileSync(path.join(home, 'settings.json'), 'utf8'));
await svc.models.apply(svc.settings, {});
await svc.models.runtime.setRuntimeApiKey(supProvider, keySup);
await svc.models.runtime.setRuntimeApiKey(wrkProvider, keyWrk);

const TASKS = {
  1: {
    name: '新建页面',
    files: {},
    prompt: '在项目根目录创建 index.html，包含一个 <h1> 标题（写「测试页面」）和一个 <p> 段落（写一句话）。只改这一个文件，做完简短汇报。',
    check: `node -e "const s=require('fs').readFileSync('index.html','utf8'); if(!/<h1>/.test(s)||!/<p>/.test(s)) process.exit(1)"`,
  },
  2: {
    name: '修 bug',
    files: { 'sum.js': "function sum(a, b) { return a - b; }\nmodule.exports = { sum };\n" },
    prompt: 'sum.js 里的 sum 函数算错了（现在做减法）。修好它，让 sum(1,2) 等于 3，保持导出不变，做完简短汇报。',
    check: `node -e "const {sum}=require('./sum.js'); if(sum(1,2)!==3) process.exit(1)"`,
  },
  3: {
    name: '小重构',
    files: {
      'utils.js': "function a() { return '你好，世界'; }\nfunction b() { return '你好，世界' + '！'; }\nfunction c() { return ['你好，世界']; }\nmodule.exports = { a, b, c };\n",
    },
    prompt: "utils.js 里字符串 '你好，世界' 重复了三次。把它提取成一个常量 GREETING，各函数改用这个常量，行为不能变，做完简短汇报。",
    check: `node -e "const s=require('fs').readFileSync('utils.js','utf8'); if(!/const GREETING\\s*=/.test(s)) process.exit(1); const u=require('./utils.js'); if(u.a()!=='你好，世界') process.exit(1)"`,
  },
};

const results = [];
let total = 0;
for (const k of WHICH) {
  const spec = TASKS[k];
  if (!spec) continue;
  const dir = mkdtempSync(path.join(tmpdir(), `cb-eval-t${k}-`));
  for (const [name, content] of Object.entries(spec.files)) writeFileSync(path.join(dir, name), content);

  const rec = { key: k, name: spec.name, pass: false, cost: 0, seconds: 0, status: null, notes: [] };
  const t0 = Date.now();
  const runner = await svc.manager.create({ prompt: spec.prompt, projectPath: dir, supervisor: svc.settings.supervisor, worker: svc.settings.worker, permissionMode: 'full' });
  const unsub = svc.hub.subscribe(runner.task.id, ({ event: e }) => {
    if (e.t === 'cost') rec.cost = e.cost.supervisor + e.cost.worker;
    if (e.t === 'error') rec.notes.push(`error: ${e.message.slice(0, 160)}`);
    if (e.t === 'status') rec.status = e.status;
  });
  try {
    await Promise.race([runner.whenIdle(), new Promise((_, rej) => setTimeout(() => rej(new Error('任务超时（8 分钟）')), 480000))]);
  } catch (e) {
    rec.notes.push(String(e.message ?? e));
  }
  unsub();
  rec.status = runner.task.status;
  rec.seconds = Math.round((Date.now() - t0) / 1000);
  try {
    await run(process.execPath, ['-e', spec.check.replace(/^node -e "|"$/g, '')], { cwd: dir, timeout: 30000 });
    rec.pass = true;
  } catch (e) {
    rec.notes.push(`检查未通过：${String(e.message ?? e).slice(0, 200)}`);
  }
  rec.workerRuns = runner.task.workerRuns.map((w) => w.status);
  total += rec.cost;
  results.push(rec);
  console.log(`任务 ${k}（${spec.name}）：${rec.pass ? '通过' : '未通过'}  状态=${rec.status}  用时=${rec.seconds}s  花费=$${rec.cost.toFixed(4)}`);
  for (const n of rec.notes) console.log(`   ${n}`);
  if (total > MAX_USD) {
    console.log(`\n[预算] 累计 $${total.toFixed(4)} 超过上限 $${MAX_USD}，停止后续任务`);
    break;
  }
}

const passN = results.filter((r) => r.pass).length;
const md = [
  `# S4c-lite 真实任务对比结果（${new Date().toISOString()}）`,
  '',
  `- 模式：A（主 + 打工）。模式 B（单强模型直做）未跑，原因见 docs/eval/tasks.md。`,
  `- 预算上限：$${MAX_USD}；估算总花费：$${total.toFixed(4)}`,
  '',
  '| 任务 | 结果 | 最终状态 | 用时 | 估算花费 | 工单状态 |',
  '|---|---|---|---|---|---|',
  ...results.map((r) => `| ${r.name} | ${r.pass ? '✅ 通过' : '❌ 未通过'} | ${r.status} | ${r.seconds}s | $${r.cost.toFixed(4)} | ${r.workerRuns.join('/') || '-'} |`),
  '',
  `通过率：${passN}/${results.length}（${results.length ? Math.round((passN / results.length) * 100) : 0}%）`,
  '',
  ...results.filter((r) => r.notes.length).flatMap((r) => [`## ${r.name} 备注`, '', ...r.notes.map((n) => `- ${n}`), '']),
].join('\n');

if (argv.includes('--write')) {
  const out = path.join(process.cwd(), 'docs', 'eval', 'RESULT.md');
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, md, 'utf8');
  console.log(`\n结果已写入 ${out}`);
}
console.log('\n' + md);
await svc.shutdown();
process.exit(0);
