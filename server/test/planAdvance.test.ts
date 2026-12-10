import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ModelRef } from '../src/types.js';
import { makeEnv, registerFaux } from './engineEnv.js';

/** 主模型列清单后派工：一个步骤拆成多张工单时，程序不自动推进，等模型自己 update_plan */
const ref = (provider: string, modelId: string): ModelRef => ({ provider, modelId, thinkingLevel: 'off' });

describe('任务清单不随单张工单自动推进', () => {
  let env: Awaited<ReturnType<typeof makeEnv>>;
  const dirs: string[] = [];
  const newProject = () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'cb-plan-p-'));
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

  it('一个步骤拆成两张工单时，工单陆续完成后都不自动把这一步标成 done', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1');
    // 两张工单各写一个文件：写 a.txt / 写 c.txt，之后各自收尾
    wrk.setResponses([
      fauxAssistantMessage([fauxToolCall('write', { path: 'a.txt', content: 'ok\n' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('## 汇报\n- 状态：完成'),
      fauxAssistantMessage([fauxToolCall('write', { path: 'c.txt', content: 'ok\n' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('## 汇报\n- 状态：完成'),
    ]);
    const dispatch = (title: string, file: string) =>
      fauxToolCall('dispatch_worker', {
        title,
        instructions: `在项目根目录创建 ${file}，内容按工单要求写清楚；只改这一个文件，别动别的。`,
        files: [file],
        acceptance: `${file} 在项目根目录存在，且内容与工单要求一致（cat ${file} 核对）`,
        plan: [`在项目根目录新建 ${file}`, `把要求的内容写进 ${file} 并保存`],
        evidence: `已用 ls 确认项目根目录当前没有 ${file}；这是本轮唯一要新增的文件。`,
      });
    sup.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall('update_plan', {
            items: [
              { text: '甲：写 a.txt 和 c.txt', status: 'in_progress' },
              { text: '乙：加检查', status: 'pending' },
            ],
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage([dispatch('写 a.txt', 'a.txt')], { stopReason: 'toolUse' }),
      fauxAssistantMessage([dispatch('写 c.txt', 'c.txt')], { stopReason: 'toolUse' }),
      // 两张工单都做完、验收过之后，班头才手动把这一步标成 done
      fauxAssistantMessage(
        [
          fauxToolCall('update_plan', {
            items: [
              { text: '甲：写 a.txt 和 c.txt', status: 'done' },
              { text: '乙：加检查', status: 'in_progress' },
            ],
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('完成'),
    ]);

    const r = await env.manager.create({ prompt: '写两个文件', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
    await r.whenIdle();

    const plans = await plansOf(r.task.id);
    // 找到班头手动推进的那一次：甲 done、乙 in_progress
    const manualTurn = plans.findIndex((p) => p.items[0].text.startsWith('甲') && p.items[0].status === 'done' && p.items[1].status === 'in_progress');
    expect(manualTurn).toBeGreaterThanOrEqual(0);
    // 在那之前的所有清单事件里，甲都不能是 done：程序不再按单张工单自动推进
    for (let i = 0; i < manualTurn; i++) {
      expect(plans[i].items[0].status).not.toBe('done');
    }
    // 甲变 done 只发生在班头手动 update_plan 之后（含这一次）
    expect(plans[manualTurn].items[0].status).toBe('done');
  }, 60000);

  it('重启恢复时从事件流里取回最后的清单', async () => {
    await registerFaux(env, 'faux-sup', 's1');
    await registerFaux(env, 'faux-wrk', 'w1');
    const project = newProject();
    const task = {
      id: 't_planrestore1',
      title: '恢复清单',
      projectPath: project,
      workDir: project,
      isolation: 'none',
      permissionMode: 'full',
      status: 'idle',
      models: { supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') },
      cost: { supervisor: 0, worker: 0 },
      createdAt: Date.now(),
      updatedAt: Date.now(),
      unread: false,
      pinned: false,
      archived: false,
      workerRuns: [],
    } as never;
    await env.store.create(task);
    await env.store.appendEvent({
      taskId: (task as { id: string }).id,
      seq: 1,
      ts: Date.now(),
      event: { t: 'plan', items: [{ text: '甲', status: 'done' }, { text: '乙', status: 'in_progress' }] },
    } as never);
    // 模拟应用重启：新的 TaskManager 从磁盘恢复
    const m2 = await env.restart();
    const runner = m2.get((task as { id: string }).id) as unknown as { plan: unknown } | undefined;
    expect(runner).toBeTruthy();
    // 任务已经结束（idle）：恢复时顺手合上清单，老任务重开也不会再挂着一个「进行中」
    expect(runner!.plan).toEqual([
      { text: '甲', status: 'done' },
      { text: '乙', status: 'done' },
    ]);
  }, 30000);
});
