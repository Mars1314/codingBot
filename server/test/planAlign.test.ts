import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ModelRef } from '../src/types.js';
import { makeEnv, registerFaux } from './engineEnv.js';

/** 清单跟着真实进度走：班头派工填 step，程序把「进行中」对到真实在做的那一步 */
const ref = (provider: string, modelId: string): ModelRef => ({ provider, modelId, thinkingLevel: 'off' });

type Msg = { role?: string; toolName?: string; content?: Array<{ type?: string; text?: string }> };
/** 从班头收到的消息里取出某个工具的返回文本（复核回调里用） */
const toolText = (ctx: { messages: unknown[] }, name: string): string => {
  const msgs = ctx.messages as Msg[];
  return msgs
    .filter((m) => m.role === 'toolResult' && m.toolName === name)
    .map((m) => (m.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n'))
    .join('\n');
};

describe('清单按派工的真实进度对齐', () => {
  let env: Awaited<ReturnType<typeof makeEnv>>;
  const dirs: string[] = [];
  const newProject = () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'cb-plan-align-'));
    writeFileSync(path.join(d, 'README.md'), '# demo\n');
    dirs.push(d);
    return d;
  };

  beforeEach(async () => {
    env = await makeEnv();
  });
  afterEach(async () => {
    await env.cleanup();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  const plansOf = async (taskId: string) =>
    (await env.store.readEvents(taskId))
      .map((e) => e.event)
      .filter((e) => e.t === 'plan') as Array<{ t: 'plan'; items: Array<{ text: string; status: string }> }>;

  const order = (title: string, file: string, step?: number) => ({
    title,
    instructions: `在项目根目录创建 ${file}，内容按工单要求写清楚；只改这一个文件，别动别的。`,
    files: [file],
    acceptance: `${file} 在项目根目录存在，且内容与工单要求一致（cat ${file} 核对）`,
    plan: [`在项目根目录新建 ${file}`, `把要求的内容写进 ${file} 并保存`],
    evidence: `已用 ls 确认项目根目录当前没有 ${file}；这是本轮唯一要新增的文件。`,
    ...(typeof step === 'number' ? { step } : {}),
  });
  const writeThenReport = (file: string) => [
    fauxAssistantMessage([fauxToolCall('write', { path: file, content: 'ok\n' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('## 汇报\n- 状态：完成'),
  ];

  it('派工写 step:3 时，清单的「进行中」对到第 3 步；没有工单的第 1 步退回待办；结果里提醒班头', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1');
    wrk.setResponses(writeThenReport('d.txt'));
    let received = '';
    sup.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall('update_plan', {
            items: [
              { text: '甲：整理线上处置与维保模块的字段', status: 'in_progress' },
              { text: '乙：补齐安装详情按 PRD 分块', status: 'pending' },
              { text: '丙：各列表补导出按钮并自测', status: 'pending' },
            ],
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage([fauxToolCall('dispatch_worker', order('写 d.txt', 'd.txt', 3))], { stopReason: 'toolUse' }),
      (ctx) => {
        received = toolText(ctx, 'dispatch_worker');
        return fauxAssistantMessage('完成');
      },
    ]);

    const r = await env.manager.create({ prompt: '做第 3 步', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
    await r.whenIdle();

    const evs = (await env.store.readEvents(r.task.id)).map((e) => e.event);
    const alignedIdx = evs.findIndex((e) => e.t === 'plan' && e.items[2].status === 'in_progress');
    expect(alignedIdx).toBeGreaterThanOrEqual(0);
    // 第 1 步没有任何工单，不能挂在「进行中」
    expect((evs[alignedIdx] as Extract<(typeof evs)[number], { t: 'plan' }>).items[0].status).toBe('pending');
    // 对齐发生在这一票工单完成之前
    const doneIdx = evs.findIndex((e) => e.t === 'worker_run' && e.run.status === 'done');
    expect(doneIdx).toBeGreaterThan(alignedIdx);
    expect(received).toContain('已按派工对齐');
  }, 60000);

  it('第 1 步的工单成功后开始第 2 步：第 1 步自动收成 done，第 2 步进行中', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1');
    wrk.setResponses([...writeThenReport('a.txt'), ...writeThenReport('b.txt')]);
    sup.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall('update_plan', {
            items: [
              { text: '甲：写 a.txt 并核对内容', status: 'in_progress' },
              { text: '乙：写 b.txt 并核对内容', status: 'pending' },
            ],
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage([fauxToolCall('dispatch_worker', order('写 a.txt', 'a.txt', 1))], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxToolCall('dispatch_worker', order('写 b.txt', 'b.txt', 2))], { stopReason: 'toolUse' }),
      fauxAssistantMessage('完成'),
    ]);

    const r = await env.manager.create({ prompt: '按步骤做两个文件', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
    await r.whenIdle();

    const plans = await plansOf(r.task.id);
    const moved = plans.findIndex((p) => p.items[0].status === 'done' && p.items[1].status === 'in_progress');
    expect(moved).toBeGreaterThanOrEqual(0);
  }, 60000);

  it('派工没写 step：结果里提醒，且清单不变', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1');
    wrk.setResponses(writeThenReport('a.txt'));
    let received = '';
    let beforeEnd: Array<{ items: Array<{ text: string; status: string }> }> = [];
    sup.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall('update_plan', {
            items: [
              { text: '甲：写 a.txt 并核对内容', status: 'in_progress' },
              { text: '乙：写 b.txt 并核对内容', status: 'pending' },
            ],
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage([fauxToolCall('dispatch_worker', order('写 a.txt', 'a.txt'))], { stopReason: 'toolUse' }),
      async (ctx) => {
        received = toolText(ctx, 'dispatch_worker');
        beforeEnd = await plansOf(env.manager.list()[0]?.id ?? '');
        return fauxAssistantMessage('完成');
      },
    ]);

    const r = await env.manager.create({ prompt: '不写 step 派一张', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
    await r.whenIdle();

    expect(received).toContain('没写 step');
    expect(beforeEnd).toHaveLength(1);
    expect(beforeEnd[0].items.map((it) => it.status)).toEqual(['in_progress', 'pending']);
  }, 60000);

  it('单张工单做完不自动把这一步标 done，等班头自己 update_plan', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1');
    wrk.setResponses(writeThenReport('a.txt'));
    let beforeEnd: Array<{ items: Array<{ text: string; status: string }> }> = [];
    sup.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall('update_plan', {
            items: [
              { text: '甲：写 a.txt 并核对内容', status: 'in_progress' },
              { text: '乙：写 b.txt 并核对内容', status: 'pending' },
            ],
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage([fauxToolCall('dispatch_worker', order('写 a.txt', 'a.txt', 1))], { stopReason: 'toolUse' }),
      async () => {
        beforeEnd = await plansOf(env.manager.list()[0]?.id ?? '');
        return fauxAssistantMessage('完成');
      },
    ]);

    const r = await env.manager.create({ prompt: '单张工单', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
    await r.whenIdle();

    expect(beforeEnd).toHaveLength(1);
    expect(beforeEnd[0].items[0].status).toBe('in_progress');
  }, 60000);
});
