// 端到端（真实模型）：ask 模式审批（拒绝后继续 → 本任务内都允许）+ 合并（原目录脏 / 冲突回滚 / 成功）。
// 用法同 e2e-real.mjs：
//   $env:E2E_SUP_KEY="..."; $env:E2E_WRK_KEY="..."; node scripts/e2e-approval-merge.mjs
// 可选：E2E_BASE、E2E_SUP_MODEL、E2E_WRK_MODEL、E2E_MAX_USD（默认 0.4）、E2E_TRANSCRIPT
// 冲突场景不额外跑模型：直接在原项目上提交一个冲突改动来制造。
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const MAX_USD = Number(env.E2E_MAX_USD ?? '0.4');
const PORT = env.PORT ?? '3739';
const serverDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const home = mkdtempSync(path.join(tmpdir(), 'cb-e2e2-home-'));
const scratch = mkdtempSync(path.join(tmpdir(), 'cb-e2e2-proj-'));
const results = [];
const check = (name, pass, detail = '') => {
  results.push({ name, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ' ｜ ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex');
// 不覆盖 core.autocrlf：必须和应用里 gitOps 执行 git 时用的配置一致，否则"合并后工作区干净"这类断言会被换行转换误判。
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@local', ...args], { cwd, encoding: 'utf8' });
const testPasses = (cwd) => {
  try {
    execFileSync(process.execPath, ['test.js'], { cwd, stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
};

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
  server = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], { cwd: serverDir, env: { ...env, CODINGBOT_HOME: home, PORT }, stdio: ['ignore', 'pipe', 'pipe'] });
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

const taskDetail = async (id) => (await api('GET', `/api/tasks/${id}`)).data;
const totalCost = async () => ((await api('GET', '/api/tasks')).data ?? []).reduce((s, t) => s + t.cost.supervisor + t.cost.worker, 0);
async function waitFor(fn, ms, label, everyMs = 1500) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v;
    if ((await totalCost()) > MAX_USD) {
      console.log(`!! 总花费超过上限 $${MAX_USD}，中止（等待：${label}）`);
      for (const t of (await api('GET', '/api/tasks')).data ?? []) await api('POST', `/api/tasks/${t.id}/abort`);
      return null;
    }
    await sleep(everyMs);
  }
  console.log(`!! 等待超时：${label}`);
  return null;
}

const clip = (s, n = 300) => (typeof s === 'string' ? s : JSON.stringify(s ?? '')).replace(/\s+/g, ' ').slice(0, n);
function transcript(task, events) {
  const out = [`===== ${task.id} 状态=${task.status} 主 $${task.cost.supervisor.toFixed(5)} 工 $${task.cost.worker.toFixed(5)} =====`];
  for (const { seq, event: e } of events) {
    const w = e.scope === 'worker' ? '工' : '主';
    if (e.t === 'assistant_end' && e.text.trim()) out.push(`[${seq}] ${w}: ${clip(e.text, 500)}`);
    else if (e.t === 'tool_start') out.push(`[${seq}] ${w} 调用 ${e.name} ${clip(e.args, 200)}`);
    else if (e.t === 'tool_end') out.push(`[${seq}] ${w} 结束 ${e.name}${e.isError ? '【出错】' : ''}`);
    else if (e.t === 'approval_request') out.push(`[${seq}] 审批请求 ${e.approval.summary}`);
    else if (e.t === 'approval_resolved') out.push(`[${seq}] 审批结果 ${e.decision} ${e.feedback ?? ''}`);
    else if (e.t === 'status') out.push(`[${seq}] 状态 -> ${e.status}`);
    else if (e.t === 'check') out.push(`[${seq}] 检查 退出码=${e.exitCode}`);
    else if (e.t === 'merged') out.push(`[${seq}] 已合并 ${e.commit.slice(0, 8)} -> ${e.into}`);
    else if (e.t === 'error') out.push(`[${seq}] 错误: ${clip(e.message, 400)}`);
  }
  return out.join('\n');
}

let transcriptText = '';
try {
  // ============================================================ 1. 启动并配置
  check('服务启动', await startServer(), serverLog.slice(0, 300));
  const supProvider = {
    id: 'relay-sup', name: '中转站·主', baseUrl: BASE, api: 'anthropic-messages',
    models: [{ id: SUP_MODEL, name: SUP_MODEL, reasoning: false, contextWindow: 200000, maxTokens: 8192, cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 } }],
  };
  const wrkProvider = {
    id: 'relay-wrk', name: '中转站·工', baseUrl: `${BASE}/v1`, api: 'openai-completions',
    models: [{ id: WRK_MODEL, name: WRK_MODEL, reasoning: true, contextWindow: 128000, maxTokens: 8192, cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 }, compat: { requiresReasoningContentOnAssistantMessages: true, thinkingFormat: 'deepseek' } }],
  };
  await api('POST', '/api/custom-providers', supProvider);
  await api('POST', '/api/custom-providers', wrkProvider);
  await api('PUT', '/api/providers/relay-sup/key', { key: env.E2E_SUP_KEY });
  await api('PUT', '/api/providers/relay-wrk/key', { key: env.E2E_WRK_KEY });
  const refs = { supervisor: { provider: 'relay-sup', modelId: SUP_MODEL, thinkingLevel: 'off' }, worker: { provider: 'relay-wrk', modelId: WRK_MODEL, thinkingLevel: 'off' } };
  const saved = await api('PUT', '/api/settings', { ...(await api('GET', '/api/settings')).data, ...refs, checkCommand: 'node test.js', checkTimeoutSec: 60, maxWorkerRunsPerTask: 6 });
  check('配置完成', saved.status === 200);

  // ============================================================ 2. 测试项目
  const proj = path.join(scratch, 'approve');
  mkdirSync(proj, { recursive: true });
  writeFileSync(path.join(proj, 'math.js'), 'function add(a, b) {\n  return a - b;\n}\nmodule.exports = { add };\n');
  writeFileSync(path.join(proj, 'test.js'), "const assert = require('node:assert');\nconst { add } = require('./math.js');\nassert.strictEqual(add(2, 3), 5);\nconsole.log('ok');\n");
  writeFileSync(path.join(proj, 'README.md'), '# approve\n');
  git(proj, 'init', '-q', '-b', 'main');
  git(proj, 'add', '-A');
  git(proj, 'commit', '-q', '-m', 'init');
  check('测试项目一开始失败', !testPasses(proj));

  // ============================================================ 3. ask 模式创建任务
  const created = await api('POST', '/api/tasks', {
    prompt: 'math.js 里的 add 函数有 bug，导致 node test.js 失败。请修复它，不要改 test.js。',
    projectPath: proj,
    permissionMode: 'ask',
  });
  check('ask 模式创建任务', created.status === 201 && created.data.permissionMode === 'ask', `${created.status} ${created.data?.permissionMode ?? created.data?.error}`);
  const T = created.data;
  const wtMath = path.join(T.workDir, 'math.js');
  const wtMathOrig = sha(wtMath);

  // ============================================================ 4. 第一张审批：拒绝
  const pendingOf = (d) => {
    const done = new Set(d.events.filter((e) => e.event.t === 'approval_resolved').map((e) => e.event.id));
    return d.events.filter((e) => e.event.t === 'approval_request' && !done.has(e.event.approval.id)).map((e) => e.event.approval);
  };
  const first = await waitFor(async () => {
    const d = await taskDetail(T.id);
    return pendingOf(d).length > 0 && d.task.status === 'waiting' ? d : null;
  }, 240000, '第一张审批卡片');
  check('打工模型要动手时任务停在 waiting，出现审批请求', !!first, first ? pendingOf(first)[0].summary : '');
  if (!first) throw new Error('没等到审批请求');
  const ap1 = pendingOf(first)[0];
  check('等审批期间 worktree 里的 math.js 没被改', sha(wtMath) === wtMathOrig);
  const deny = await api('POST', `/api/tasks/${T.id}/approvals/${ap1.id}`, { decision: 'deny', feedback: '这次先拒绝（测试拒绝流程），请重新发起同样的修改，我会批准。' });
  check('拒绝审批', deny.status === 200, `status ${deny.status}`);
  const again = await api('POST', `/api/tasks/${T.id}/approvals/${ap1.id}`, { decision: 'allow' });
  check('同一张审批重复处理返回 409', again.status === 409, `status ${again.status}`);
  await sleep(1500);
  check('拒绝后 math.js 仍未被改', sha(wtMath) === wtMathOrig);

  // ============================================================ 5. 之后的审批：本任务内都允许
  let allowed = 0;
  let deniedSeenAsError = false;
  const finished = await waitFor(async () => {
    const d = await taskDetail(T.id);
    for (const ap of pendingOf(d)) {
      const r = await api('POST', `/api/tasks/${T.id}/approvals/${ap.id}`, { decision: 'allow_task' });
      if (r.status === 200) allowed++;
    }
    const s = d.task.status;
    return ['idle', 'error', 'aborted'].includes(s) ? d : null;
  }, 480000, '任务结束');
  const dT = finished ?? (await taskDetail(T.id));
  transcriptText += transcript(dT.task, dT.events) + '\n\n';
  const denyIdx = dT.events.findIndex((e) => e.event.t === 'approval_resolved' && e.event.id === ap1.id);
  deniedSeenAsError = dT.events.slice(denyIdx).some((e) => e.event.t === 'tool_end' && e.event.scope === 'worker' && e.event.isError);
  check('被拒绝的工具调用以“出错”结束（模型收到了拒绝）', deniedSeenAsError);
  check('拒绝之后模型重新发起了操作并被批准', allowed >= 1, `批准了 ${allowed} 次`);
  const resolvedAllowTask = dT.events.filter((e) => e.event.t === 'approval_resolved' && e.event.decision === 'allow_task').length;
  // “本任务内都允许”只对同类操作（改文件 / 运行命令）生效，跨类型（如再次派工）仍会询问，这是设计行为。
  // 所以这里不断言“之后一张都不弹”，只验证确实生效了：至少点过一次 allow_task，且任务最终顺利完成——
  // 而脚本对每个审批都只回 allow_task，若 allow_task 不生效，同一轮里就会卡死等超时（不会 idle）。
  check('“本任务内都允许”生效：点过一次，任务在无人值守下跑完', resolvedAllowTask >= 1 && dT.task.status === 'idle', `allow_task ${resolvedAllowTask} 次`);
  check('任务正常结束（idle）', dT.task.status === 'idle', `状态 ${dT.task.status}`);
  check('我自己在 worktree 里跑 node test.js 通过', testPasses(T.workDir));
  check('合并前原目录未被改动', !testPasses(proj) && git(proj, 'status', '--porcelain').trim() === '');

  // ============================================================ 6. 改动面板
  const ch = await api('GET', `/api/tasks/${T.id}/changes`);
  const files = JSON.stringify(ch.data ?? {});
  check('改动接口列出 math.js', ch.status === 200 && files.includes('math.js') && !files.includes('test.js'), clip(files, 200));

  // ============================================================ 7. 合并：原目录有未提交改动 → 拒绝
  writeFileSync(path.join(proj, 'README.md'), '# approve\n\n本地未提交的改动\n');
  const headBefore = git(proj, 'rev-parse', 'HEAD').trim();
  const dirty = await api('POST', `/api/tasks/${T.id}/merge`);
  check('原目录脏时合并被拒（409）', dirty.status === 409, `${dirty.status} ${clip(dirty.data?.error, 120)}`);
  check('被拒后原目录 HEAD 与未提交改动都保持原样', git(proj, 'rev-parse', 'HEAD').trim() === headBefore && readFileSync(path.join(proj, 'README.md'), 'utf8').includes('本地未提交的改动'));
  git(proj, 'checkout', '--', 'README.md');

  // ============================================================ 8. 合并：冲突 → 自动撤销
  writeFileSync(path.join(proj, 'math.js'), 'function add(a, b) {\n  return b + a + 0; // main 分支上的另一种改法\n}\nmodule.exports = { add };\n');
  git(proj, 'commit', '-qam', 'conflicting change on main');
  const headConflict = git(proj, 'rev-parse', 'HEAD').trim();
  const conflict = await api('POST', `/api/tasks/${T.id}/merge`);
  check('冲突时合并失败（409）并报出冲突文件', conflict.status === 409 && /冲突/.test(conflict.data?.error ?? '') && /math\.js/.test(conflict.data?.error ?? ''), `${conflict.status} ${clip(conflict.data?.error, 160)}`);
  check('冲突后原目录被还原：HEAD 不变、工作区干净、无 MERGE_HEAD', git(proj, 'rev-parse', 'HEAD').trim() === headConflict && git(proj, 'status', '--porcelain').trim() === '' && !existsSync(path.join(proj, '.git', 'MERGE_HEAD')));
  git(proj, 'reset', '-q', '--hard', 'HEAD~1');

  // ============================================================ 9. 合并：成功
  const ok = await api('POST', `/api/tasks/${T.id}/merge`);
  check('合并成功', ok.status === 200 && ok.data?.into === 'main' && ok.data?.files >= 1, `${ok.status} ${clip(ok.data, 160)}`);
  check('合并后原目录 node test.js 通过', testPasses(proj));
  check('合并后原目录工作区干净、test.js 未变', git(proj, 'status', '--porcelain').trim() === '' && git(proj, 'diff', '--name-only', 'HEAD~1', 'HEAD').split('\n').filter(Boolean).every((f) => f !== 'test.js'));
  const dM = await taskDetail(T.id);
  check('时间线里有 merged 事件，任务记录了 mergeCommit', dM.events.some((e) => e.event.t === 'merged' && e.event.commit === ok.data?.commit) && dM.task.mergeCommit === ok.data?.commit);
  const twice = await api('POST', `/api/tasks/${T.id}/merge`);
  check('再次合并被拒（没有新改动）', twice.status >= 400, `${twice.status} ${clip(twice.data?.error, 100)}`);

  const total = await totalCost();
  console.log(`\n合计花费（估算）：$${total.toFixed(5)}，上限 $${MAX_USD}`);
  check('总花费没有超过上限', total <= MAX_USD);
} catch (e) {
  console.log('脚本异常：', e?.stack ?? e);
  results.push({ name: '脚本异常', pass: false });
} finally {
  await stopServer();
  if (env.E2E_TRANSCRIPT) writeFileSync(env.E2E_TRANSCRIPT, transcriptText, 'utf8');
  rmSync(home, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.pass);
console.log(failed.length === 0 ? `RESULT: 全部 PASS（${results.length} 项）` : `RESULT: ${failed.length} 项失败：${failed.map((f) => f.name).join('；')}`);
process.exit(failed.length === 0 ? 0 : 1);
