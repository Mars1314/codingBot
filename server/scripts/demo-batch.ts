// 演示并行派工和依赖接力。无需 API key，数据与项目都放在临时目录。
// 在仓库根目录运行 node --import tsx server/scripts/demo-batch.ts
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type FauxResponseFactory } from '@earendil-works/pi-ai';
import { buildApp } from '../src/api/app.js';
import { Services } from '../src/services.js';
import type { WorkerRun } from '../src/types.js';

// 不沿用桌面版的 CODINGBOT_HOME，避免覆盖真实供应商配置。
process.env.CODINGBOT_HOME = mkdtempSync(path.join(tmpdir(), 'cb-demo-batch-'));
const port = Number(process.env.PORT ?? 3750);
const svc = await Services.create();

async function faux(provider: string, name: string) {
  const h = fauxProvider({ provider, models: [{ id: provider, name, reasoning: false }] });
  svc.models.runtime.registerNativeProvider(h.provider);
  await svc.models.runtime.setRuntimeApiKey(provider, 'demo-key-000000');
  return h;
}
const ref = (p: string) => ({ provider: p, modelId: p, thinkingLevel: 'off' as const });

const modules = [
  {
    file: 'src/a.ts', title: '将 A 的版本常量改为函数',
    before: 'export const a = "v1";',
    after: 'export const a = () => "v2";',
  },
  {
    file: 'src/b.ts', title: '升级 B 并核对导出格式',
    before: 'export const b = "v1";',
    after: 'export const b = "v2";',
  },
  {
    file: 'src/c.ts', title: '让 C 调用 A 的新接口',
    before: 'import { a } from "./a.ts";\nexport const c = a;',
    after: 'import { a } from "./a.ts";\nexport const c = a();',
  },
];

const project = mkdtempSync(path.join(tmpdir(), 'cb-demo-batch-project-'));
mkdirSync(path.join(project, 'src'));
for (const m of modules) writeFileSync(path.join(project, m.file), m.before + '\n');
writeFileSync(path.join(project, 'package.json'), '{"type":"module"}\n');
writeFileSync(path.join(project, 'check.mjs'), `import assert from 'node:assert/strict';
import { a } from './src/a.ts';
import { b } from './src/b.ts';
import { c } from './src/c.ts';
assert.equal(a(), 'v2');
assert.equal(b, 'v2');
assert.equal(c, a());
console.log('A、B、C 均返回 v2');
`);

const orders = modules.map(({ file, title, before, after }, i) => ({
  title,
  instructions: `仅修改 ${file}，把版本接口升级到 v2，目标代码如下。保存后读回确认。\n${after}`,
  files: [file],
  plan: [`读出 ${file} 核对原有导出和调用方式`, `将 ${file} 替换为目标代码并读回文件核对`],
  evidence: `${file} 当前内容为 ${before}。A 的接口由常量变成函数，C 需要调用它，B 保持字符串导出。`,
  acceptance: `读回 ${file} 后可见 ${after}`,
  step: i + 1,
  ...(i === 2 ? { dependsOn: [1] } : {}),
}));
const plan = (runs: WorkerRun[] = [], check: 'pending' | 'in_progress' | 'done' = 'pending') => {
  const items = modules.map(({ title }) => {
    const run = runs.find((r) => r.title === title);
    const active = run?.status === 'running' && !run.waitingFor;
    return { text: title, status: run?.status === 'done' ? 'done' : active ? 'in_progress' : 'pending' };
  });
  return fauxToolCall('update_plan', { items: [...items, { text: '运行三个模块的集成检查', status: check }] });
};

const sup = await faux('demo-batch-sup', 'Demo 主模型');
const wrk = await faux('demo-batch-wrk', 'Demo 打工模型');
await svc.saveSettings({ supervisor: ref('demo-batch-sup'), worker: ref('demo-batch-wrk'), checkCommand: 'node check.mjs' });

const textOf = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
};

// 各工人共用模拟响应队列，按自己收到的工单决定行为，不依赖并发顺序。
const workerStep: FauxResponseFactory = async (ctx, options) => {
  const order = textOf(ctx.messages.find((m) => m.role === 'user')?.content);
  const target = modules.find((m) => order.startsWith(`# 工单：${m.title}`));
  if (!target) throw new Error('无法识别演示工单');
  const { file, after } = target;
  const step = ctx.messages.filter((m) => m.role === 'assistant').length;
  const tool = (text: string, name: string, args: Record<string, string>) =>
    fauxAssistantMessage([fauxText(text), fauxToolCall(name, args)], { stopReason: 'toolUse' });
  if (step === 0) return tool(`先核对 ${file} 的导出。`, 'read', { path: file });
  if (step === 1) {
    // 留出观察时间。A 完成后 C 可以先开工，B 仍在执行。点击中止会取消等待。
    await delay(file === 'src/b.ts' ? 15_000 : 2_000, undefined, { signal: options?.signal });
    return tool(`更新 ${file}。`, 'write', { path: file, content: after + '\n' });
  }
  if (step === 2) return tool('读回文件检查新接口。', 'read', { path: file });
  const result = ctx.messages.at(-1);
  const ok = result?.role === 'toolResult' && !result.isError && textOf(result.content).includes(after);
  return fauxAssistantMessage(ok ? `状态：完成\n已核对 ${file} 的新导出。\n\n\`\`\`ts\n${after}\n\`\`\`` : `状态：未完成\n${file} 与目标代码不符。`);
};
wrk.setResponses(Array.from({ length: modules.length * 4 }, () => workerStep));

let passed = false;
sup.setResponses([
  fauxAssistantMessage([
    fauxText('A 和 B 可同时升级。C 依赖 A 的新接口，等 A 完成就开始适配。'),
    plan(),
  ], { stopReason: 'toolUse' }),
  fauxAssistantMessage([fauxToolCall('dispatch_batch', { title: '升级模块导出', orders })], { stopReason: 'toolUse' }),
  fauxAssistantMessage([fauxText('先核对 A 的新接口。'), fauxToolCall('read', { path: 'src/a.ts' })], { stopReason: 'toolUse' }),
  fauxAssistantMessage([fauxToolCall('wait_workers', {})], { stopReason: 'toolUse' }),
  () => fauxAssistantMessage([plan(t.task.workerRuns)], { stopReason: 'toolUse' }),
  fauxAssistantMessage([fauxToolCall('wait_workers', { all: true })], { stopReason: 'toolUse' }),
  () => fauxAssistantMessage([plan(t.task.workerRuns, 'in_progress')], { stopReason: 'toolUse' }),
  fauxAssistantMessage([fauxToolCall('run_check', {})], { stopReason: 'toolUse' }),
  (ctx) => {
    const check = ctx.messages.at(-1);
    passed = check?.role === 'toolResult' && !check.isError && textOf(check.content).startsWith('退出码: 0\n');
    return fauxAssistantMessage([plan(t.task.workerRuns, passed ? 'done' : 'pending')], { stopReason: 'toolUse' });
  },
  () => fauxAssistantMessage(passed ? '三个模块已升级到 v2。node check.mjs 验证了 A、B 的导出和 C 对 A 的调用，检查通过。' : '集成检查未通过，请查看检查输出。'),
]);

const t = await svc.manager.create({
  prompt: '把三个模块升级到 v2。A 改为函数，C 跟着改调用方式，B 保持字符串导出。',
  projectPath: project,
  supervisor: ref('demo-batch-sup'),
  worker: ref('demo-batch-wrk'),
  mode: 'crew',
  permissionMode: 'full',
  workspace: 'inplace',
});

const app = await buildApp(svc);
await app.listen({ host: '127.0.0.1', port });
console.log(`READY http://127.0.0.1:${port}/#/task/${t.task.id}`);
