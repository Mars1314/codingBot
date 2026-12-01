// 总工的验收脚本（一次性，不进仓库）：用真实 claude-sonnet-5-5 验证附件、update_plan、打工模型断网恢复、中止。
// 密钥只在内存里使用，不打印、不落盘；数据目录是临时的；费用有硬上限。
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const REPO = 'C:/Users/Administrator/Desktop/codingBot';
const arg = (n, d) => (process.argv.find((a) => a.startsWith(`--${n}=`)) ?? `--${n}=${d}`).split('=')[1];
const MAX_USD = Number(arg('max-usd', '0.6'));
const ONLY = String(arg('only', 'v1,v2,v3,v4')).split(',');

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const info = (s) => console.log(`INFO  ${s}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- 真实设置里的 provider 元数据 + 内存里的 key
const realSettings = JSON.parse(readFileSync(path.join(homedir(), '.codingbot', 'settings.json'), 'utf8'));
const secrets = JSON.parse(readFileSync(path.join(homedir(), '.codingbot', 'secrets.json'), 'utf8'));
const supCfg = realSettings.customProviders.find((p) => p.id === 'relay-sup');
const KEY = secrets['relay-sup'];
if (!supCfg || !KEY) {
  console.error('找不到 relay-sup 的配置或 key');
  process.exit(1);
}
const modelId = supCfg.models[0].id;
const origin = new URL(supCfg.baseUrl).origin;

const home = mkdtempSync(path.join(tmpdir(), 'cb-verify-'));
process.env.CODINGBOT_HOME = home;
const { startChaosProxy } = await import(`file:///${REPO}/server/scripts/chaos-proxy.mjs`);
const proxy = await startChaosProxy({ target: origin, port: 0 });
const base = `http://127.0.0.1:${proxy.port}`;

const mk = (id, image) => ({
  id,
  name: id,
  baseUrl: base,
  api: supCfg.api,
  models: [{ ...supCfg.models[0], input: image ? ['text', 'image'] : ['text'] }],
});
const ref = (provider) => ({ provider, modelId, thinkingLevel: 'off' });
const settings = {
  supervisor: ref('relay-sup'),
  worker: ref('relay-sup'),
  maxConcurrentTasks: 2,
  maxWorkerRunsPerTask: 6,
  checkCommand: `node -e "console.log('check ok')"`,
  checkTimeoutSec: 60,
  permissionMode: 'auto-edit',
  customProviders: [mk('relay-sup', true), mk('relay-txt', false)],
};
writeFileSync(path.join(home, 'settings.json'), JSON.stringify(settings, null, 2), 'utf8');

const { Services } = await import(`file:///${REPO}/server/src/services.ts`);
const { buildApp } = await import(`file:///${REPO}/server/src/api/app.ts`);
const svc = await Services.create();
// 和真实启动一样接管网络：开着代理软件时，Node 直连中转站会超时（上一轮验证就卡在这）。
// --no-network：不接管（等于改动之前的行为），用来对照排查
if (process.argv.includes('--no-network')) {
  info('模型请求：不接管网络（Node 自带 fetch，直连）');
} else {
  const net = await svc.manageNetwork();
  info(`模型请求：${net.url ? `经代理 ${net.url}（${net.source}）` : '直连'}`);
}
await svc.models.runtime.setRuntimeApiKey('relay-sup', KEY);
await svc.models.runtime.setRuntimeApiKey('relay-txt', KEY);
const app = await buildApp(svc, { webDir: null });
await app.listen({ port: 0, host: '127.0.0.1' });
const PORT = app.server.address().port;
info(`临时数据目录 ${home}；服务端口 ${PORT}；代理端口 ${proxy.port}`);

const api = async (method, url, body) => {
  const res = await fetch(`http://127.0.0.1:${PORT}${url}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data };
};
const upload = async (name, bytes) => {
  const res = await fetch(`http://127.0.0.1:${PORT}/api/attachments`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', 'x-filename': encodeURIComponent(name) },
    body: bytes,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
};

const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=v', '-c', 'user.email=v@v.v', ...a], { cwd, encoding: 'utf8' });
const newProject = (tag) => {
  const d = mkdtempSync(path.join(tmpdir(), `cb-verify-proj-${tag}-`));
  writeFileSync(path.join(d, 'README.md'), '# verify\n');
  git(d, 'init', '-q');
  git(d, 'add', 'README.md');
  git(d, 'commit', '-q', '-m', 'init');
  return d;
};

const detail = async (id) => (await api('GET', `/api/tasks/${id}`)).data;
const evsOf = (d) => d.events.map((e) => e.event);
const TERMINAL = ['idle', 'error', 'aborted'];
const approvedLog = [];
async function waitDone(id, ms = 240000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const d = await detail(id);
    for (const a of d.pendingApprovals ?? []) {
      approvedLog.push({ id, tool: a.tool, kind: a.kind });
      await api('POST', `/api/tasks/${id}/approvals/${a.id}`, { decision: 'allow' });
    }
    const statuses = evsOf(d).filter((e) => e.t === 'status').map((e) => e.status);
    if (statuses.includes('running') && TERMINAL.includes(d.task.status) && TERMINAL.includes(statuses[statuses.length - 1])) return d;
    await sleep(500);
  }
  return await detail(id);
}
const costOf = (d) => d.task.cost.supervisor + d.task.cost.worker;
let total = 0;
const overBudget = async () => {
  const list = (await api('GET', '/api/tasks')).data;
  total = list.reduce((s, t) => s + t.cost.supervisor + t.cost.worker, 0);
  if (total > MAX_USD) {
    console.error(`[预算] 估算花费 $${total.toFixed(4)} 超过上限 $${MAX_USD}，全部中止`);
    for (const t of list) await api('POST', `/api/tasks/${t.id}/abort`);
    return true;
  }
  return false;
};
const finalText = (d) => {
  const a = evsOf(d).filter((e) => e.t === 'assistant_end' && e.scope === 'supervisor');
  return a.length ? a[a.length - 1].text : '';
};
const create = (body) => api('POST', '/api/tasks', { permissionMode: 'full', ...body });

// ---- 造一张 200x200 的 PNG：左半红、右半蓝
function crc32(buf) {
  const t = (crc32.t ??= Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; }));
  let c = 0xffffffff;
  for (const b of buf) c = t[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
};
function makePng(w, h, px) {
  const stride = w * 3 + 1;
  const raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const [r, g, b] = px(x, y); const o = y * stride + 1 + x * 3; raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// ================= V1 update_plan + 进度数据 =================
if (ONLY.includes('v1')) {
  console.log('\n=== V1 主模型是否遵守 update_plan；工具事件是否带耗时和摘要 ===');
  const r = await create({ prompt: '在项目根目录新建 a.txt（内容 A）和 b.txt（内容 B），然后调用 run_check 跑检查，最后用一句话汇报。', projectPath: newProject('v1'), supervisor: ref('relay-sup'), worker: ref('relay-sup') });
  check('V1 创建任务', r.status === 201 || r.status === 200, `HTTP ${r.status}`);
  const d = await waitDone(r.data.id ?? r.data.task?.id);
  const ev = evsOf(d);
  check('V1 任务正常结束（idle）', d.task.status === 'idle', `status=${d.task.status} 花费=$${costOf(d).toFixed(4)}`);
  const plans = ev.filter((e) => e.t === 'plan');
  info(`plan 事件 ${plans.length} 个；最后一份：${JSON.stringify(plans[plans.length - 1]?.items ?? null)}`);
  check('V1 主模型调用了 update_plan', plans.length >= 1);
  check('V1 收尾时清单全部 done', plans.length > 0 && plans[plans.length - 1].items.every((i) => i.status === 'done'), plans.length ? plans[plans.length - 1].items.map((i) => i.status).join(',') : '无清单');
  const wEnds = ev.filter((e) => e.t === 'tool_end' && e.scope === 'worker');
  check('V1 打工工具事件带 durationMs', wEnds.length > 0 && wEnds.every((e) => typeof e.durationMs === 'number'), `${wEnds.length} 个`);
  check('V1 write 工具有 preview', wEnds.some((e) => e.name === 'write' && typeof e.preview === 'string' && e.preview.length > 0));
  check('V1 文件真的写出来了', existsSync(path.join(d.task.workDir, 'a.txt')) && existsSync(path.join(d.task.workDir, 'b.txt')));
  if (await overBudget()) process.exit(2);
}

// ================= V1b 多步骤任务是否会列清单 =================
if (ONLY.includes('v1b')) {
  console.log('\n=== V1b 多步骤需求：主模型是否先列清单、逐步更新 ===');
  const r = await create({ prompt: '做一个小工具：创建 calc.js（导出 add、sub、mul、div 四个函数，div 除以 0 要抛错）、test.js（用 node:assert 测试这四个函数，包括除以 0），再写 README.md 说明用法。最后运行检查并汇报。', projectPath: newProject('v1b'), supervisor: ref('relay-sup'), worker: ref('relay-sup') });
  const d = await waitDone(r.data.id ?? r.data.task?.id, 300000);
  const ev = evsOf(d);
  const plans = ev.filter((e) => e.t === 'plan');
  info(`状态 ${d.task.status}；工单 ${d.task.workerRuns.length} 个；plan 事件 ${plans.length} 个；花费 $${costOf(d).toFixed(4)}`);
  info('清单变化：' + plans.map((p) => p.items.map((i) => ({ pending: '○', in_progress: '◐', done: '●' })[i.status]).join('')).join(' → '));
  check('V1b 多步骤任务正常结束', d.task.status === 'idle');
  check('V1b 主模型列了清单', plans.length >= 1);
  check('V1b 收尾时清单全部 done', plans.length > 0 && plans[plans.length - 1].items.every((i) => i.status === 'done'));
  if (await overBudget()) process.exit(2);
}

// ================= V2 附件 =================
if (ONLY.includes('v2')) {
  console.log('\n=== V2 图片和文件附件（真实模型） ===');
  const png = makePng(200, 200, (x) => (x < 100 ? [220, 30, 30] : [30, 60, 220]));
  const up = await upload('截图 1.png', png);
  check('V2 上传图片返回元数据', up.status === 200 || up.status === 201, `HTTP ${up.status} ${JSON.stringify(up.data)}`);
  check('V2 中文文件名保留，类型按文件头判为 image', up.data?.name === '截图 1.png' && up.data?.kind === 'image' && up.data?.mime === 'image/png');
  const disguise = await upload('x.png', Buffer.from('我只是一段文字，不是图片\n'));
  check('V2 伪装成 png 的文本被按文本处理', disguise.data?.kind === 'text', JSON.stringify(disguise.data));

  const proj = newProject('v2a');
  const r = await create({ prompt: '这是我的截图。请直接告诉我：图片的左半边和右半边分别是什么颜色？不要派工，不要改任何文件。', projectPath: proj, supervisor: ref('relay-sup'), worker: ref('relay-sup'), attachmentIds: [up.data.id] });
  check('V2 带图片创建任务', r.status === 200 || r.status === 201, `HTTP ${r.status} ${typeof r.data === 'string' ? r.data : ''}`);
  const id = r.data.id ?? r.data.task?.id;
  const d = await waitDone(id);
  const text = finalText(d);
  info(`主模型回答：${text.slice(0, 160).replace(/\s+/g, ' ')}`);
  check('V2 主模型真的看到了图（说出红和蓝）', /红|red/i.test(text) && /蓝|blue/i.test(text));
  const userEv = evsOf(d).find((e) => e.t === 'user');
  check('V2 user 事件带附件元数据', userEv?.attachments?.[0]?.name === '截图 1.png');
  const eventsRaw = readFileSync(path.join(home, 'tasks', id, 'events.jsonl'), 'utf8');
  check('V2 事件文件里没有图片字节（无 base64）', !eventsRaw.includes(png.toString('base64').slice(0, 80)) && eventsRaw.length < 200000, `events.jsonl ${eventsRaw.length} 字节`);
  const attDir = path.join(home, 'tasks', id, 'attachments');
  check('V2 附件存在任务数据目录里', existsSync(attDir) && readdirSync(attDir).length >= 1);
  check('V2 项目目录和任务工作目录的 git 里没有附件', git(proj, 'status', '--porcelain').trim() === '' && git(d.task.workDir, 'status', '--porcelain').trim() === '');
  const dl = await fetch(`http://127.0.0.1:${PORT}/api/tasks/${id}/attachments/${up.data.id}`);
  check('V2 能下载回图片，头部正确', dl.status === 200 && dl.headers.get('content-type') === 'image/png' && dl.headers.get('x-content-type-options') === 'nosniff');
  const other = await create({ prompt: '只回复 ok，不要做任何事。', projectPath: newProject('v2x'), supervisor: ref('relay-sup'), worker: ref('relay-sup') });
  const otherId = other.data.id ?? other.data.task?.id;
  const cross = await fetch(`http://127.0.0.1:${PORT}/api/tasks/${otherId}/attachments/${up.data.id}`);
  check('V2 别的任务读不到这个附件', cross.status === 404, `HTTP ${cross.status}`);
  const trav = await fetch(`http://127.0.0.1:${PORT}/api/tasks/${id}/attachments/..%2Ftask.json`);
  check('V2 路径穿越被拒绝', trav.status === 404 || trav.status === 400, `HTTP ${trav.status}`);

  // 主模型不能看图：必须拒绝，不留下任务
  const before = (await api('GET', '/api/tasks')).data.length;
  const up2 = await upload('again.png', png);
  const neg = await create({ prompt: '描述一下图片', projectPath: newProject('v2n'), supervisor: ref('relay-txt'), worker: ref('relay-sup'), attachmentIds: [up2.data.id] });
  const after = (await api('GET', '/api/tasks')).data.length;
  check('V2 主模型没勾选看图：发送被拒绝（400，中文提示）', neg.status === 400 && /看图/.test(JSON.stringify(neg.data)), `HTTP ${neg.status} ${JSON.stringify(neg.data)}`);
  check('V2 被拒绝时没有留下任务', after === before);

  // 文本附件 + 打工模型按绝对路径读取（默认权限 auto-edit）
  const up3 = await upload('notes.txt', Buffer.from('第一行：无关\n暗号：kiwi-7731\n第三行：无关\n', 'utf8'));
  const r3 = await create({
    prompt: '附件是一个文本文件。请派工让打工模型去读它（打工模型看不到我们的对话，工单里要写清附件的绝对路径），并让它把带「暗号」的那一行原样汇报给你，然后你把暗号告诉我。不要修改任何文件。',
    projectPath: newProject('v2t'), supervisor: ref('relay-sup'), worker: ref('relay-sup'), attachmentIds: [up3.data.id], permissionMode: 'auto-edit',
  });
  const d3 = await waitDone(r3.data.id ?? r3.data.task?.id);
  const ev3 = evsOf(d3);
  info(`主模型回答：${finalText(d3).slice(0, 160).replace(/\s+/g, ' ')}`);
  check('V2 文本附件：最终回答里有暗号 kiwi-7731', finalText(d3).includes('kiwi-7731'), `status=${d3.task.status}`);
  const wRead = ev3.find((e) => e.t === 'tool_start' && e.scope === 'worker' && e.name === 'read');
  check('V2 打工模型用 read 读了附件的绝对路径（不在项目目录里）', !!wRead && String(JSON.stringify(wRead.args)).includes('attachments'), JSON.stringify(wRead?.args ?? null).slice(0, 160));
  const wReadEnd = ev3.find((e) => e.t === 'tool_end' && e.scope === 'worker' && e.name === 'read');
  check('V2 这次 read 没有报错，也没有为 read 弹审批（默认权限 auto-edit）', !!wReadEnd && wReadEnd.isError === false && !ev3.some((e) => e.t === 'approval_request' && e.approval.tool === 'read'), `审批：${ev3.filter((e) => e.t === 'approval_request').map((e) => e.approval.tool).join(',') || '无'}`);
  if (await overBudget()) process.exit(2);
}

// ================= V3 打工模型断网 90 秒 =================
const WORK_PROMPT = '请只派一个工单（只调用一次 dispatch_worker），让打工模型在这一个工单里依次创建 w1.txt、w2.txt、w3.txt，内容分别是 1、2、3，每个文件单独一次 write 调用，不要合并，也不要拆成多个工单。完成后一句话汇报。';
// 主模型一发出 dispatch_worker 就同步断网：打工会话要先创建，第一个请求一定晚于这个时刻
function armOnDispatch(id, downSec) {
  let fired = null;
  const unsub = svc.hub.subscribe(id, ({ event: e }) => {
    if (!fired && e.t === 'tool_start' && e.scope === 'supervisor' && e.name === 'dispatch_worker') {
      proxy.setDown(downSec);
      fired = Date.now();
      unsub?.();
    }
  });
  return () => fired;
}
if (ONLY.includes('v3')) {
  console.log('\n=== V3 打工模型运行中断网 90 秒（超过 pi 自带重试的 62 秒窗口，会走我们的第二层） ===');
  const r = await create({ prompt: WORK_PROMPT, projectPath: newProject('v3'), supervisor: ref('relay-sup'), worker: ref('relay-sup') });
  const id = r.data.id ?? r.data.task?.id;
  const t0 = Date.now();
  const fired = armOnDispatch(id, 90);
  const d = await waitDone(id, 360000);
  check('V3 在主模型派工的瞬间触发了断网', fired() !== null);
  proxy.setDown(0);
  const ev = evsOf(d);
  const retries = ev.filter((e) => e.t === 'retry');
  const wRetries = retries.filter((e) => e.scope === 'worker');
  info(`总耗时 ${((Date.now() - t0) / 1000).toFixed(0)}s；retry 事件 ${retries.length}（worker ${wRetries.length}，supervisor ${retries.length - wRetries.length}）`);
  info('worker retry：' + wRetries.map((e) => `${e.phase}#${e.attempt}${e.delayMs ? '/' + e.delayMs + 'ms' : ''}`).join(' '));
  check('V3 任务最终是 idle，没有变成 error', d.task.status === 'idle', `status=${d.task.status}`);
  check('V3 打工一侧有 wait 事件，且带 runId', wRetries.some((e) => e.phase === 'wait' && e.runId));
  check('V3 打工一侧有 recovered 事件', wRetries.some((e) => e.phase === 'recovered'));
  check('V3 同一个打工会话续做：只有 1 个工单且为 done', d.task.workerRuns.length === 1 && d.task.workerRuns[0].status === 'done', `workerRuns=${d.task.workerRuns.map((w) => w.status).join(',')}`);
  check('V3 三个文件都写出来了', ['w1.txt', 'w2.txt', 'w3.txt'].every((f) => existsSync(path.join(d.task.workDir, f))));
  check('V3 "继续"提示没有出现在用户消息里', ev.filter((e) => e.t === 'user').length === 1);
  if (await overBudget()) process.exit(2);
}

// ================= V4 退避等待期间点中止 =================
if (ONLY.includes('v4')) {
  console.log('\n=== V4 断网重试等待期间点"中止" ===');
  const r = await create({ prompt: WORK_PROMPT, projectPath: newProject('v4'), supervisor: ref('relay-sup'), worker: ref('relay-sup') });
  const id = r.data.id ?? r.data.task?.id;
  armOnDispatch(id, 150);
  const t0 = Date.now();
  let sawWait = false;
  while (Date.now() - t0 < 90000 && !sawWait) {
    sawWait = evsOf(await detail(id)).some((e) => e.t === 'retry' && e.phase === 'wait');
    if (!sawWait) await sleep(500);
  }
  check('V4 断网后界面能收到重试等待事件', sawWait);
  info('等待事件的来源：' + evsOf(await detail(id)).filter((e) => e.t === 'retry').map((e) => `${e.scope}/${e.phase}`).join(' '));
  const tAbort = Date.now();
  await api('POST', `/api/tasks/${id}/abort`);
  const d = await waitDone(id, 60000);
  const secs = (Date.now() - tAbort) / 1000;
  check('V4 中止后任务进入 aborted', d.task.status === 'aborted', `status=${d.task.status}`);
  check('V4 中止在 20 秒内生效（没有卡在退避睡眠里）', secs < 20, `${secs.toFixed(1)}s`);
  check('V4 没有遗留"运行中"的工单', d.task.workerRuns.every((w) => w.status !== 'running'), d.task.workerRuns.map((w) => w.status).join(','));
  const n1 = evsOf(d).filter((e) => e.t === 'retry').length;
  proxy.setDown(0);
  await sleep(6000);
  const n2 = evsOf(await detail(id)).filter((e) => e.t === 'retry').length;
  check('V4 中止之后不再产生重试事件', n1 === n2, `${n1} → ${n2}`);
}

console.log(`\n估算总花费 $${total.toFixed(4)}（上限 $${MAX_USD}）`);
const failed = results.filter((r) => !r.ok);
console.log(`\n汇总：${results.length - failed.length}/${results.length} 通过` + (failed.length ? `；未通过：${failed.map((f) => f.name).join(' | ')}` : ''));
await app.close();
await svc.manager.shutdown();
process.exit(failed.length ? 1 : 0);
