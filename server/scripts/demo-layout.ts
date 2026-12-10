// 演示服务：任务页新布局（任务清单 + 并行工单 + 连串工具调用）的实测素材。不需要任何 API key。
// 用法（在 server 目录）：node --import tsx scripts/demo-layout.ts
// 数据写到临时目录（或 CODINGBOT_HOME 指定的目录），不会碰 ~/.codingbot。
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { buildApp } from '../src/api/app.js';
import { Services } from '../src/services.js';

// 绝不能沿用桌面版传进来的真实 CODINGBOT_HOME：下面 saveSettings 会覆盖用户的真实供应商配置。
// 演示数据一律写到独立临时目录。
process.env.CODINGBOT_HOME = mkdtempSync(path.join(tmpdir(), 'cb-demo-layout-'));
const port = Number(process.env.PORT ?? 3749);
const svc = await Services.create();

async function faux(provider: string, name: string, opts: { tokensPerSecond?: number } = {}) {
  const h = fauxProvider({ provider, models: [{ id: provider, name, reasoning: false }], ...opts });
  svc.models.runtime.registerNativeProvider(h.provider);
  await svc.models.runtime.setRuntimeApiKey(provider, 'demo-key-000000');
  return h;
}
const ref = (p: string) => ({ provider: p, modelId: p, thinkingLevel: 'off' as const });
/** 临时项目：只有 README.md 和 src 下两个各自带接口前缀的文件 */
const project = (name: string) => {
  const d = mkdtempSync(path.join(tmpdir(), `cb-demo-layout-${name}-`));
  mkdirSync(path.join(d, 'src'));
  writeFileSync(path.join(d, 'README.md'), '# demo\n\nPC 前端演示项目，构建产物发布到测试环境。\n');
  writeFileSync(path.join(d, 'src/a.ts'), "export const API_PREFIX = '/api';\n\nexport const a = () => `${API_PREFIX}/a`;\n");
  writeFileSync(path.join(d, 'src/b.ts'), "import { API_PREFIX } from './a';\n\nexport const b = () => `${API_PREFIX}/b`;\n");
  return d;
};

const sup1 = await faux('demo-layout-sup-1', 'Demo 主模型');
const wrk1 = await faux('demo-layout-wrk-1', 'Demo 打工模型');
const sup2 = await faux('demo-layout-sup-2', 'Demo 主模型（慢）');
const wrk2 = await faux('demo-layout-wrk-2', 'Demo 打工模型（慢）', { tokensPerSecond: 8 });

await svc.saveSettings({
  supervisor: ref('demo-layout-sup-1'),
  worker: ref('demo-layout-wrk-1'),
  checkCommand: `node -e "console.log('12 tests passed')"`,
});

// 任务 1：完整跑完一轮（侧栏里的「已完成」那条）
wrk1.setResponses([
  fauxAssistantMessage([fauxToolCall('write', { path: 'NOTES.md', content: '# 笔记\n\n- 第一条\n' })], { stopReason: 'toolUse' }),
  fauxAssistantMessage('## 汇报\n- 状态：完成\n- 改动文件：NOTES.md\n- 做过的验证：读回文件内容确认\n- 做出的假设：无\n- 未解决的问题：无'),
]);
sup1.setResponses([
  fauxAssistantMessage([fauxText('我先看一下项目结构。'), fauxToolCall('ls', { path: '.' })], { stopReason: 'toolUse' }),
  fauxAssistantMessage(
    [fauxText('结构很简单，拆成一个工单：新增 NOTES.md。'), fauxToolCall('dispatch_worker', { title: '新增 NOTES.md', instructions: '在项目根目录新建 NOTES.md：第一行写一级标题「笔记」，空一行后写一条列表项「第一条」。不要改其它文件。', files: ['NOTES.md'], plan: ['在项目根目录新建 NOTES.md 文件', '写入一级标题「笔记」和一条列表项「第一条」'], evidence: '项目根目录目前只有 README.md 和 src 目录，还没有 NOTES.md；用户要的是一个标题加一条笔记。', acceptance: '读回 NOTES.md，包含「# 笔记」和「- 第一条」' })],
    { stopReason: 'toolUse' },
  ),
  fauxAssistantMessage([fauxText('打工已汇报完成，我用检查命令核对一下。'), fauxToolCall('run_check', {})], { stopReason: 'toolUse' }),
  fauxAssistantMessage('检查通过（12 个测试全部通过）。NOTES.md 已创建，任务完成。'),
]);
const t1 = await svc.manager.create({ prompt: '给项目加一个 NOTES.md，写个标题和一条笔记', projectPath: project('done'), supervisor: ref('demo-layout-sup-1'), worker: ref('demo-layout-wrk-1') });
await t1.whenIdle();
const addCost = (t1 as unknown as { addCost: (s: 'supervisor' | 'worker', n: number) => Promise<void> }).addCost.bind(t1);
await addCost('supervisor', 0.0131);
await addCost('worker', 0.0015);

/**
 * 工人汇报故意写得非常长：假模型 8 tok/s 流式输出，这段大约要流 5 分多钟，
 * 保证看界面 / 截图时两张工单都还挂在「执行中」（repeat(60) 只有 1080 字，约 34 秒就流完了）。
 */
const SLOW_REPORT = '我正在逐个核对构建产物里的接口地址，'.repeat(600);

// 任务 2：运行中。班头先连发 4 个只读工具调用，再 update_plan + 两张并行工单；
// 工人放得很慢：两张工单各先读一个文件，然后都在慢慢流一段很长的汇报，一直停在「执行中」。
wrk2.setResponses([
  fauxAssistantMessage([fauxText('先读一下相关文件，确认接口前缀写在哪。'), fauxToolCall('read', { path: 'src/a.ts' })], { stopReason: 'toolUse' }),
  fauxAssistantMessage([fauxText('先读一下相关文件，确认接口前缀写在哪。'), fauxToolCall('read', { path: 'src/b.ts' })], { stopReason: 'toolUse' }),
  fauxAssistantMessage(SLOW_REPORT),
  fauxAssistantMessage(SLOW_REPORT),
]);
sup2.setResponses([
  fauxAssistantMessage(
    [
      fauxText('我先看看项目结构。'),
      fauxToolCall('ls', { path: '.' }),
      fauxToolCall('read', { path: 'README.md' }),
      fauxToolCall('read', { path: 'src/a.ts' }),
      fauxToolCall('grep', { pattern: 'export', path: 'src' }),
    ],
    { stopReason: 'toolUse' },
  ),
  fauxAssistantMessage(
    [
      fauxText('接口前缀写在 src/a.ts 和 src/b.ts 两处，我拆成两张互不重叠的工单同时派下去。'),
      fauxToolCall('update_plan', {
        items: [
          { text: '读 README.md 和 src 下的两个入口文件，摸清接口前缀写在哪', status: 'done' },
          { text: '确认测试环境的构建命令和发布路径，定下要改的范围', status: 'done' },
          { text: '同时派两张工单：一张把 src/a.ts 的前缀改成 /api/pc，一张把 src/b.ts 里拼接口地址的地方一起改掉并在线上跑一次冒烟验证', status: 'in_progress' },
          { text: '跑检查命令，核对构建产物里的接口地址没有漏改', status: 'pending' },
          { text: '在测试环境逐页点一遍，确认没有 404 和跨域报错', status: 'pending' },
        ],
      }),
      fauxToolCall('dispatch_worker', {
        title: '把 src/a.ts 的接口前缀改成 /api/pc',
        instructions:
          '把 src/a.ts 里的 API_PREFIX 从 \'/api\' 改成 \'/api/pc\'，文件里其它导出函数不动。改完读回文件确认前缀只有一处、值正确。',
        files: ['src/a.ts'],
        plan: ['打开 src/a.ts，把常量 API_PREFIX 的值从 /api 改成 /api/pc', '读回 src/a.ts，确认 API_PREFIX 只有这一处定义且其它代码没被改动'],
        evidence: 'src/a.ts 第 1 行是 export const API_PREFIX = \'/api\';\n第 3 行是 export const a = () => `${API_PREFIX}/a`;，前缀只在这一处定义，src/b.ts 从 ./a 里 import 它。',
        acceptance: '读回 src/a.ts 第 1 行，内容是 export const API_PREFIX = \'/api/pc\'',
      }),
      fauxToolCall('dispatch_worker', {
        title: '改 src/b.ts 的接口地址并在线上冒烟验证',
        instructions:
          'src/b.ts 里拼接口地址用的是 import 来的 API_PREFIX，先确认它没有硬编码 /api，再把拼接改成 /api/pc 前缀；然后用只读命令把构建产物里的接口地址逐个搜一遍，写清每一处在哪个文件。',
        files: ['src/b.ts'],
        plan: ['读 src/b.ts，确认接口地址只由 API_PREFIX 拼出、没有硬编码的 /api 字面量', '在构建产物目录里 grep "/api" 逐个核对命中的文件，把结果写进汇报'],
        evidence: 'src/b.ts 第 1 行 import { API_PREFIX } from \'./a\';\n第 3 行是 export const b = () => `${API_PREFIX}/b`;，没有硬编码前缀，改 a.ts 就能一起生效。',
        acceptance: 'src/b.ts 里没有硬编码的 \'/api\' 字面量，且汇报里逐条列出构建产物中 /api 命中的文件',
      }),
    ],
    { stopReason: 'toolUse' },
  ),
  fauxAssistantMessage('两张工单都在跑，我等它们的汇报再核对构建产物。'),
]);
const t2 = await svc.manager.create({
  prompt: '把 PC 前端发布到测试环境，确认接口前缀并在线上验证（演示用，标题故意写得很长看截断）',
  projectPath: project('running'),
  supervisor: ref('demo-layout-sup-2'),
  worker: ref('demo-layout-wrk-2'),
  mode: 'crew',
  permissionMode: 'full',
  workspace: 'inplace',
});

const app = await buildApp(svc);
await app.listen({ host: '127.0.0.1', port });
console.log(`READY http://127.0.0.1:${port}/#/task/${t2.task.id}`);
