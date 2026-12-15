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
const batchCall = (title: string, orders: ReturnType<typeof order>[]) => fauxToolCall('dispatch_batch', { title, orders, wait: 'all' });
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

  it('后台中止时一起撤销执行中、等名额和等前置的工单，下一轮没有遗留汇报', async () => {
    env.settings.maxParallelWorkers = 1;
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1', { tokensPerSecond: 20 });
    wrk.setResponses([fauxAssistantMessage(longReport('慢工单', 200))]);
    let waiting = false;
    sup.setResponses([
      fauxAssistantMessage([fauxToolCall('dispatch_batch', {
        title: '后台中止', wait: 'background',
        orders: [order('执行', 'a.txt'), order('等待名额', 'b.txt'), { ...order('等待前置', 'c.txt'), dependsOn: [1] }],
      })], { stopReason: 'toolUse' }),
      () => {
        waiting = true;
        return fauxAssistantMessage([fauxToolCall('wait_workers', { all: true })], { stopReason: 'toolUse' });
      },
    ]);
    const runner = await createTask(newProject(), '中止后台批次');
    await waitFor(() => waiting && wrk.getPendingResponseCount() === 0);
    expect(runner.task.workerRuns.map((r) => r.waitingFor)).toEqual([undefined, 'capacity', 'dependency']);
    await runner.abort();
    await runner.whenIdle();
    expect(runner.status).toBe('aborted');
    expect(runner.task.workerRuns.map((r) => r.status)).toEqual(['aborted', 'aborted', 'aborted']);
    expect(runner.task.workerRuns.every((r) => !r.waitingFor)).toBe(true);
    expect(runner.task.workerRuns.slice(1).every((r) => !r.sessionFile)).toBe(true);
    const events = await env.store.readEvents(runner.task.id);
    expect(events.filter(({ event: e }) => e.t === 'worker_batch' && e.status === 'done')).toHaveLength(1);
    let report = '';
    sup.setResponses([
      fauxAssistantMessage([fauxToolCall('wait_workers', {})], { stopReason: 'toolUse' }),
      (ctx) => {
        report = toolText(ctx, 'wait_workers');
        return fauxAssistantMessage('新一轮结束');
      },
    ]);
    await runner.send('确认当前进度');
    await runner.whenIdle();
    expect(report).toContain('没有待收取的工单');
    expect(runner.status).toBe('idle');
  }, 25000);

  it('慢工单未返回时，班头能按快工单的结果追加派工，直接后继也无需等待慢分支', async () => {
    env.settings.maxParallelWorkers = 3;
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1');
    let release!: () => void;
    const slow = new Promise<void>((resolve) => { release = resolve; });
    const starts: string[] = [];
    const inputs: string[] = [];
    wrk.setResponses(Array.from({ length: 4 }, () => async (ctx: { messages: unknown[] }) => {
      const input = JSON.stringify(ctx.messages);
      const title = /# 工单：([^\\"]+)/.exec(input)?.[1] ?? '';
      starts.push(title);
      inputs.push(input);
      if (title === '慢分支') await slow;
      return fauxAssistantMessage(`汇报结果-${title}`);
    }));
    let first = '';
    let final = '';
    sup.setResponses([
      fauxAssistantMessage([fauxToolCall('dispatch_batch', {
        title: '并发与接力',
        orders: [order('快分支', 'fast.txt'), order('慢分支', 'slow.txt'), { ...order('自动接力', 'fast.txt'), dependsOn: [1] }],
      })], { stopReason: 'toolUse' }),
      (ctx) => {
        first = toolText(ctx, 'dispatch_batch');
        return fauxAssistantMessage([fauxToolCall('dispatch_worker', order('追加工单', 'more.txt'))], { stopReason: 'toolUse' });
      },
      fauxAssistantMessage([fauxToolCall('wait_workers', { all: true })], { stopReason: 'toolUse' }),
      (ctx) => {
        final = toolText(ctx, 'wait_workers');
        return fauxAssistantMessage('交付');
      },
    ]);
    const runner = await createTask(newProject(), '分支就绪后继续推进');
    try {
      await waitFor(() => starts.length === 4, 12000, '慢任务未释放时其余工作已开工');
      expect(first).toContain('汇报结果-快分支');
      expect(first).not.toContain('汇报结果-慢分支');
      expect(inputs[starts.indexOf('自动接力')]).toContain('汇报结果-快分支');
      expect(runner.task.workerRuns[1].status).toBe('running');
      expect(runner.status).toBe('running');
    } finally {
      release();
    }
    await runner.whenIdle();
    expect(final).toContain('汇报结果-慢分支');
    expect(final).toContain('汇报结果-自动接力');
    expect(final).not.toContain('汇报结果-快分支');
    expect(final).toContain('实际改动');
    expect(runner.task.workerRuns.every((r) => r.status === 'done')).toBe(true);
    const evs = (await env.store.readEvents(runner.task.id)).map((e) => e.event);
    const done = evs.findIndex((e) => e.t === 'worker_run' && e.run.title === '快分支' && e.run.status === 'done');
    const started = evs.findIndex((e) => e.t === 'worker_run' && e.run.title === '自动接力' && !e.run.waitingFor);
    expect(done).toBeGreaterThan(0);
    expect(started).toBeGreaterThan(done);
  }, 25000);

  it('依赖失败只中止下游，不占用会话，其他分支继续，支持超过四张', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1');
    env.settings.maxParallelWorkers = 1;
    wrk.setResponses([fauxAssistantMessage('## 汇报\n- 状态：未完成'), fauxAssistantMessage('独立完成'), fauxAssistantMessage('其余完成')]);
    const orders = [order('失败', 'one.txt'), { ...order('跳过', 'two.txt'), dependsOn: [1] },
      { ...order('传递跳过', 'one.txt'), dependsOn: [2] }, order('独立', 'four.txt'), { ...order('接力', 'five.txt'), dependsOn: [4] }];
    let report = '';
    sup.setResponses([
      fauxAssistantMessage([fauxToolCall('dispatch_batch', { title: '五张', orders, wait: 'all' })], { stopReason: 'toolUse' }),
      (ctx) => {
        report = toolText(ctx, 'dispatch_batch');
        return fauxAssistantMessage('已说明未完成项');
      },
    ]);
    const runner = await createTask(newProject(), '隔离失败');
    await runner.whenIdle();
    expect(runner.task.workerRuns.map((r) => r.status)).toEqual(['error', 'aborted', 'aborted', 'done', 'done']);
    expect(runner.task.workerRuns[1].sessionFile).toBeNull();
    expect(report).toContain('前置工单 1 未成功');
    expect(report).toContain('前置工单 2 未成功');
    const events = await env.store.readEvents(runner.task.id);
    expect(events.some(({ event: e }) => e.t === 'worker_run' && e.run.waitingFor === 'capacity')).toBe(true);
    expect(events.some(({ event: e }) => e.t === 'worker_run' && e.run.waitingFor === 'dependency')).toBe(true);
  });

  it('后台工单未收取时禁止提前验收，班头停笔后自动接收，最终只跑一次检查', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1');
    wrk.setResponses([fauxAssistantMessage('后台执行结果')]);
    let blocked = '';
    let received = false;
    sup.setResponses([
      fauxAssistantMessage([fauxToolCall('dispatch_worker', { ...order('后台执行', 'hello.txt'), background: true })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxToolCall('run_check', {})], { stopReason: 'toolUse' }),
      (ctx) => {
        blocked = toolText(ctx, 'run_check');
        return fauxAssistantMessage('正在等待余下结果');
      },
      (ctx) => {
        received = JSON.stringify(ctx.messages.at(-1)).includes('后台执行结果');
        return fauxAssistantMessage([fauxToolCall('run_check', {})], { stopReason: 'toolUse' });
      },
      fauxAssistantMessage('检查结束'),
    ]);
    const runner = await createTask(newProject(), '收齐前不收工');
    await runner.whenIdle();
    expect(blocked).toContain('wait_workers');
    expect(received).toBe(true);
    expect(runner.status).toBe('idle');
    expect((await env.store.readEvents(runner.task.id)).filter((e) => e.event.t === 'check')).toHaveLength(1);
  });

  it('拒绝自引用、越界和非整数依赖，整批零副作用', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    await registerFaux(env, 'faux-wrk', 'w1');
    sup.setResponses([
      ...[1, 3, 0.5].map((value) => fauxAssistantMessage([fauxToolCall('dispatch_batch', {
        title: '无效依赖',
        orders: [{ ...order('工单一', 'one.txt'), dependsOn: [value] }, order('工单二', 'two.txt')],
      })], { stopReason: 'toolUse' })),
      fauxAssistantMessage('收到'),
    ]);
    const runner = await createTask(newProject(), '无效依赖');
    await runner.whenIdle();
    expect(runner.task.workerRuns).toHaveLength(0);
    expect((await env.store.readEvents(runner.task.id)).some((e) => e.event.t === 'worker_batch')).toBe(false);
  });
});
