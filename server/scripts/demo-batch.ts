// 演示服务：并行工单看板（dispatch_batch 一次派三张）的实测素材。不需要任何 API key。
// 用法（在 server 目录）：node --import tsx scripts/demo-batch.ts
// 数据写到临时目录（或 CODINGBOT_HOME 指定的目录），不会碰 ~/.codingbot。
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { buildApp } from '../src/api/app.js';
import { Services } from '../src/services.js';

// 绝不能沿用桌面版传进来的真实 CODINGBOT_HOME：下面 saveSettings 会覆盖用户的真实供应商配置。
// 演示数据一律写到独立临时目录。
process.env.CODINGBOT_HOME = mkdtempSync(path.join(tmpdir(), 'cb-demo-batch-'));
const port = Number(process.env.PORT ?? 3750);
const svc = await Services.create();

async function faux(provider: string, name: string, opts: { tokensPerSecond?: number } = {}) {
  const h = fauxProvider({ provider, models: [{ id: provider, name, reasoning: false }], ...opts });
  svc.models.runtime.registerNativeProvider(h.provider);
  await svc.models.runtime.setRuntimeApiKey(provider, 'demo-key-000000');
  return h;
}
const ref = (p: string) => ({ provider: p, modelId: p, thinkingLevel: 'off' as const });

/** 临时项目：src 下三个模块，各一行导出，等着被并行改成 v2 */
const project = () => {
  const d = mkdtempSync(path.join(tmpdir(), 'cb-demo-batch-project-'));
  mkdirSync(path.join(d, 'src'));
  writeFileSync(path.join(d, 'src/a.ts'), 'export const a = "v1";\n');
  writeFileSync(path.join(d, 'src/b.ts'), 'export const b = "v1";\n');
  writeFileSync(path.join(d, 'src/c.ts'), 'export const c = "v1";\n');
  return d;
};

/** 一张工单：结构由 validateWorkOrder 硬校验（说明 ≥30 字、方案 2 步、现场情报 ≥30 字、验收可观察） */
const order = (file: 'src/a.ts' | 'src/b.ts' | 'src/c.ts') => {
  const name = path.basename(file, '.ts');
  return {
    title: `改造 ${file}`,
    instructions: `把 ${file} 里唯一的导出改成新写法：export const ${name} = "v2";，只改这一行，别动其它文件。`,
    files: [file],
    plan: [`打开 ${file}，把整行导出改成 export const ${name} = "v2";`, `读回 ${file}，确认导出内容已经是 v2`],
    evidence: `${file} 目前只有一行 export const ${name} = "v1";，没有别的引用，改这一行不会影响其它模块。`,
    acceptance: `读回 ${file} 包含 v2`,
  };
};

const sup = await faux('demo-batch-sup', 'Demo 主模型');
// 工人放慢：最后那段长汇报要流两分多钟，截图时三张工单都还挂在「执行中」
const wrk = await faux('demo-batch-wrk', 'Demo 打工模型', { tokensPerSecond: 6 });

await svc.saveSettings({ supervisor: ref('demo-batch-sup'), worker: ref('demo-batch-wrk') });

/**
 * 三张工单共用一条响应队列、并发抢着取，所以脚本不能依赖消费顺序：
 * 用函数按「这条会话自己收到了什么」决定这一次回哪一步。
 * 步骤：先读目标文件 → 改成 v2 → 流一段很长的汇报，让卡片停在「执行中」。
 */
type Msg = { role?: string; content?: unknown };
const textOf = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b): b is { type?: string; text?: string } => typeof b === 'object' && b !== null)
    .filter((b) => b.type === 'text')
    .map((b) => String(b.text ?? ''))
    .join('\n');
};
const FILES = ['src/a.ts', 'src/b.ts', 'src/c.ts'] as const;
const fileOf = (ctx: { messages: unknown[] }): string => {
  const firstUser = (ctx.messages as Msg[]).find((m) => m?.role === 'user');
  const text = textOf(firstUser?.content);
  const hit = FILES.map((f) => ({ f, at: text.indexOf(f) }))
    .filter((x) => x.at >= 0)
    .sort((a, b) => a.at - b.at)[0];
  if (!hit) throw new Error('工人第一条消息里找不到 src/a.ts、src/b.ts 或 src/c.ts');
  return hit.f;
};
const workerStep = (ctx: { messages: unknown[] }) => {
  const file = fileOf(ctx);
  const step = (ctx.messages as Msg[]).filter((m) => m?.role === 'assistant').length;
  if (step === 0) {
    return fauxAssistantMessage([fauxText(`先读一下 ${file} 看看现在怎么写的。`), fauxToolCall('read', { path: file })], {
      stopReason: 'toolUse',
    });
  }
  if (step === 1) {
    const name = path.basename(file, '.ts');
    return fauxAssistantMessage(
      [fauxText('改成新写法。'), fauxToolCall('write', { path: file, content: `export const ${name} = "v2";\n` })],
      { stopReason: 'toolUse' },
    );
  }
  return fauxAssistantMessage('## 汇报\n- 状态：完成\n' + '正在核对改动和调用方，'.repeat(300));
};
// 3 张工单 × 3 步，多放几条余量；谁先拿到哪一条都行，函数按自己的上下文决定步骤
wrk.setResponses(Array.from({ length: 12 }, () => workerStep));

sup.setResponses([
  fauxAssistantMessage(
    [
      fauxText('三个模块互不依赖，先更新计划，再一次性派出去并行改。'),
      fauxToolCall('update_plan', {
        items: [
          { text: '读三个模块', status: 'done' },
          { text: '并行改造三个模块（a、b、c）', status: 'in_progress' },
          { text: '统一验收', status: 'pending' },
        ],
      }),
    ],
    { stopReason: 'toolUse' },
  ),
  fauxAssistantMessage(
    [
      fauxText('三张工单改的文件互不重叠，用 dispatch_batch 一次派出。'),
      fauxToolCall('dispatch_batch', {
        title: '并行改造三个模块',
        orders: [order('src/a.ts'), order('src/b.ts'), order('src/c.ts')],
      }),
    ],
    { stopReason: 'toolUse' },
  ),
  fauxAssistantMessage('三个模块都改好了，统一验收通过。'),
]);

const t = await svc.manager.create({
  prompt: '把 src 下的 a、b、c 三个模块都改成新写法，并行改完一起验收',
  projectPath: project(),
  supervisor: ref('demo-batch-sup'),
  worker: ref('demo-batch-wrk'),
  mode: 'crew',
  permissionMode: 'full',
  workspace: 'inplace',
});

const app = await buildApp(svc);
await app.listen({ host: '127.0.0.1', port });
console.log(`READY http://127.0.0.1:${port}/#/task/${t.task.id}`);
