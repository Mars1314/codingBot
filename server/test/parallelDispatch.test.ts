import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileCoordinator } from '../src/engine/fileCoord.js';
import type { CoordEvent, CoordParticipant } from '../src/engine/fileCoord.js';
import type { TaskRunner } from '../src/engine/taskRunner.js';
import type { ModelRef } from '../src/types.js';
import { makeEnv, registerFaux, waitFor } from './engineEnv.js';
import type { Env } from './engineEnv.js';

type Faux = Awaited<ReturnType<typeof registerFaux>>;
const ref = (provider: string, modelId: string): ModelRef => ({ provider, modelId, thinkingLevel: 'off' });

// 合格工单：现场情报 + 施工方案 + 可执行验收。含糊的工单会被程序打回（validateWorkOrder）
const dispatchCall = (title: string, file: string) =>
  fauxToolCall('dispatch_worker', {
    title,
    instructions: `在项目根目录创建 ${file}，内容按工单要求写清楚；只改这一个文件，别动别的。`,
    files: [file],
    acceptance: `${file} 在项目根目录存在，且内容与工单要求一致（cat ${file} 核对）`,
    plan: [`在项目根目录新建 ${file}`, `把要求的内容写进 ${file} 并保存`],
    evidence: `已用 ls 确认项目根目录当前没有 ${file}；这是本轮唯一要新增的文件。`,
  });
/** 收工前的交付审查（主模型必须回答「该不该这么做、位置对不对」） */
const reviewCall = () =>
  fauxToolCall('review_delivery', {
    demand: '在项目里创建指定文件并跑通检查',
    items: [{ name: '目标文件', where: '项目根目录下，路径与工单要求一致，内容正是要写的那段', ok: true }],
    placement: '文件落在项目根目录，没有写到子目录或多建文件，内容和工单要求一致',
    rationale: '需求就是新建这个文件，做法符合项目已有布局约定，检查也已经跑通，没有多余改动',
    verdict: 'pass',
  });
/** 一段要流很久的回复：用来把工单「拖慢」，让两张工单真的同时在跑 */
const longReport = (tag: string, repeat = 10) =>
  `## 汇报（${tag}）\n${'这是一段很长的汇报正文，用来把工单拖慢，好观察两张工单是不是同时在跑。'.repeat(repeat)}`;

describe('同一任务里的多张工单并行执行', () => {
  let env: Env;
  const dirs: string[] = [];
  const newProject = () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'cb-par-'));
    writeFileSync(path.join(d, 'README.md'), '# demo\n');
    dirs.push(d);
    return d;
  };
  const runningCount = (r: TaskRunner) => r.task.workerRuns.filter((x) => x.status === 'running').length;

  beforeEach(async () => {
    env = await makeEnv({ checkCommand: 'node -e "process.exit(0)"', checkTimeoutSec: 30 });
  });
  afterEach(async () => {
    await env.cleanup();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('一条回复里两张工单同时执行', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1', { tokensPerSecond: 20 });
    // 两张工单的工人脚本长度相同、都不写文件：假模型的响应队列是共用的，并发时谁先拿到
    // 哪一条不确定，脚本不依赖消费顺序，断言才不会飘
    wrk.setResponses([fauxAssistantMessage(longReport('工单一')), fauxAssistantMessage(longReport('工单二'))]);
    sup.setResponses([
      // 班头第一条回复里一次发出两个 dispatch_worker：它们应该同时跑
      fauxAssistantMessage([dispatchCall('工单一：写 a.txt', 'a.txt'), dispatchCall('工单二：写 b.txt', 'b.txt')], {
        stopReason: 'toolUse',
      }),
      fauxAssistantMessage([fauxToolCall('run_check', {})], { stopReason: 'toolUse' }),
      fauxAssistantMessage([reviewCall()], { stopReason: 'toolUse' }),
      fauxAssistantMessage('两张工单都完成了'),
    ]);

    const project = newProject();
    const runner = await env.manager.create({
      prompt: '并行做两件事',
      projectPath: project,
      supervisor: ref('faux-sup', 's1'),
      worker: ref('faux-wrk', 'w1'),
    });

    // 串行派工时永远只有一张 running：这里能等到 2 张同时在跑，说明真的并行了
    await waitFor(() => runningCount(runner) === 2, 15000, '两张工单同时处于 running');
    await runner.whenIdle();

    expect(runner.task.workerRuns).toHaveLength(2);
    expect(runner.task.workerRuns.map((x) => x.status)).toEqual(['done', 'done']);
    expect(runner.task.workerRuns.map((x) => x.title)).toEqual(['工单一：写 a.txt', '工单二：写 b.txt']);
    expect(runner.task.workerRuns.every((x) => (x.summary ?? '').includes('汇报'))).toBe(true);
  });

  it('中止能停掉所有并行工单', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1', { tokensPerSecond: 20 });
    // 两张都很慢：不中止的话要流很久
    wrk.setResponses([fauxAssistantMessage(longReport('慢工单一', 300)), fauxAssistantMessage(longReport('慢工单二', 300))]);
    sup.setResponses([
      fauxAssistantMessage([dispatchCall('慢工单一', 'a.txt'), dispatchCall('慢工单二', 'b.txt')], { stopReason: 'toolUse' }),
      fauxAssistantMessage('中止后不该走到这里'),
    ]);

    const project = newProject();
    const runner = await env.manager.create({
      prompt: '并行做两件慢事',
      projectPath: project,
      supervisor: ref('faux-sup', 's1'),
      worker: ref('faux-wrk', 'w1'),
    });
    await waitFor(() => runningCount(runner) === 2, 15000, '两张工单同时处于 running');

    const t0 = Date.now();
    await runner.abort();
    const elapsed = Date.now() - t0;

    expect(runner.task.workerRuns.map((x) => x.status)).toEqual(['aborted', 'aborted']);
    // 15 秒是 abort() 自己等 current 的上限：超过就说明中止没真的把工人停掉
    expect(elapsed).toBeLessThan(15000);
    await runner.whenIdle();
  });

  it('同一任务两张并行工单改同一个文件会被协调（不同工单不算同一个人）', async () => {
    const work = newProject();
    const file = path.join(work, 'shared.txt');
    writeFileSync(file, 'v0\n');
    const events: Array<{ taskId: string; ev: CoordEvent }> = [];
    // waitMs 压小：等不到就拦下，测试不必真等一分钟
    const coord = new FileCoordinator((taskId, ev) => events.push({ taskId, ev }), { waitMs: 80, pollMs: 10 });
    const me = (taskId: string, title: string): CoordParticipant => ({ taskId, title, projectPath: work, workDir: work });

    // 同一个任务的两张工单（t1#r1 / t1#r2）共用一个 workDir：协调器要把它们当成两个人
    const a = me('t1#r1', '任务（工单：一）');
    const b = me('t1#r2', '任务（工单：二）');

    expect(await coord.beforeWrite(a, file)).toEqual({ ok: true });
    const second = await coord.beforeWrite(b, file);
    expect(second.ok).toBe(false);
    // 先「等它改完」，等不到才拦下：两条事件说明确实按不同参与者排队过
    expect(events.filter((e) => e.ev.kind === 'wait').length).toBeGreaterThan(0);
    expect(events.filter((e) => e.ev.kind === 'blocked').length).toBeGreaterThan(0);
    expect(events.some((e) => e.taskId === 't1#r2')).toBe(true);

    // 对照：同一个参与者再写同一个文件不会被自己拦住
    expect(await coord.beforeWrite(a, file)).toEqual({ ok: true });
  });
});
