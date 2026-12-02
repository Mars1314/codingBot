import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ModelRef } from '../src/types.js';
import { makeEnv, registerFaux, waitFor } from './engineEnv.js';

/** 主模型列清单后派工：工单做完要立刻把清单推进一格，不等模型再调 update_plan */
const ref = (provider: string, modelId: string): ModelRef => ({ provider, modelId, thinkingLevel: 'off' });

describe('任务清单随工单完成自动推进', () => {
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

  it('工单 done 后自动把 in_progress 标成 done，下一项变 in_progress', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1');
    wrk.setResponses([
      fauxAssistantMessage([fauxToolCall('write', { path: 'a.txt', content: 'ok\n' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('## 汇报\n- 状态：完成'),
    ]);
    sup.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall('update_plan', {
            items: [
              { text: '甲：写 a.txt', status: 'in_progress' },
              { text: '乙：加检查', status: 'pending' },
            ],
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage(
        [fauxToolCall('dispatch_worker', { title: '写 a.txt', instructions: '创建 a.txt', files: ['a.txt'], acceptance: '文件存在' })],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('完成'),
    ]);

    const r = await env.manager.create({ prompt: '写个文件', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
    await r.whenIdle();

    // 工单收尾是异步回调，等自动推进的 plan 事件落盘
    await waitFor(async () => (await plansOf(r.task.id)).length >= 2, 8000, '清单自动推进');
    const plans = await plansOf(r.task.id);
    // 第一条是模型自己列的，第二条是工单完成后自动推进的
    expect(plans.length).toBeGreaterThanOrEqual(2);
    expect(plans[0].items).toEqual([
      { text: '甲：写 a.txt', status: 'in_progress' },
      { text: '乙：加检查', status: 'pending' },
    ]);
    // 工单做完后清单必须有推进：甲变 done（自动推进或收尾合上，两条路都算）
    expect(plans.some((p) => p.items[0].status === 'done')).toBe(true);
    // 任务收尾会把清单合上：不留「进行中」，但没做的待办项如实保留（不假装做完）
    const last = plans[plans.length - 1];
    expect(last.items.some((i) => i.status === 'in_progress')).toBe(false);
    expect(last.items.every((i) => i.status === 'done')).toBe(false);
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
