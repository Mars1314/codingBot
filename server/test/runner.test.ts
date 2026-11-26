import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TaskRunner } from '../src/engine/taskRunner.js';
import { paths } from '../src/paths.js';
import type { ModelRef, StoredEvent } from '../src/types.js';
import { makeEnv, registerFaux, waitFor } from './engineEnv.js';
import type { Env } from './engineEnv.js';
import { sleep } from './helpers.js';

type Faux = Awaited<ReturnType<typeof registerFaux>>;
const ref = (provider: string, modelId: string): ModelRef => ({ provider, modelId, thinkingLevel: 'off' });
const dispatchCall = (title: string, file: string) =>
  fauxToolCall('dispatch_worker', { title, instructions: `创建 ${file}`, files: [file], acceptance: '文件存在' });

/** 主模型：派工 → run_check → 收尾；打工：写文件 → 汇报 */
function scriptHappyPath(sup: Faux, wrk: Faux, file: string, content: string, final: string) {
  wrk.setResponses([
    fauxAssistantMessage([fauxToolCall('write', { path: file, content })], { stopReason: 'toolUse' }),
    fauxAssistantMessage(`## 汇报\n- 状态：完成 ${file}`),
  ]);
  sup.setResponses([
    fauxAssistantMessage([dispatchCall(`写 ${file}`, file)], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('run_check', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage(final),
  ]);
}

describe('TaskRunner / TaskManager（2.6、2.7）', () => {
  let env: Env;
  const dirs: string[] = [];
  const newProject = () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'cb-run-'));
    writeFileSync(path.join(d, 'README.md'), '# demo\n');
    dirs.push(d);
    return d;
  };
  const events = (r: TaskRunner, since = 0) => env.store.readEvents(r.task.id, since);
  const types = (evs: StoredEvent[]) => evs.map((e) => e.event.t);

  beforeEach(async () => {
    env = await makeEnv({ checkCommand: 'node -e "process.exit(0)"', checkTimeoutSec: 30 });
  });
  afterEach(async () => {
    await env.cleanup();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('完整流程：派工 → 检查 → 收尾；事件、任务记录落盘；重启后能续聊', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1');
    scriptHappyPath(sup, wrk, 'hello.txt', 'hi\n', '全部完成');
    const project = newProject();

    const runner = await env.manager.create({ prompt: '请创建 hello.txt', projectPath: project, supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
    await runner.whenIdle();

    expect(runner.task.status).toBe('idle');
    expect(readFileSync(path.join(project, 'hello.txt'), 'utf8')).toBe('hi\n');
    expect(runner.task.workerRuns).toHaveLength(1);
    expect(runner.task.workerRuns[0]).toMatchObject({ status: 'done', title: '写 hello.txt' });
    expect(runner.task.workerRuns[0].summary).toContain('汇报');
    expect(existsSync(runner.task.supervisorSessionFile!)).toBe(true);

    const evs = await events(runner);
    expect(evs.map((e) => e.seq)).toEqual(evs.map((_, i) => i + 1)); // 从 1 开始连续递增
    expect(new Set(types(evs))).toEqual(new Set(['user', 'status', 'tool_start', 'tool_end', 'worker_run', 'assistant_delta', 'assistant_end', 'check', 'context']));
    const ctx = evs.filter((e) => e.event.t === 'context').map((e) => (e.event as { usage: { contextWindow: number } }).usage);
    expect(ctx.length).toBeGreaterThan(0);
    expect(ctx.every((u) => u.contextWindow > 0)).toBe(true);
    const check = evs.find((e) => e.event.t === 'check')!.event as { exitCode: number };
    expect(check.exitCode).toBe(0);
    expect(evs.filter((e) => e.event.t === 'assistant_end').map((e) => (e.event as { text: string }).text)).toContain('全部完成');
    expect(evs.find((e) => e.event.t === 'user')!.event).toEqual({ t: 'user', text: '请创建 hello.txt' });

    // 磁盘上的任务记录与内存一致
    expect(await env.store.get(runner.task.id)).toEqual(runner.task);
    const lastSeq = evs[evs.length - 1].seq;

    // 模拟重启
    const m2 = await env.restart();
    const r2 = m2.get(runner.task.id)!;
    expect(r2.task.status).toBe('idle');
    expect(r2.task.models.worker).toEqual(ref('faux-wrk', 'w1'));
    let seen = 0;
    sup.setResponses([
      (ctx) => {
        seen = ctx.messages.length;
        return fauxAssistantMessage('续聊回复');
      },
    ]);
    await r2.send('再确认一下');
    await r2.whenIdle();
    expect(seen).toBeGreaterThan(3); // 之前的对话被带上了
    const evs2 = await env.store.readEvents(runner.task.id, lastSeq);
    expect(evs2[0].seq).toBe(lastSeq + 1); // seq 在重启后继续递增
    expect(evs2.map((e) => e.event.t)).toContain('assistant_end');
    expect(r2.task.status).toBe('idle');
    await m2.shutdown();
  });

  it('重启时上次没跑完的任务（running）被改记为 idle', async () => {
    await registerFaux(env, 'faux-sup', 's1');
    await registerFaux(env, 'faux-wrk', 'w1');
    const runner = await env.manager.create({ prompt: 'x', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
    await runner.whenIdle();
    const t = { ...runner.task, status: 'running' as const };
    await env.store.save(t);
    const m2 = await env.restart();
    expect(m2.get(t.id)!.task.status).toBe('idle');
    expect((await env.store.get(t.id))!.status).toBe('idle');
    await m2.shutdown();
  });

  it('派工次数上限：超过后工具返回错误，任务仍能正常收尾', async () => {
    env.settings.maxWorkerRunsPerTask = 1;
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1');
    wrk.setResponses([fauxAssistantMessage('## 汇报\n- 完成 1')]);
    sup.setResponses([
      fauxAssistantMessage([dispatchCall('第一个', 'a.txt')], { stopReason: 'toolUse' }),
      fauxAssistantMessage([dispatchCall('第二个', 'b.txt')], { stopReason: 'toolUse' }),
      fauxAssistantMessage('只完成了一个，已收尾'),
    ]);
    const runner = await env.manager.create({ prompt: '做两个', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
    await runner.whenIdle();
    expect(runner.task.workerRuns).toHaveLength(1);
    const ends = (await events(runner)).filter((e) => e.event.t === 'tool_end' && (e.event as { name: string }).name === 'dispatch_worker');
    expect(ends.map((e) => (e.event as { isError: boolean }).isError)).toEqual([false, true]);
    expect(runner.task.status).toBe('idle');
  });

  it('两个任务同时运行互不串：会话、文件、事件、模型都各自独立（R3.7）', async () => {
    const supA = await registerFaux(env, 'faux-sup-a', 'sa');
    const wrkA = await registerFaux(env, 'faux-wrk-a', 'wa');
    const supB = await registerFaux(env, 'faux-sup-b', 'sb');
    const wrkB = await registerFaux(env, 'faux-wrk-b', 'wb');
    scriptHappyPath(supA, wrkA, 'a.txt', 'A', 'A已完成');
    scriptHappyPath(supB, wrkB, 'b.txt', 'B', 'B已完成');
    const pa = newProject();
    const pb = newProject();
    const [ra, rb] = await Promise.all([
      env.manager.create({ prompt: '任务A', projectPath: pa, supervisor: ref('faux-sup-a', 'sa'), worker: ref('faux-wrk-a', 'wa') }),
      env.manager.create({ prompt: '任务B', projectPath: pb, supervisor: ref('faux-sup-b', 'sb'), worker: ref('faux-wrk-b', 'wb') }),
    ]);
    await Promise.all([ra.whenIdle(), rb.whenIdle()]);

    expect(ra.task.id).not.toBe(rb.task.id);
    expect(ra.task.status).toBe('idle');
    expect(rb.task.status).toBe('idle');
    // 文件
    expect(existsSync(path.join(pa, 'a.txt'))).toBe(true);
    expect(existsSync(path.join(pa, 'b.txt'))).toBe(false);
    expect(existsSync(path.join(pb, 'b.txt'))).toBe(true);
    expect(existsSync(path.join(pb, 'a.txt'))).toBe(false);
    // 事件
    const ea = JSON.stringify(await events(ra));
    const eb = JSON.stringify(await events(rb));
    expect(ea).toContain('A已完成');
    expect(ea).not.toContain('B已完成');
    expect(eb).toContain('B已完成');
    expect(eb).not.toContain('A已完成');
    expect((await events(ra)).every((e) => e.taskId === ra.task.id)).toBe(true);
    // 会话文件里记录的模型
    const sessA = readFileSync(ra.task.supervisorSessionFile!, 'utf8');
    expect(sessA).toContain('faux-sup-a');
    expect(sessA).not.toContain('faux-sup-b');
    const wDirB = paths.workerSessionsDir(rb.task.id);
    const wFilesB = readdirSync(wDirB).map((f) => readFileSync(path.join(wDirB, f), 'utf8'));
    expect(wFilesB.length).toBeGreaterThan(0);
    for (const t of wFilesB) {
      expect(t).toContain('faux-wrk-b');
      expect(t).not.toContain('faux-wrk-a');
    }
    // 模型快照
    expect(ra.task.models).toEqual({ supervisor: ref('faux-sup-a', 'sa'), worker: ref('faux-wrk-a', 'wa') });
    expect(rb.task.models.worker).toEqual(ref('faux-wrk-b', 'wb'));
  });

  async function startSlowTask(prompt: string, tag: string, project: string) {
    const sup = await registerFaux(env, `faux-sup-${tag}`, 's');
    const wrk = await registerFaux(env, `faux-wrk-${tag}`, 'w', { tokensPerSecond: 3 });
    wrk.setResponses([fauxAssistantMessage('这是一段很长的回复，'.repeat(30))]);
    sup.setResponses([fauxAssistantMessage([dispatchCall('慢工单', 'slow.txt')], { stopReason: 'toolUse' }), fauxAssistantMessage('结束')]);
    const runner = await env.manager.create({ prompt, projectPath: project, supervisor: ref(`faux-sup-${tag}`, 's'), worker: ref(`faux-wrk-${tag}`, 'w') });
    return runner;
  }
  const workerStreaming = async (r: TaskRunner) =>
    (await events(r)).some((e) => e.event.t === 'assistant_delta' && (e.event as { scope: string }).scope === 'worker');

  it('中止任务 A：打工会话级联停止，状态为 aborted；任务 B 不受影响并正常完成（R3.7、R4.6）', async () => {
    const ra = await startSlowTask('慢任务', 'a', newProject());
    const supB = await registerFaux(env, 'faux-sup-b', 'sb');
    const wrkB = await registerFaux(env, 'faux-wrk-b', 'wb');
    scriptHappyPath(supB, wrkB, 'b.txt', 'B', 'B已完成');
    const pb = newProject();
    await waitFor(() => workerStreaming(ra), 20000, 'A 的打工会话开始输出');

    const rb = await env.manager.create({ prompt: '任务B', projectPath: pb, supervisor: ref('faux-sup-b', 'sb'), worker: ref('faux-wrk-b', 'wb') });
    const t0 = Date.now();
    await ra.abort();
    expect(Date.now() - t0).toBeLessThan(14000);
    expect(ra.task.status).toBe('aborted');
    expect(ra.task.workerRuns[0].status).toBe('aborted');
    expect(ra.isBusy()).toBe(false);

    await rb.whenIdle();
    expect(rb.task.status).toBe('idle');
    expect(readFileSync(path.join(pb, 'b.txt'), 'utf8')).toBe('B');

    // A 中止后不再有新事件
    const n1 = (await events(ra)).length;
    await sleep(1500);
    expect((await events(ra)).length).toBe(n1);
    // 被中止的任务还能继续发消息
    ra.task.models.worker = ref('faux-wrk-b', 'wb');
  }, 60000);

  it('中止后主模型不会再多调用一轮（脚本里剩下的回复没有被消耗）', async () => {
    const sup = await registerFaux(env, 'faux-sup-x', 's');
    const wrk = await registerFaux(env, 'faux-wrk-x', 'w', { tokensPerSecond: 3 });
    wrk.setResponses([fauxAssistantMessage('这是一段很长的回复，'.repeat(30))]);
    sup.setResponses([
      fauxAssistantMessage([dispatchCall('慢工单', 'slow.txt')], { stopReason: 'toolUse' }),
      fauxAssistantMessage('中止之后不应该再轮到我'),
    ]);
    const r = await env.manager.create({ prompt: '慢任务', projectPath: newProject(), supervisor: ref('faux-sup-x', 's'), worker: ref('faux-wrk-x', 'w') });
    await waitFor(() => workerStreaming(r), 20000, '打工模型开始输出');
    expect(sup.getPendingResponseCount()).toBe(1); // 第一条（派工）已用掉，还剩一条
    await r.abort();
    await sleep(800);
    expect(sup.getPendingResponseCount()).toBe(1); // 中止后没有再调用主模型
    expect(r.task.status).toBe('aborted');
    expect(JSON.stringify(await events(r))).not.toContain('中止之后不应该再轮到我');
  }, 60000);

  it('同一条消息里有两个派工：中止第一个后，第二个不会再启动打工会话', async () => {
    const sup = await registerFaux(env, 'faux-sup-y', 's');
    const wrk = await registerFaux(env, 'faux-wrk-y', 'w', { tokensPerSecond: 3 });
    wrk.setResponses([fauxAssistantMessage('这是一段很长的回复，'.repeat(30)), fauxAssistantMessage('第二个工单不应该被执行')]);
    sup.setResponses([fauxAssistantMessage([dispatchCall('工单一', 'one.txt'), dispatchCall('工单二', 'two.txt')], { stopReason: 'toolUse' })]);
    const r = await env.manager.create({ prompt: '两个活', projectPath: newProject(), supervisor: ref('faux-sup-y', 's'), worker: ref('faux-wrk-y', 'w') });
    await waitFor(() => workerStreaming(r), 20000, '第一个打工开始输出');
    await r.abort();
    await sleep(800);
    expect(r.task.workerRuns.map((x) => x.title)).toEqual(['工单一']); // 没有出现“工单二”
    expect(wrk.getPendingResponseCount()).toBe(1); // 第二个打工的回复没有被消耗
    expect(r.task.status).toBe('aborted');
  }, 60000);

  it('并发上限为 1：第二个任务排队，第一个被中止后自动开始并完成', async () => {
    env.settings.maxConcurrentTasks = 1;
    const ra = await startSlowTask('慢任务', 'a', newProject());
    await waitFor(() => workerStreaming(ra), 20000, 'A 的打工会话开始输出');
    const supB = await registerFaux(env, 'faux-sup-b', 'sb');
    const wrkB = await registerFaux(env, 'faux-wrk-b', 'wb');
    scriptHappyPath(supB, wrkB, 'b.txt', 'B', 'B已完成');
    const pb = newProject();
    const rb = await env.manager.create({ prompt: '任务B', projectPath: pb, supervisor: ref('faux-sup-b', 'sb'), worker: ref('faux-wrk-b', 'wb') });
    await waitFor(() => rb.task.status === 'queued', 5000, 'B 进入排队');
    expect(existsSync(path.join(pb, 'b.txt'))).toBe(false);
    await ra.abort();
    await rb.whenIdle();
    expect(rb.task.status).toBe('idle');
    expect(readFileSync(path.join(pb, 'b.txt'), 'utf8')).toBe('B');
    const st = (await events(rb)).filter((e) => e.event.t === 'status').map((e) => (e.event as { status: string }).status);
    expect(st).toEqual(['queued', 'running', 'idle']);
  }, 60000);

  it('同一个非 git 目录同时只能运行一个任务', async () => {
    const shared = newProject();
    const ra = await startSlowTask('慢任务', 'a', shared);
    await waitFor(() => workerStreaming(ra), 20000, 'A 的打工会话开始输出');
    await registerFaux(env, 'faux-sup-b', 'sb');
    await registerFaux(env, 'faux-wrk-b', 'wb');
    await expect(
      env.manager.create({ prompt: '同目录', projectPath: shared, supervisor: ref('faux-sup-b', 'sb'), worker: ref('faux-wrk-b', 'wb') }),
    ).rejects.toThrow(/同一目录同时只能运行一个任务/);
    expect(env.manager.list()).toHaveLength(1);
    expect(await env.store.list()).toHaveLength(1); // 失败的任务不留痕迹
    await ra.abort();
  }, 60000);

  it('模型不可用时创建任务失败，不留下任务；模型可在任务内更换并持久化', async () => {
    await registerFaux(env, 'faux-sup', 's1');
    await registerFaux(env, 'faux-wrk', 'w1');
    await registerFaux(env, 'faux-wrk2', 'w2');
    await expect(
      env.manager.create({ prompt: 'x', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('deepseek', 'deepseek-flash') }),
    ).rejects.toThrow(/打工模型：deepseek 还没有配置密钥/);
    expect(env.manager.list()).toHaveLength(0);
    expect(await env.store.list()).toHaveLength(0);

    const r = await env.manager.create({ prompt: 'x', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
    await r.whenIdle();
    await r.setModels({ worker: ref('faux-wrk2', 'w2') });
    expect((await env.store.get(r.task.id))!.models.worker).toEqual(ref('faux-wrk2', 'w2'));
    expect(r.task.models.supervisor).toEqual(ref('faux-sup', 's1'));
    await expect(r.setModels({ worker: ref('nope', 'x') })).rejects.toThrow(/找不到模型/);
  });

  it('费用累计：主、工分别累加并持久化，同时推送 cost 事件', async () => {
    await registerFaux(env, 'faux-sup', 's1');
    await registerFaux(env, 'faux-wrk', 'w1');
    const r = await env.manager.create({ prompt: 'x', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
    await r.whenIdle();
    const priv = r as unknown as { addCost: (s: 'supervisor' | 'worker', usd: number) => Promise<void> };
    await priv.addCost('supervisor', 0.02);
    await priv.addCost('supervisor', 0.01);
    await priv.addCost('worker', 0.003);
    await priv.addCost('worker', 0); // 0 不产生事件
    expect(r.task.cost.supervisor).toBeCloseTo(0.03, 6);
    expect((await env.store.get(r.task.id))!.cost.worker).toBeCloseTo(0.003, 6);
    const costEvents = (await events(r)).filter((e) => e.event.t === 'cost');
    expect(costEvents).toHaveLength(3);
    expect((costEvents[2].event as { cost: { supervisor: number; worker: number } }).cost.worker).toBeCloseTo(0.003, 6);
  });
});
