// 演示服务：同一个项目里两个任务同时干活时的「文件协调」提示。不需要任何 API key。
// 用法（在 server 目录）：node --import tsx scripts/demo-coord.ts
// 数据写到临时目录（或 CODINGBOT_HOME 指定的目录），不会碰 ~/.codingbot。
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { buildApp } from '../src/api/app.js';
import { Services } from '../src/services.js';

// 绝不能沿用桌面版传进来的真实 CODINGBOT_HOME：下面 saveSettings 只写班头/工人，
// 会把用户配好的 customProviders 整体覆盖成空。演示数据一律写到独立临时目录。
process.env.CODINGBOT_HOME = mkdtempSync(path.join(tmpdir(), 'cb-demo-coord-'));
const port = Number(process.env.PORT ?? 3747);
const svc = await Services.create();

async function faux(provider: string, name: string) {
  const h = fauxProvider({ provider, models: [{ id: provider, name, reasoning: false }] });
  svc.models.runtime.registerNativeProvider(h.provider);
  await svc.models.runtime.setRuntimeApiKey(provider, 'demo-key-000000');
  return h;
}
const ref = (p: string) => ({ provider: p, modelId: p, thinkingLevel: 'off' as const });

/** 改过文件收工前要做的交付审查（字段写太空会被程序打回） */
const reviewCall = (demand: string, name: string, where: string) =>
  fauxToolCall('review_delivery', {
    demand,
    items: [{ name, where, ok: true }],
    placement: `${name} 就落在项目根目录，路径和要求一致，没有多建别的文件`,
    rationale: '需求就是改这一个文件的内容，做法没有超出工单范围，改完也读回确认过内容',
    verdict: 'pass',
  });

// 两个任务各用一套假模型（provider 名不同），互不干扰；工人这套只是占位（单干模式不派工）
const supA = await faux('demo-coord-sup-a', '任务A 的班头（假模型）');
await faux('demo-coord-wrk-a', '任务A 的工人（假模型）');
const supB = await faux('demo-coord-sup-b', '任务B 的班头（假模型）');
await faux('demo-coord-wrk-b', '任务B 的工人（假模型）');

await svc.saveSettings({
  supervisor: ref('demo-coord-sup-a'),
  worker: ref('demo-coord-wrk-a'),
});

// 非 git 的临时项目：只有 README.md 和两个任务都要改的 shared.txt
const project = mkdtempSync(path.join(tmpdir(), 'cb-demo-coord-proj-'));
writeFileSync(path.join(project, 'README.md'), '# demo\n');
writeFileSync(path.join(project, 'shared.txt'), 'v0\n');

// 任务 B 第一轮：先读一遍 shared.txt 就收工（此时内容还是 v0）
supB.setResponses([
  fauxAssistantMessage([fauxToolCall('read', { path: 'shared.txt' })], { stopReason: 'toolUse' }),
  fauxAssistantMessage('已读过 shared.txt，内容是 v0。'),
]);

// 任务 A：读 → 写 A → 交付审查 → 一句话收工
supA.setResponses([
  fauxAssistantMessage([fauxToolCall('read', { path: 'shared.txt' })], { stopReason: 'toolUse' }),
  fauxAssistantMessage([fauxToolCall('write', { path: 'shared.txt', content: 'A\n' })], { stopReason: 'toolUse' }),
  fauxAssistantMessage([reviewCall('把 shared.txt 的内容改成 A', 'shared.txt', '项目根目录下的 shared.txt，内容就是 A 这一行')], {
    stopReason: 'toolUse',
  }),
  fauxAssistantMessage('shared.txt 已改成 A。'),
]);

const soloTask = { mode: 'solo' as const, permissionMode: 'full' as const, workspace: 'inplace' as const, projectPath: project };

const b = await svc.manager.create({
  prompt: '看一下 shared.txt 现在写了什么',
  supervisor: ref('demo-coord-sup-b'),
  worker: ref('demo-coord-wrk-b'),
  ...soloTask,
});
await b.whenIdle();

const a = await svc.manager.create({
  prompt: '把 shared.txt 的内容改成 A',
  supervisor: ref('demo-coord-sup-a'),
  worker: ref('demo-coord-wrk-a'),
  ...soloTask,
});
await a.whenIdle();

// 任务 B 第二轮：A 已经写过 shared.txt，所以这次写会被拦下（stale）→ 重读 → 再写
supB.setResponses([
  fauxAssistantMessage([fauxToolCall('write', { path: 'shared.txt', content: 'B\n' })], { stopReason: 'toolUse' }),
  fauxAssistantMessage([fauxToolCall('read', { path: 'shared.txt' })], { stopReason: 'toolUse' }),
  fauxAssistantMessage([fauxToolCall('write', { path: 'shared.txt', content: 'B\n' })], { stopReason: 'toolUse' }),
  fauxAssistantMessage([reviewCall('把 shared.txt 的内容改成 B', 'shared.txt', '项目根目录下的 shared.txt，内容就是 B 这一行')], {
    stopReason: 'toolUse',
  }),
  fauxAssistantMessage('重新读过之后把 shared.txt 改成了 B。'),
]);
await b.send('把 shared.txt 的内容改成 B');
await b.whenIdle();

// 手工补两条提示：一条「排队等文件」（界面上的浅色那条），一条超长文件名的跨 worktree 提示，
// 用来检查长文字换行、窄屏下不撑破容器。
b.notifyCoord({ t: 'file_coord', kind: 'wait', file: 'shared.txt', otherTaskId: a.task.id, otherTitle: a.task.title, text: 'shared.txt 正被「任务A」修改，等它改完' });
b.notifyCoord({
  t: 'file_coord',
  kind: 'overlap',
  file: 'src/very/long/path/'.repeat(8) + 'index.ts',
  otherTaskId: a.task.id,
  otherTitle: '任务A',
  text: '任务「任务A」在它自己的隔离目录里也改了 src/very/long/path/…/index.ts（很长），合并时这里可能冲突'.repeat(2),
});
// 事件是异步落盘的，等一拍再对外宣布就绪
await new Promise((done) => setTimeout(done, 200));

const app = await buildApp(svc);
await app.listen({ host: '127.0.0.1', port });
console.log(`demo-coord ready on ${port} A=${a.task.id} B=${b.task.id}`);
console.log(`READY http://127.0.0.1:${port}/#/task/${b.task.id}`);
