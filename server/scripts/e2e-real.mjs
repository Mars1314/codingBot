// 端到端：用真实模型，通过应用自己的 HTTP 接口和 TaskRunner 跑完整流程。
// 用法（PowerShell，key 只放环境变量，脚本不会打印或写入 key）：
//   $env:E2E_SUP_KEY="..."; $env:E2E_WRK_KEY="..."
//   node scripts/e2e-real.mjs
// 可选：E2E_BASE（默认 https://8888ok.cc）、E2E_SUP_MODEL、E2E_WRK_MODEL、E2E_MAX_USD（默认 0.6）、E2E_TRANSCRIPT（对话记录输出文件）
// 数据目录和测试项目都在临时目录里，结束后删除。
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const env = process.env;
if (!env.E2E_SUP_KEY || !env.E2E_WRK_KEY) {
  console.log('缺少环境变量 E2E_SUP_KEY / E2E_WRK_KEY');
  process.exit(2);
}
const BASE = (env.E2E_BASE ?? 'https://8888ok.cc').replace(/\/+$/, '');
const SUP_MODEL = env.E2E_SUP_MODEL ?? 'claude-sonnet-5-5';
const WRK_MODEL = env.E2E_WRK_MODEL ?? 'deepseek-v4.1-flash';
const MAX_USD = Number(env.E2E_MAX_USD ?? '0.6');
const PORT = env.PORT ?? '3738';
const serverDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const home = mkdtempSync(path.join(tmpdir(), 'cb-e2e-home-'));
const scratch = mkdtempSync(path.join(tmpdir(), 'cb-e2e-proj-'));
const results = [];
const check = (name, pass, detail = '') => {
  results.push({ name, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ' ｜ ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex');
// 不覆盖 core.autocrlf：和应用 gitOps 执行 git 时用的系统默认保持一致，否则 worktree 里的换行转换会让 git diff/status 误判
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@local', ...args], { cwd, encoding: 'utf8' });

async function api(method, url, body) {
  const res = await fetch(`http://127.0.0.1:${PORT}${url}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* 非 JSON */
  }
  return { status: res.status, data };
}

let server = null;
let serverLog = '';
async function startServer() {
  server = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: serverDir,
    env: { ...env, CODINGBOT_HOME: home, PORT },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => (serverLog += d));
  server.stderr.on('data', (d) => (serverLog += d));
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    try {
      if ((await api('GET', '/api/settings')).status === 200) return true;
    } catch {
      /* 还没起来 */
    }
  }
  return false;
}
async function stopServer() {
  if (!server) return;
  server.kill();
  await sleep(1500);
  server = null;
}

// ------------------------------------------------------------------ 测试项目
function makeGitProject() {
  const dir = path.join(scratch, 'fix-bug');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'math.js'), 'function add(a, b) {\n  return a - b;\n}\nfunction mul(a, b) {\n  return a * b;\n}\nmodule.exports = { add, mul };\n');
  writeFileSync(
    path.join(dir, 'test.js'),
    "const assert = require('node:assert');\nconst { add, mul } = require('./math.js');\nassert.strictEqual(add(2, 3), 5, 'add(2,3) 应为 5');\nassert.strictEqual(add(-1, 1), 0, 'add(-1,1) 应为 0');\nassert.strictEqual(mul(3, 4), 12, 'mul(3,4) 应为 12');\nconsole.log('all tests passed');\n",
  );
  writeFileSync(path.join(dir, 'README.md'), '# fix-bug\n');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}
function makePlainProject() {
  const dir = path.join(scratch, 'plain');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'README.md'), '# plain\n');
  return dir;
}

// ------------------------------------------------------------------ 对话记录（不含密钥）
const clip = (s, n = 400) => (typeof s === 'string' ? s : JSON.stringify(s ?? '')).replace(/\s+/g, ' ').slice(0, n);
function transcript(title, task, events) {
  const out = [`===== ${title}  ${task.id}  状态=${task.status}  费用 主 $${task.cost.supervisor.toFixed(5)} 工 $${task.cost.worker.toFixed(5)} =====`];
  for (const { seq, event: e } of events) {
    const w = e.scope === 'worker' ? `工(${e.runId?.slice(-4)})` : '主';
    switch (e.t) {
      case 'user': out.push(`[${seq}] 用户: ${clip(e.text)}`); break;
      case 'status': out.push(`[${seq}] 状态 -> ${e.status}`); break;
      case 'assistant_end': if (e.text.trim()) out.push(`[${seq}] ${w}: ${clip(e.text, 700)}`); break;
      case 'tool_start': out.push(`[${seq}] ${w} 调用 ${e.name} ${clip(e.args, 300)}`); break;
      case 'tool_end': out.push(`[${seq}] ${w} 结束 ${e.name} ${e.isError ? '【出错】' : ''}`); break;
      case 'worker_run': out.push(`[${seq}] 工单 ${e.run.title} -> ${e.run.status} 费用 $${e.run.cost.toFixed(5)}`); break;
      case 'check': out.push(`[${seq}] 检查 退出码=${e.exitCode} 超时=${e.timedOut} 输出=${clip(e.output, 200)}`); break;
      case 'error': out.push(`[${seq}] 错误: ${clip(e.message, 500)}`); break;
      default: break;
    }
  }
  return out.join('\n');
}

const taskDetail = async (id) => (await api('GET', `/api/tasks/${id}`)).data;
async function totalCost() {
  const list = (await api('GET', '/api/tasks')).data ?? [];
  return list.reduce((s, t) => s + t.cost.supervisor + t.cost.worker, 0);
}
async function waitFor(fn, ms, label, everyMs = 1500) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v;
    if ((await totalCost()) > MAX_USD) {
      console.log(`!! 总花费超过上限 $${MAX_USD}，中止所有任务（等待：${label}）`);
      for (const t of (await api('GET', '/api/tasks')).data ?? []) await api('POST', `/api/tasks/${t.id}/abort`);
      return null;
    }
    await sleep(everyMs);
  }
  console.log(`!! 等待超时：${label}`);
  return null;
}

let transcripts = '';
try {
  // ============================================================ 1. 启动并通过接口配置
  check('服务启动', await startServer(), serverLog.slice(0, 300));

  const supProvider = {
    id: 'relay-sup', name: '中转站·主', baseUrl: BASE, api: 'anthropic-messages',
    models: [{ id: SUP_MODEL, name: SUP_MODEL, reasoning: false, contextWindow: 200000, maxTokens: 8192, cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 } }],
  };
  const wrkProvider = {
    id: 'relay-wrk', name: '中转站·工', baseUrl: `${BASE}/v1`, api: 'openai-completions',
    models: [{ id: WRK_MODEL, name: WRK_MODEL, reasoning: true, contextWindow: 128000, maxTokens: 8192, cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 }, compat: { requiresReasoningContentOnAssistantMessages: true, thinkingFormat: 'deepseek' } }],
  };
  check('添加自定义 provider', (await api('POST', '/api/custom-providers', supProvider)).status === 201 && (await api('POST', '/api/custom-providers', wrkProvider)).status === 201);
  check('保存两个 key', (await api('PUT', '/api/providers/relay-sup/key', { key: env.E2E_SUP_KEY })).status === 204 && (await api('PUT', '/api/providers/relay-wrk/key', { key: env.E2E_WRK_KEY })).status === 204);
  const refs = { supervisor: { provider: 'relay-sup', modelId: SUP_MODEL, thinkingLevel: 'off' }, worker: { provider: 'relay-wrk', modelId: WRK_MODEL, thinkingLevel: 'off' } };
  const saved = await api('PUT', '/api/settings', { ...(await api('GET', '/api/settings')).data, ...refs, checkCommand: 'node test.js', checkTimeoutSec: 60, maxWorkerRunsPerTask: 6, maxConcurrentTasks: 3 });
  check('保存设置', saved.status === 200 && saved.data.checkCommand === 'node test.js', JSON.stringify(saved.data).slice(0, 200));
  const models = (await api('GET', '/api/models')).data.filter((m) => m.provider.startsWith('relay-'));
  check('两个中转站模型显示为已配置密钥', models.length === 2 && models.every((m) => m.hasAuth), models.map((m) => `${m.id}:${m.hasAuth}`).join(' '));
  const providersJson = JSON.stringify((await api('GET', '/api/providers')).data) + JSON.stringify((await api('GET', '/api/settings')).data);
  check('接口响应里没有完整 key', !providersJson.includes(env.E2E_SUP_KEY) && !providersJson.includes(env.E2E_WRK_KEY));

  // ============================================================ 2. 同时启动两个任务
  const projectA = makeGitProject();
  const projectB = makePlainProject();
  const origMath = sha(path.join(projectA, 'math.js'));
  const pre = await new Promise((resolve) => {
    try {
      execFileSync(process.execPath, ['test.js'], { cwd: projectA, stdio: 'pipe' });
      resolve(0);
    } catch (e) {
      resolve(e.status ?? 1);
    }
  });
  check('测试项目一开始确实是失败的', pre !== 0, `node test.js 退出码 ${pre}`);

  const t0 = Date.now();
  // 默认权限是 auto-edit，打工模型跑 bash（如 node test.js）仍会弹审批；这个脚本没人点批准，所以用 full 跑通完整闭环。
  // 审批流程本身由 e2e-approval-merge.mjs 在 ask 模式下单独验证。
  const createA = await api('POST', '/api/tasks', { prompt: '项目里的 math.js 有一个 bug，导致 node test.js 失败。请修复这个 bug，让 node test.js 通过。不要修改 test.js，也不要改其它文件。', projectPath: projectA, permissionMode: 'full' });
  const createB = await api('POST', '/api/tasks', { prompt: '请派工让打工模型依次创建 f1.txt 到 f10.txt，每个文件写 80 行互不相同的内容，每个文件单独一次 write 调用，不要合并。', projectPath: projectB, permissionMode: 'full' });
  check('用默认模型创建两个任务（请求里没带模型）', createA.status === 201 && createB.status === 201, `${createA.status}/${createB.status} ${createA.data?.error ?? ''} ${createB.data?.error ?? ''}`);
  const A = createA.data;
  const B = createB.data;
  check('任务 A 使用独立 worktree', A.isolation === 'worktree' && A.branch === `codingbot/${A.id}` && A.workDir !== projectA, `${A.isolation} ${A.branch}`);
  check('任务 B（非 git 目录）标记为未隔离', B.isolation === 'none');
  check('两个任务的模型快照都是设置里的默认值', JSON.stringify(A.models) === JSON.stringify(refs) && JSON.stringify(B.models) === JSON.stringify(refs));

  // ============================================================ 3. 等任务 B 的打工开始写文件，然后中止它
  const bStarted = await waitFor(async () => {
    const d = await taskDetail(B.id);
    return d.events.some((e) => e.event.t === 'tool_start' && e.event.scope === 'worker') ? d : null;
  }, 150000, '任务 B 的打工模型开始调用工具');
  check('任务 B 的打工模型开始工作', !!bStarted);
  let bEventsAtAbort = 0;
  if (bStarted) {
    const aStatusBefore = (await taskDetail(A.id)).task.status;
    const abortRes = await api('POST', `/api/tasks/${B.id}/abort`);
    check('中止任务 B 成功', abortRes.status === 200 && abortRes.data.status === 'aborted', `status ${abortRes.status} ${abortRes.data?.status}`);
    const bd = await taskDetail(B.id);
    bEventsAtAbort = bd.events.length;
    check('任务 B 的工单记为已中止', bd.task.workerRuns.length > 0 && bd.task.workerRuns.every((r) => r.status === 'aborted' || r.status === 'done'), bd.task.workerRuns.map((r) => r.status).join(','));
    console.log(`   （中止时任务 A 的状态：${aStatusBefore}）`);
  }

  // ============================================================ 4. 等任务 A 完成
  const aDone = await waitFor(async () => {
    const d = await taskDetail(A.id);
    return ['idle', 'error', 'aborted'].includes(d.task.status) ? d : null;
  }, 420000, '任务 A 结束');
  const dA = aDone ?? (await taskDetail(A.id));
  console.log(`   任务 A 耗时 ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  check('任务 A 正常结束（idle），没有出错', dA.task.status === 'idle', `状态 ${dA.task.status}`);

  await sleep(3000);
  const dB = await taskDetail(B.id);
  check('任务 B 中止后没有再产生新事件', dB.events.length === bEventsAtAbort || dB.events.length <= bEventsAtAbort + 1, `中止时 ${bEventsAtAbort} 条，现在 ${dB.events.length} 条`);
  check('任务 B 最终是已中止，没有被任务 A 影响', dB.task.status === 'aborted');

  // ============================================================ 5. 逐项检查任务 A 的结果
  const evA = dA.events;
  const dispatches = evA.filter((e) => e.event.t === 'tool_start' && e.event.scope === 'supervisor' && e.event.name === 'dispatch_worker');
  const checkCalls = evA.filter((e) => e.event.t === 'tool_start' && e.event.scope === 'supervisor' && e.event.name === 'run_check');
  const checks = evA.filter((e) => e.event.t === 'check').map((e) => e.event);
  const doneRuns = dA.task.workerRuns.filter((r) => r.status === 'done');
  check('主模型至少派了一个工单', dispatches.length >= 1, `${dispatches.length} 次`);
  check('至少一个工单成功完成，并有汇报', doneRuns.length >= 1 && doneRuns.every((r) => (r.summary ?? '').length > 0), dA.task.workerRuns.map((r) => `${r.title}:${r.status}`).join(' | '));
  check('主模型调用了 run_check', checkCalls.length >= 1, `${checkCalls.length} 次`);
  check('最后一次检查通过（退出码 0）', checks.length > 0 && checks[checks.length - 1].exitCode === 0, checks.map((c) => `exit=${c.exitCode}`).join(', '));

  const wt = dA.task.workDir;
  let wtPass = false;
  try {
    execFileSync(process.execPath, ['test.js'], { cwd: wt, stdio: 'pipe' });
    wtPass = true;
  } catch {
    /* 仍然失败 */
  }
  check('我自己在 worktree 里重新运行 node test.js 通过（不信任模型的汇报）', wtPass);
  check('原项目目录没有被改动（隔离有效）', sha(path.join(projectA, 'math.js')) === origMath && git(projectA, 'status', '--porcelain').trim() === '', `原目录 git status: [${git(projectA, 'status', '--porcelain').trim()}]`);
  // 用 git 判断，而不是比哈希：Windows 上检出会做换行转换，哈希会不一样
  let testJsUnchanged = false;
  try {
    git(wt, 'diff', '--quiet', 'HEAD', '--', 'test.js');
    testJsUnchanged = true;
  } catch {
    /* 退出码非 0 表示有改动 */
  }
  check('test.js 没有被修改', testJsUnchanged);
  const changed = git(wt, 'status', '--porcelain').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => l.replace(/^\S+\s+/, ''));
  const allowed = new Set(dispatches.flatMap((e) => (Array.isArray(e.event.args?.files) ? e.event.args.files : [])).map((f) => String(f).replace(/^\.\//, '')));
  check('只改了 math.js', changed.length === 1 && changed[0] === 'math.js', `改动的文件：${changed.join(', ') || '无'}`);
  check('改动的文件都在工单允许的范围内', changed.every((f) => allowed.has(f)), `工单允许：${[...allowed].join(', ') || '（未限定）'}`);
  check('主、工费用都大于 0', dA.task.cost.supervisor > 0 && dA.task.cost.worker > 0, `主 $${dA.task.cost.supervisor.toFixed(5)} 工 $${dA.task.cost.worker.toFixed(5)}`);
  check('事件序号连续、从 1 开始', evA.every((e, i) => e.seq === i + 1), `${evA.length} 条`);
  check('主模型给出了最终总结', evA.some((e) => e.event.t === 'assistant_end' && e.event.scope === 'supervisor' && e.event.text.trim().length > 0 && e.seq > (evA.findLast((x) => x.event.t === 'check')?.seq ?? 0)));
  const errorsA = evA.filter((e) => e.event.t === 'error' || (e.event.t === 'tool_end' && e.event.isError));
  console.log(`   任务 A 中出现的工具错误/错误事件：${errorsA.length} 个`);

  transcripts += transcript('任务 A（修 bug）', dA.task, evA) + '\n\n' + transcript('任务 B（被中止）', dB.task, dB.events) + '\n\n';
  const seqBeforeRestart = evA[evA.length - 1].seq;
  const costBeforeRestart = dA.task.cost.supervisor;

  // ============================================================ 6. 重启服务：配置和 key 不用重填，任务能续聊
  await stopServer();
  check('服务重启', await startServer(), serverLog.slice(-300));
  const s2 = (await api('GET', '/api/settings')).data;
  check('重启后设置还在', s2.supervisor?.modelId === SUP_MODEL && s2.worker?.modelId === WRK_MODEL && s2.checkCommand === 'node test.js');
  const m2 = (await api('GET', '/api/models')).data.filter((m) => m.provider.startsWith('relay-'));
  check('重启后无需重填 key，模型仍可用', m2.length === 2 && m2.every((m) => m.hasAuth));
  const tasks2 = (await api('GET', '/api/tasks')).data;
  check('重启后两个任务都在，状态保持', tasks2.length === 2 && tasks2.find((t) => t.id === A.id)?.status === 'idle' && tasks2.find((t) => t.id === B.id)?.status === 'aborted');

  const follow = await api('POST', `/api/tasks/${A.id}/messages`, { text: '请用一句话告诉我：你们刚才一共改了哪个文件、改了什么？' });
  check('重启后给任务 A 发追问被接受', follow.status === 202, `status ${follow.status} ${follow.data?.error ?? ''}`);
  const d2 = await waitFor(async () => {
    const d = await taskDetail(A.id);
    return d.task.status === 'idle' && d.events.length > seqBeforeRestart + 2 ? d : null;
  }, 120000, '追问完成');
  if (d2) {
    const after = d2.events.filter((e) => e.seq > seqBeforeRestart);
    const answer = after.filter((e) => e.event.t === 'assistant_end' && e.event.scope === 'supervisor').map((e) => e.event.text).join(' ');
    check('追问得到回答，序号接着重启前继续', after[0]?.seq === seqBeforeRestart + 1 && answer.trim().length > 0, `回答：${clip(answer, 160)}`);
    check('回答里提到了 math.js（说明真实模型带着重启前的上下文）', /math\.js|math/.test(answer));
    check('追问没有再派工', !after.some((e) => e.event.t === 'tool_start' && e.event.name === 'dispatch_worker'), '');
    check('追问的费用累加在原任务上', d2.task.cost.supervisor > costBeforeRestart, `${costBeforeRestart.toFixed(5)} -> ${d2.task.cost.supervisor.toFixed(5)}`);
    transcripts += transcript('任务 A（重启后追问部分）', d2.task, after) + '\n';
  } else {
    check('追问得到回答', false);
  }

  const finalTotal = await totalCost();
  console.log(`\n合计花费（按脚本里填的单价估算）：$${finalTotal.toFixed(5)}，上限 $${MAX_USD}`);
  check('总花费没有超过上限', finalTotal <= MAX_USD);
} catch (e) {
  console.log('脚本异常：', e?.stack ?? e);
  results.push({ name: '脚本异常', pass: false });
} finally {
  await stopServer();
  if (env.E2E_TRANSCRIPT) writeFileSync(env.E2E_TRANSCRIPT, transcripts, 'utf8');
  // 数据目录里有明文 key，务必删除
  rmSync(home, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.pass);
console.log(failed.length === 0 ? `RESULT: 全部 PASS（${results.length} 项）` : `RESULT: ${failed.length} 项失败：${failed.map((f) => f.name).join('；')}`);
process.exit(failed.length === 0 ? 0 : 1);
