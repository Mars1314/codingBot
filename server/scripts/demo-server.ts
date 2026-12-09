// 演示服务：不需要任何 API key。用 pi 自带的假模型预置两个任务，用来看界面效果。
// 用法（在 server 目录）：node --import tsx scripts/demo-server.ts
// 数据写到临时目录（或 CODINGBOT_HOME 指定的目录），不会碰 ~/.codingbot。
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from '@earendil-works/pi-ai';
import { buildApp } from '../src/api/app.js';
import { Services } from '../src/services.js';

// 绝不能沿用桌面版传进来的真实 CODINGBOT_HOME：下面 saveSettings 会覆盖用户的真实配置。
// 演示数据一律写到独立临时目录。
process.env.CODINGBOT_HOME = mkdtempSync(path.join(tmpdir(), 'cb-demo-'));
const port = Number(process.env.PORT ?? 3737);
const svc = await Services.create();

async function faux(provider: string, name: string, opts: { tokensPerSecond?: number } = {}) {
  const h = fauxProvider({ provider, models: [{ id: provider, name, reasoning: false }], ...opts });
  svc.models.runtime.registerNativeProvider(h.provider);
  await svc.models.runtime.setRuntimeApiKey(provider, 'demo-key-000000');
  return h;
}
const ref = (p: string) => ({ provider: p, modelId: p, thinkingLevel: 'off' as const });
const project = (name: string) => {
  const d = mkdtempSync(path.join(tmpdir(), `cb-demo-proj-${name}-`));
  writeFileSync(path.join(d, 'README.md'), '# demo\n');
  return d;
};

const sup1 = await faux('demo-sup', 'Demo 主模型');
const wrk1 = await faux('demo-wrk', 'Demo 打工模型');
const sup2 = await faux('demo-sup-2', 'Demo 主模型（慢）');
const wrk2 = await faux('demo-wrk-slow', 'Demo 打工模型（慢）', { tokensPerSecond: 4 });

await svc.saveSettings({
  supervisor: ref('demo-sup'),
  worker: ref('demo-wrk'),
  checkCommand: `node -e "console.log('12 tests passed')"`,
});

// 任务 1：完整跑完一轮
wrk1.setResponses([
  fauxAssistantMessage([fauxToolCall('write', { path: 'NOTES.md', content: '# 笔记\n\n- 第一条\n' })], { stopReason: 'toolUse' }),
  fauxAssistantMessage('## 汇报\n- 状态：完成\n- 改动文件：NOTES.md\n- 做过的验证：读回文件内容确认\n- 做出的假设：无\n- 未解决的问题：无'),
]);
sup1.setResponses([
  fauxAssistantMessage([fauxText('我先看一下项目结构。'), fauxToolCall('ls', { path: '.' })], { stopReason: 'toolUse' }),
  fauxAssistantMessage(
    [fauxText('结构很简单，拆成一个工单：新增 NOTES.md。'), fauxToolCall('dispatch_worker', { title: '新增 NOTES.md', instructions: '在项目根目录新建 NOTES.md：第一行写一级标题「笔记」，空一行后写一条列表项「第一条」。不要改其它文件。', files: ['NOTES.md'], plan: ['在项目根目录新建 NOTES.md 文件', '写入一级标题「笔记」和一条列表项「第一条」'], evidence: '项目根目录目前只有 README.md（内容是 # demo），还没有 NOTES.md；用户要的是一个标题加一条笔记。', acceptance: '读回 NOTES.md，包含「# 笔记」和「- 第一条」' })],
    { stopReason: 'toolUse' },
  ),
  fauxAssistantMessage([fauxText('打工已汇报完成，我用检查命令核对一下。'), fauxToolCall('run_check', {})], { stopReason: 'toolUse' }),
  fauxAssistantMessage('检查通过（12 个测试全部通过）。NOTES.md 已创建，任务完成。'),
]);
const t1 = await svc.manager.create({ prompt: '给项目加一个 NOTES.md，写个标题和一条笔记', projectPath: project('a'), supervisor: ref('demo-sup'), worker: ref('demo-wrk') });
await t1.whenIdle();
const addCost = (t1 as unknown as { addCost: (s: 'supervisor' | 'worker', n: number) => Promise<void> }).addCost.bind(t1);
await addCost('supervisor', 0.0131);
await addCost('worker', 0.0015);

// 任务 2：打工模型正在慢慢输出，保持“运行中”
wrk2.setResponses([fauxAssistantMessage('我正在阅读相关文件并整理改动方案，'.repeat(40))]);
sup2.setResponses([
  fauxAssistantMessage([fauxText('这个需求需要先做一个调研工单。'), fauxToolCall('dispatch_worker', { title: '调研现有登录流程', instructions: '阅读项目里和登录相关的代码，把从输入账号到拿到会话的每一步写进 docs/login-flow.md，每步写清文件和函数名。', files: ['docs/login-flow.md'], plan: ['用 grep 找出 login / session 相关的文件和函数', '按调用顺序把每一步写进 docs/login-flow.md'], evidence: '用户要的是登录流程梳理和改造方案；项目里还没有任何流程文档，README.md 只有一行标题。', acceptance: 'docs/login-flow.md 存在，每一步都写了文件名和函数名' })], { stopReason: 'toolUse' }),
  fauxAssistantMessage('调研完成'),
]);
const t2 = await svc.manager.create({ prompt: '把登录流程梳理一下，给出改造方案', projectPath: project('b'), supervisor: ref('demo-sup-2'), worker: ref('demo-wrk-slow') });

// 任务 3：ask 模式 + 思考内容，停在一张审批卡片上（演示审批 UI）
const sup3 = await faux('demo-sup-3', 'Demo 主模型（带思考）');
const wrk3 = await faux('demo-wrk-ask', 'Demo 打工模型（等审批）');
// 一条消息里同时带思考和 write 工具调用：ask 模式下会被权限钩子拦在这里，任务停在 waiting
wrk3.setResponses([
  fauxAssistantMessage(
    [
      fauxThinking('先想一下要写什么，再动文件。'),
      fauxText('我来创建一个说明文件。'),
      fauxToolCall('write', { path: 'APPROVAL.md', content: '# 待批准\n\n这条写入需要你点“允许”后才会执行。\n' }),
    ],
    { stopReason: 'toolUse' },
  ),
]);
sup3.setResponses([
  fauxAssistantMessage([fauxThinking('这个需求很简单，派一个工单写文件即可。'), fauxToolCall('dispatch_worker', { title: '写入 APPROVAL.md', instructions: '在项目根目录新建 APPROVAL.md，写一个标题「待批准」和一句说明：这条写入需要用户批准后才会执行。', files: ['APPROVAL.md'], plan: ['在项目根目录新建 APPROVAL.md', '写入标题「待批准」和一句说明'], evidence: '用户选的是「每次询问」权限，写文件前会弹审批；项目根目录现在只有 README.md。', acceptance: '读回 APPROVAL.md，包含「# 待批准」' })], { stopReason: 'toolUse' }),
]);
const t3 = await svc.manager.create({
  prompt: '往项目里加一个说明文件（我用的是“每次询问”，需要你批准写文件）',
  projectPath: project('c'),
  supervisor: ref('demo-sup-3'),
  worker: ref('demo-wrk-ask'),
  permissionMode: 'ask',
});

const app = await buildApp(svc);
await app.listen({ host: '127.0.0.1', port });
if (process.env.DEMO_IDS_FILE) writeFileSync(process.env.DEMO_IDS_FILE, JSON.stringify({ done: t1.task.id, running: t2.task.id, approval: t3.task.id }));
console.log(`demo ready on ${port} ${t1.task.id} ${t2.task.id} ${t3.task.id}`);
