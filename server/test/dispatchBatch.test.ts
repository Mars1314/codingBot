import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TaskRunner } from '../src/engine/taskRunner.js';
import type { ModelRef, UiEvent } from '../src/types.js';
import { makeEnv, registerFaux, waitFor } from './engineEnv.js';
import type { Env } from './engineEnv.js';

type Faux = Awaited<ReturnType<typeof registerFaux>>;
const ref = (provider: string, modelId: string): ModelRef => ({ provider, modelId, thinkingLevel: 'off' });

// 合格工单：现场情报 + 施工方案 + 可执行验收。含糊的工单会被程序打回（validateWorkOrder）
const order = (title: string, file: string) => ({
  title,
  instructions: `在项目根目录创建 ${file}，内容按工单要求写清楚；只改这一个文件，别动别的。`,
  files: [file],
  acceptance: `${file} 在项目根目录存在，且内容与工单要求一致（cat ${file} 核对）`,
  plan: [`在项目根目录新建 ${file}`, `把要求的内容写进 ${file} 并保存`],
  evidence: `已用 ls 确认项目根目录当前没有 ${file}；这是本轮唯一要新增的文件。`,
});
/** 一次派出一批工单：dispatch_batch 的参数是 title + orders */
const batchCall = (title: string, orders: ReturnType<typeof order>[]) => fauxToolCall('dispatch_batch', { title, orders });
/** 一段要流很久的回复：用来把工单「拖慢」，好观察多张工单是不是同时在跑 */
const longReport = (tag: string, repeat = 10) =>
  `## 汇报（${tag}）\n${'这是一段很长的汇报正文，用来把工单拖慢，好观察多张工单是不是同时在跑。'.repeat(repeat)}`;

/** 从班头收到的消息里取出某个工具的返回文本（假模型第二条回复的回调里用） */
type Msg = { role?: string; toolName?: string; content?: Array<{ type?: string; text?: string }> };
const toolText = (ctx: { messages: unknown[] }, name: string): string => {
  const msgs = ctx.messages as Msg[];
  return msgs
    .filter((m) => m.role === 'toolResult' && m.toolName === name)
    .map((m) => (m.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n'))
    .join('\n');
};

describe('dispatch_batch：一次派出多张工单并行执行', () => {
  let env: Env;
  const dirs: string[] = [];
  const newProject = () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'cb-batch-'));
    writeFileSync(path.join(d, 'README.md'), '# demo\n');
    dirs.push(d);
    return d;
  };
  const runningCount = (r: TaskRunner) => r.task.workerRuns.filter((x) => x.status === 'running').length;
  const createTask = (project: string, prompt: string) =>
    env.manager.create({
      prompt,
      projectPath: project,
      supervisor: ref('faux-sup', 's1'),
      worker: ref('faux-wrk', 'w1'),
    });

  beforeEach(async () => {
    env = await makeEnv({ checkCommand: 'node -e "process.exit(0)"', checkTimeoutSec: 30 });
  });
  afterEach(async () => {
    await env.cleanup();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('一次 dispatch_batch 让 3 张工单同时跑，全部做完后才返回合并汇报', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1', { tokensPerSecond: 20 });
    // 三张工单的工人脚本相同、都不写文件：假模型的响应队列是共用的，并发时谁先拿到
    // 哪一条不确定，脚本不依赖消费顺序，断言才不会飘
    wrk.setResponses([longReport('并行一'), longReport('并行二'), longReport('并行三')].map((t) => fauxAssistantMessage(t)));
    let combined = '';
    sup.setResponses([
      // 班头只发一次 dispatch_batch：3 张工单一起开跑，不依赖「同一条回复里发多个调用」
      fauxAssistantMessage(
        [
          batchCall('三件互不依赖的活', [order('工单一：写 a.txt', 'a.txt'), order('工单二：写 b.txt', 'b.txt'), order('工单三：写 c.txt', 'c.txt')]),
        ],
        { stopReason: 'toolUse' },
      ),
      // 第二批回复里把上一轮 dispatch_batch 的工具结果取出来，断言它是一份合并汇报
      (ctx) => {
        combined = toolText(ctx, 'dispatch_batch');
        const allDone = runner.task.workerRuns.every((x) => x.status === 'done');
        // 只有全部工单做完，工具才返回：这时候 3 张必须都是 done
        expect(allDone).toBe(true);
        return fauxAssistantMessage('三张工单都完成了');
      },
    ]);

    const runner = await createTask(newProject(), '并行做三件事');
    // 串行派工时永远只有一张 running：这里能等到 3 张同时在跑，说明整批真的并行了
    await waitFor(() => runningCount(runner) === 3, 15000, '三张工单同时处于 running');

    const running = runner.task.workerRuns.filter((x) => x.status === 'running');
    expect(running).toHaveLength(3);
    // 同一批：batchId 相同，序号 0/1/2
    expect(new Set(running.map((x) => x.batchId)).size).toBe(1);
    expect(running.map((x) => x.batchIndex).sort()).toEqual([0, 1, 2]);

    await runner.whenIdle();

    expect(runner.task.workerRuns).toHaveLength(3);
    expect(runner.task.workerRuns.map((x) => x.status)).toEqual(['done', 'done', 'done']);
    expect(runner.task.workerRuns.every((x) => (x.summary ?? '').includes('汇报'))).toBe(true);

    // 合并汇报：一张总标题 + 三张工单的分段
    expect(combined).toContain('并行派工结果');
    expect(combined.match(/### 工单 /g) ?? []).toHaveLength(3);
    expect(combined).toContain('实际改动');

    // 事件流里有一对 worker_batch：开始 running、全部结束 done，runIds 覆盖整批 3 张
    const evs = await env.store.readEvents(runner.task.id, 0);
    const batchEvs = evs
      .filter((e) => e.event.t === 'worker_batch')
      .map((e) => e.event as Extract<UiEvent, { t: 'worker_batch' }>);
    expect(batchEvs.map((e) => e.status)).toEqual(['running', 'done']);
    for (const e of batchEvs) {
      expect(e.runIds).toHaveLength(3);
      expect(e.runIds.sort()).toEqual(runner.task.workerRuns.map((x) => x.id).sort());
    }
  });

  it('两张工单改同一个文件：直接打回（重叠），不创建任何 workerRun', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1');
    wrk.setResponses([fauxAssistantMessage('不该跑到这里')]);
    let result = '';
    sup.setResponses([
      fauxAssistantMessage([batchCall('重叠的两张', [order('工单一：改 src/a.ts', 'src/a.ts'), order('工单二：也改 src/a.ts', 'src/a.ts')])], {
        stopReason: 'toolUse',
      }),
      (ctx) => {
        result = toolText(ctx, 'dispatch_batch');
        return fauxAssistantMessage('收到，改成不重叠再派');
      },
    ]);

    const runner = await createTask(newProject(), '重叠文件打回');
    await runner.whenIdle();

    expect(result).toContain('重叠');
    // 重叠在开跑前就被拦下：一张工单都没创建
    expect(runner.task.workerRuns).toHaveLength(0);
  });

  it('中止能把整批工单一起停掉', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1', { tokensPerSecond: 20 });
    // 三张都很慢：不中止的话要流很久
    wrk.setResponses([1, 2, 3].map(() => fauxAssistantMessage(longReport('慢工单', 300))));
    sup.setResponses([
      fauxAssistantMessage(
        [batchCall('三件慢活', [order('慢工单一', 'a.txt'), order('慢工单二', 'b.txt'), order('慢工单三', 'c.txt')])],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('中止后不该走到这里'),
    ]);

    const runner = await createTask(newProject(), '并行做三件慢事');
    await waitFor(() => runningCount(runner) === 3, 15000, '三张工单同时处于 running');

    const t0 = Date.now();
    await runner.abort();
    const elapsed = Date.now() - t0;

    expect(runner.task.workerRuns.map((x) => x.status)).toEqual(['aborted', 'aborted', 'aborted']);
    // 15 秒是 abort() 自己等 current 的上限：超过就说明中止没真的把工人停掉
    expect(elapsed).toBeLessThan(15000);
    await runner.whenIdle();
  });
});
