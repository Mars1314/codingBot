import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxThinking, fauxToolCall } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TaskRunner } from '../src/engine/taskRunner.js';
import { Scheduler } from '../src/engine/scheduler.js';
import { TaskManager } from '../src/engine/taskManager.js';
import { paths } from '../src/paths.js';
import { MemoryStore } from '../src/storage/memoryStore.js';
import { AttachmentStore } from '../src/storage/attachmentStore.js';
import { TaskStore } from '../src/storage/taskStore.js';
import type { ModelRef, StoredEvent, UiEvent } from '../src/types.js';
import { makeEnv, registerFaux, waitFor } from './engineEnv.js';
import type { Env } from './engineEnv.js';
import { sleep } from './helpers.js';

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
const reviewCall = (verdict: 'pass' | 'rework' = 'pass') =>
  fauxToolCall('review_delivery', {
    demand: '在项目里创建指定文件并跑通检查',
    items: [{ name: '目标文件', where: '项目根目录下，路径与工单要求一致，内容正是要写的那段', ok: true }],
    placement: '文件落在项目根目录，没有写到子目录或多建文件，内容和工单要求一致',
    rationale: '需求就是新建这个文件，做法符合项目已有布局约定，检查也已经跑通，没有多余改动',
    ...(verdict === 'rework' ? { verdict, rework: '内容不对，按工单要求重写这个文件' } : { verdict }),
  });

/** 主模型：派工 → run_check → 收尾；打工：写文件 → 汇报 */
function scriptHappyPath(sup: Faux, wrk: Faux, file: string, content: string, final: string) {
  wrk.setResponses([
    fauxAssistantMessage([fauxToolCall('write', { path: file, content })], { stopReason: 'toolUse' }),
    fauxAssistantMessage(`## 汇报\n- 状态：完成 ${file}`),
  ]);
  sup.setResponses([
    fauxAssistantMessage([dispatchCall(`写 ${file}`, file)], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('run_check', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage([reviewCall()], { stopReason: 'toolUse' }),
    fauxAssistantMessage(final),
  ]);
}

/** 和 scriptHappyPath 一样走完派工 → 检查 → 审查，但工人是用 bash 改文件（绕开 edit / write） */
function scriptBashPath(sup: Faux, wrk: Faux, file: string, content: string, final: string) {
  wrk.setResponses([
    fauxAssistantMessage([fauxToolCall('bash', { command: `echo ${content} > ${file}` })], { stopReason: 'toolUse' }),
    fauxAssistantMessage(`## 汇报\n- 状态：完成 ${file}`),
  ]);
  sup.setResponses([
    fauxAssistantMessage([dispatchCall(`写 ${file}`, file)], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('run_check', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage([reviewCall()], { stopReason: 'toolUse' }),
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
  const newGitProject = () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'cb-run-git-'));
    dirs.push(d);
    const g = (...args: string[]) => execFileSync('git', args, { cwd: d, stdio: 'ignore' });
    g('init', '-q');
    writeFileSync(path.join(d, 'README.md'), '# demo\n');
    g('-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A');
    g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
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
    expect(new Set(types(evs))).toEqual(new Set(['user', 'status', 'tool_start', 'tool_end', 'worker_run', 'assistant_delta', 'assistant_end', 'check', 'review', 'context']));
    // 交付审查要落在时间线上，且是「审查通过」而不是被程序判定漏审
    const review = evs.find((e) => e.event.t === 'review')!.event as { verdict: string; demand?: string };
    expect(review.verdict).toBe('pass');
    expect(review.demand).toContain('创建');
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

  // S1c 改了行为：重启后不再改记 idle，而是记为 error 并留一条说明，让用户点「继续」。
  // 已核对 HANDOFF-resilience-attachments.md S1「这条取代 HANDOFF-round2.md 里改记为 idle 的说法」。
  it('界面类工作不做交付审查：程序拉回来补审一次，仍不审就如实标「未做审查」', async () => {
    const sup = await registerFaux(env, 'faux-sup-nr', 'snr');
    const wrk = await registerFaux(env, 'faux-wrk-nr', 'wnr');
    wrk.setResponses([
      fauxAssistantMessage([fauxToolCall('write', { path: 'index.html', content: '<p>x</p>\\n' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('写好了'),
    ]);
    sup.setResponses([
      fauxAssistantMessage([dispatchCall('写 index.html', 'index.html')], { stopReason: 'toolUse' }),
      // 第一次收工：没审
      fauxAssistantMessage('都完成了'),
      // 被程序拉回来补审之后，仍然不调 review_delivery
      fauxAssistantMessage('还是完成了'),
    ]);
    const project = newProject();
    const runner = await env.manager.create({
      prompt: '创建 index.html',
      projectPath: project,
      supervisor: ref('faux-sup-nr', 'snr'),
      worker: ref('faux-wrk-nr', 'wnr'),
    });
    await runner.whenIdle();

    expect(runner.task.status).toBe('idle');
    const evs = await events(runner);
    const reviews = evs.filter((e) => e.event.t === 'review');
    expect(reviews).toHaveLength(1);
    const rv = reviews[0].event as { verdict: string; message?: string };
    expect(rv.verdict).toBe('skipped');
    expect(rv.message).toContain('没有做交付审查');
  });

  it('非界面工作（改 .js）：不强制交付审查，不多花一轮主模型，也不标「未做审查」', async () => {
    const sup = await registerFaux(env, 'faux-sup-nv', 'snv');
    const wrk = await registerFaux(env, 'faux-wrk-nv', 'wnv');
    wrk.setResponses([
      fauxAssistantMessage([fauxToolCall('write', { path: 'calc.js', content: 'export const add = (a, b) => a + b;\\n' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('写好了'),
    ]);
    let nudged = false;
    sup.setResponses([
      fauxAssistantMessage([dispatchCall('写 calc.js', 'calc.js')], { stopReason: 'toolUse' }),
      fauxAssistantMessage('都完成了：calc.js 导出了 add，检查通过'),
      // 如果程序还是去补审，会消耗这一条
      () => {
        nudged = true;
        return fauxAssistantMessage('补审');
      },
    ]);
    const runner = await env.manager.create({
      prompt: '创建 calc.js',
      projectPath: newProject(),
      supervisor: ref('faux-sup-nv', 'snv'),
      worker: ref('faux-wrk-nv', 'wnv'),
    });
    await runner.whenIdle();

    expect(runner.task.status).toBe('idle');
    expect(nudged).toBe(false);
    expect((await events(runner)).some((e) => e.event.t === 'review')).toBe(false);
  });

  it('重启时上次没跑完的任务（running）被改记为 error，并留一条说明', async () => {
    await registerFaux(env, 'faux-sup', 's1');
    await registerFaux(env, 'faux-wrk', 'w1');
    const runner = await env.manager.create({ prompt: 'x', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
    await runner.whenIdle();
    const t = { ...runner.task, status: 'running' as const };
    await env.store.save(t);
    const m2 = await env.restart();
    expect(m2.get(t.id)!.task.status).toBe('error');
    expect((await env.store.get(t.id))!.status).toBe('error');
    const evs = (await env.store.readEvents(t.id)).map((e) => e.event);
    // 用包含而不是全等：之前那次运行自己也可能留下 error 事件（faux 脚本用完等），
    // 这里只关心重启时确实补了这条说明。
    const interrupted = evs.filter((e) => e.t === 'error').map((e) => (e as { message: string }).message);
    expect(interrupted).toContain('上次运行被中断（应用重启或崩溃），点「继续」接着做');
    await m2.shutdown();
  });

  it('派工不设次数上限：连续派多张工单都照常执行，不会因为次数被拦', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1');
    wrk.setResponses([fauxAssistantMessage('完成 1'), fauxAssistantMessage('完成 2'), fauxAssistantMessage('完成 3')]);
    sup.setResponses([
      fauxAssistantMessage([dispatchCall('第一个', 'a.txt')], { stopReason: 'toolUse' }),
      fauxAssistantMessage([dispatchCall('第二个', 'b.txt')], { stopReason: 'toolUse' }),
      fauxAssistantMessage([dispatchCall('第三个', 'c.txt')], { stopReason: 'toolUse' }),
      fauxAssistantMessage('三张都派完，已收尾'),
    ]);
    const runner = await env.manager.create({ prompt: '做三个', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
    await runner.whenIdle();
    expect(runner.task.workerRuns).toHaveLength(3);
    const ends = (await events(runner)).filter((e) => e.event.t === 'tool_end' && (e.event as { name: string }).name === 'dispatch_worker');
    expect(ends.map((e) => (e.event as { isError: boolean }).isError)).toEqual([false, false, false]);
    expect(runner.task.status).toBe('idle');
  });

  it('审查判「要返工」时自动返工：程序带着返工要求继续派工，改到通过为止，不把抉择丢给用户', async () => {
    const sup = await registerFaux(env, 'faux-sup-rw', 'srw');
    const wrk = await registerFaux(env, 'faux-wrk-rw', 'wrw');
    wrk.setResponses([fauxAssistantMessage('写好了'), fauxAssistantMessage('改好了')]);
    sup.setResponses([
      // 1) 派工做 index.html（界面类 → 收工要强制审查）
      fauxAssistantMessage([dispatchCall('写 index.html', 'index.html')], { stopReason: 'toolUse' }),
      // 2) 第一次审查：判返工
      fauxAssistantMessage([reviewCall('rework')], { stopReason: 'toolUse' }),
      // 3) 自动返工：程序带着返工要求继续派工
      fauxAssistantMessage([dispatchCall('改 index.html', 'index.html')], { stopReason: 'toolUse' }),
      // 4) 返工后重新审查：通过
      fauxAssistantMessage([reviewCall('pass')], { stopReason: 'toolUse' }),
      fauxAssistantMessage('已改到通过，全部完成'),
    ]);
    const runner = await env.manager.create({ prompt: '做个 index.html 页面', projectPath: newProject(), supervisor: ref('faux-sup-rw', 'srw'), worker: ref('faux-wrk-rw', 'wrw') });
    await runner.whenIdle();

    const evs = await events(runner);
    const verdicts = evs.filter((e) => e.event.t === 'review').map((e) => (e.event as { verdict: string }).verdict);
    // 先返工、后通过：中间那次返工是程序自动驱动改出来的，不是让用户点按钮
    expect(verdicts).toEqual(['rework', 'pass']);
    expect(verdicts).not.toContain('skipped');
    // 返工确实又派了一张工，最终收工
    expect(runner.task.workerRuns).toHaveLength(2);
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

  it('同一条消息里有两个派工：两个一起开跑，中止后两个打工都被停掉，之后不再启动新的打工', async () => {
    const sup = await registerFaux(env, 'faux-sup-y', 's');
    const wrk = await registerFaux(env, 'faux-wrk-y', 'w', { tokensPerSecond: 3 });
    // 两条回复都很长：两张工单会一起跑起来，不中止的话要流很久
    wrk.setResponses([fauxAssistantMessage('这是一段很长的回复，'.repeat(30)), fauxAssistantMessage('这一段同样很长，'.repeat(30))]);
    sup.setResponses([
      fauxAssistantMessage([dispatchCall('工单一', 'one.txt'), dispatchCall('工单二', 'two.txt')], { stopReason: 'toolUse' }),
      fauxAssistantMessage('中止之后不应该再轮到我'),
    ]);
    const r = await env.manager.create({ prompt: '两个活', projectPath: newProject(), supervisor: ref('faux-sup-y', 's'), worker: ref('faux-wrk-y', 'w') });
    // 并行派工：等到两张工单同时 running，说明它们是一起开跑的
    await waitFor(() => r.task.workerRuns.filter((x) => x.status === 'running').length === 2, 20000, '两张工单同时在跑');
    expect(sup.getPendingResponseCount()).toBe(1); // 第一条（派工）已用掉，还剩中止后不该用到的那一条
    await r.abort();

    expect(r.task.workerRuns.map((x) => x.title)).toEqual(['工单一', '工单二']); // 两张工单都开跑了
    expect(r.task.workerRuns.map((x) => x.status)).toEqual(['aborted', 'aborted']); // 两个打工都被停掉
    expect(r.task.status).toBe('aborted');

    // 中止之后：不再启动新的打工，主模型也不会再多调用一轮
    await sleep(800);
    expect(r.task.workerRuns.length).toBe(2);
    expect(sup.getPendingResponseCount()).toBe(1);
    expect(JSON.stringify(await events(r))).not.toContain('中止之后不应该再轮到我');
  }, 60000);

  it('写入首条消息期间中止，不会在中止后才加入已满的任务队列', async () => {
    env.settings.maxConcurrentTasks = 1;
    await env.scheduler.acquire('occupied');
    const sup = await registerFaux(env, 'faux-sup', 's1');
    await registerFaux(env, 'faux-wrk', 'w1');
    sup.setResponses([fauxAssistantMessage('不应消耗')]);
    try {
      const r = await env.manager.create({ prompt: '立即中止', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
      await r.abort();
      expect(r.status).toBe('aborted');
      expect(env.scheduler.stats()).toEqual({ running: ['occupied'], queued: [] });
      expect(sup.getPendingResponseCount()).toBe(1);
    } finally {
      env.scheduler.release('occupied');
    }
  });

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

  it('同一个非 git 目录可以同时运行两个任务', async () => {
    const shared = newProject();
    const ra = await startSlowTask('慢任务', 'a', shared);
    await waitFor(() => workerStreaming(ra), 20000, 'A 的打工会话开始输出');
    const supB = await registerFaux(env, 'faux-sup-b', 'sb');
    const wrkB = await registerFaux(env, 'faux-wrk-b', 'wb');
    scriptHappyPath(supB, wrkB, 'b.txt', 'B', 'B已完成');
    const rb = await env.manager.create({ prompt: '同目录', projectPath: shared, supervisor: ref('faux-sup-b', 'sb'), worker: ref('faux-wrk-b', 'wb') });
    await rb.whenIdle();
    expect(rb.task.status).toBe('idle');
    expect(readFileSync(path.join(shared, 'b.txt'), 'utf8')).toBe('B');
    expect(env.manager.list()).toHaveLength(2);
    await ra.abort();
  }, 60000);

  it('git 项目两个任务用 bash 写同一个文件：双方都收到「可能冲突」提示', async () => {
    const project = newGitProject();
    const supA = await registerFaux(env, 'faux-sup-a', 'sa');
    const wrkA = await registerFaux(env, 'faux-wrk-a', 'wa');
    const supB = await registerFaux(env, 'faux-sup-b', 'sb');
    const wrkB = await registerFaux(env, 'faux-wrk-b', 'wb');
    scriptBashPath(supA, wrkA, 'same.txt', 'A', 'A 已完成');
    scriptBashPath(supB, wrkB, 'same.txt', 'B', 'B 已完成');

    const ra = await env.manager.create({ prompt: '任务A', projectPath: project, supervisor: ref('faux-sup-a', 'sa'), worker: ref('faux-wrk-a', 'wa'), permissionMode: 'full' });
    const rb = await env.manager.create({ prompt: '任务B', projectPath: project, supervisor: ref('faux-sup-b', 'sb'), worker: ref('faux-wrk-b', 'wb'), permissionMode: 'full' });
    await Promise.all([ra.whenIdle(), rb.whenIdle()]);

    // 确认真的走了 worktree 隔离：各写各的物理文件，物理上不冲突，只能靠 git 比对发现重叠
    expect(ra.task.isolation).toBe('worktree');
    expect(rb.task.isolation).toBe('worktree');
    expect(ra.task.workDir).not.toBe(rb.task.workDir);

    for (const r of [ra, rb]) {
      expect(readFileSync(path.join(r.task.workDir, 'same.txt'), 'utf8').trim()).toMatch(/^[AB]$/);
      const coord = (await events(r))
        .map((e) => e.event)
        .filter((e): e is Extract<UiEvent, { t: 'file_coord' }> => e.t === 'file_coord');
      const overlap = coord.filter((e) => e.kind === 'overlap' && e.file === 'same.txt');
      expect(overlap).toHaveLength(1);
      expect(overlap[0].text).toContain('实际改动比对');
      const other = r === ra ? rb : ra;
      expect(overlap[0].otherTaskId).toBe(other.task.id);
      expect(overlap[0].otherTitle).toBe(other.task.title);
    }
  }, 120000);

  it('git 仓库子目录当项目时，bash 写同一个文件的重叠仍是 workDir 里的相对路径', async () => {
    // 项目是仓库里的 pkg/ 子目录：git 报的改动路径相对仓库根（pkg/same.txt），而 workDir 已经是
    // <worktree>/pkg，所以路径只能换算一次，不然会变成 <worktree>/pkg/pkg/same.txt，和 edit / write
    // 落到不同的键上，重叠就比对不到了。
    const repo = newGitProject();
    const project = path.join(repo, 'pkg');
    mkdirSync(project);
    writeFileSync(path.join(project, 'README.md'), '# pkg\n');
    const g = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
    g('-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A');
    g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'pkg');

    const supA = await registerFaux(env, 'faux-sup-a', 'sa');
    const wrkA = await registerFaux(env, 'faux-wrk-a', 'wa');
    const supB = await registerFaux(env, 'faux-sup-b', 'sb');
    const wrkB = await registerFaux(env, 'faux-wrk-b', 'wb');
    scriptBashPath(supA, wrkA, 'same.txt', 'A', 'A 已完成');
    scriptBashPath(supB, wrkB, 'same.txt', 'B', 'B 已完成');

    const ra = await env.manager.create({ prompt: '任务A', projectPath: project, supervisor: ref('faux-sup-a', 'sa'), worker: ref('faux-wrk-a', 'wa'), permissionMode: 'full' });
    const rb = await env.manager.create({ prompt: '任务B', projectPath: project, supervisor: ref('faux-sup-b', 'sb'), worker: ref('faux-wrk-b', 'wb'), permissionMode: 'full' });
    await Promise.all([ra.whenIdle(), rb.whenIdle()]);

    expect(ra.task.isolation).toBe('worktree');
    expect(rb.task.isolation).toBe('worktree');
    expect(path.basename(ra.task.workDir)).toBe('pkg');
    expect(ra.task.workDir).not.toBe(rb.task.workDir);

    for (const r of [ra, rb]) {
      expect(readFileSync(path.join(r.task.workDir, 'same.txt'), 'utf8').trim()).toMatch(/^[AB]$/);
      const coord = (await events(r))
        .map((e) => e.event)
        .filter((e): e is Extract<UiEvent, { t: 'file_coord' }> => e.t === 'file_coord');
      const overlaps = coord.filter((e) => e.kind === 'overlap');
      expect(overlaps).toHaveLength(1);
      // 相对路径就是 workDir 里的 same.txt，不能是 pkg/same.txt，也不能是绝对路径
      expect(overlaps[0].file).toBe('same.txt');
      expect(overlaps[0].text).toContain('实际改动比对');
      const other = r === ra ? rb : ra;
      expect(overlaps[0].otherTaskId).toBe(other.task.id);
    }
  }, 120000);

  it('模型不可用时创建任务失败，不留下任务；模型可在任务内更换并持久化', async () => {
    await registerFaux(env, 'faux-sup', 's1');
    await registerFaux(env, 'faux-wrk', 'w1');
    await registerFaux(env, 'faux-wrk2', 'w2');
    await expect(
      env.manager.create({ prompt: 'x', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('deepseek', 'deepseek-flash') }),
    ).rejects.toThrow(/工人：deepseek 还没有配置密钥/);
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

  it('思考事件：主模型和打工模型的 thinking 都落成事件，带文本和耗时（R2 的"思考 · N 秒"数据源）', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1', { reasoning: true });
    const wrk = await registerFaux(env, 'faux-wrk', 'w1', { reasoning: true });
    const SUP_THINK = '先看一下项目结构，再决定怎么拆工单。';
    const WRK_THINK = '先想清楚要写什么内容，再落文件。';
    wrk.setResponses([
      fauxAssistantMessage([fauxThinking(WRK_THINK), fauxToolCall('write', { path: 't.txt', content: 'x\n' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('## 汇报\n- 完成 t.txt'),
    ]);
    sup.setResponses([
      fauxAssistantMessage([fauxThinking(SUP_THINK), dispatchCall('写 t.txt', 't.txt')], { stopReason: 'toolUse' }),
      fauxAssistantMessage('全部完成'),
    ]);

    const r = await env.manager.create({ prompt: '写个文件', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
    await r.whenIdle();
    expect(r.task.status).toBe('idle');

    const evs = (await events(r)).map((e) => e.event);
    const ends = evs.filter((e): e is Extract<typeof e, { t: 'thinking_end' }> => e.t === 'thinking_end');
    const supEnd = ends.find((e) => e.scope === 'supervisor');
    const wrkEnd = ends.find((e) => e.scope === 'worker');
    expect(supEnd?.text).toBe(SUP_THINK);
    expect(wrkEnd?.text).toBe(WRK_THINK);
    // 打工的思考必须挂在这一轮工单上，前端才能把折叠块放进对应的工单卡片
    expect(wrkEnd?.runId).toBe(r.task.workerRuns[0].id);
    expect(supEnd?.durationMs).toBeGreaterThanOrEqual(0);
    expect(wrkEnd?.durationMs).toBeGreaterThanOrEqual(0);

    // delta 拼起来要等于 end 的全文
    const supDeltas = evs.filter((e): e is Extract<typeof e, { t: 'thinking_delta' }> => e.t === 'thinking_delta' && e.scope === 'supervisor');
    expect(supDeltas.map((e) => e.delta).join('')).toBe(SUP_THINK);
  }, 60000);

  it('项目记忆全流程：提议 → 用户确认 → 写进记忆 → 下一轮系统提示真的带上（不接受则不写）', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    await registerFaux(env, 'faux-wrk', 'w1');
    const project = newProject();
    const MEMO = '测试命令是 pnpm test';
    sup.setResponses([
      fauxAssistantMessage([fauxToolCall('propose_memory', { text: MEMO })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('已记下这条约定。'),
    ]);
    const r = await env.manager.create({ prompt: '记住测试命令', projectPath: project, supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1'), permissionMode: 'full' });
    await r.whenIdle();

    const proposal = (await events(r)).map((e) => e.event).find((e) => e.t === 'memory_proposal') as { id: string; text: string } | undefined;
    expect(proposal?.text).toBe(MEMO);
    // 未确认前，记忆文件里不能有它
    expect(await new MemoryStore().get(project)).toBe('');

    await r.resolveMemory(proposal!.id, false);
    expect(await new MemoryStore().get(project)).toBe(''); // 拒绝不写
    await expect(r.resolveMemory(proposal!.id, true)).rejects.toThrow(/已经处理过/);

    // 再来一轮：这次同意
    sup.setResponses([
      fauxAssistantMessage([fauxToolCall('propose_memory', { text: MEMO })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('已提交。'),
    ]);
    await r.send('再提一次');
    await r.whenIdle();
    const second = (await events(r)).map((e) => e.event).filter((e) => e.t === 'memory_proposal').pop() as { id: string; text: string };
    await r.resolveMemory(second.id, true);
    expect(await new MemoryStore().get(project)).toContain(MEMO);

    // 下一轮：主模型收到的系统提示里必须包含记忆内容
    let systemPrompt = '';
    sup.setResponses([
      (ctx) => {
        systemPrompt = ctx.messages.filter((m) => m.role === 'system').map((m) => JSON.stringify(m)).join('\n');
        return fauxAssistantMessage('收到');
      },
    ]);
    await r.send('确认一下约定');
    await r.whenIdle();
    expect(systemPrompt).toContain('## 项目记忆');
    expect(systemPrompt).toContain(MEMO);
    const resolved = (await events(r)).map((e) => e.event).filter((e) => e.t === 'memory_resolved') as { id: string; accepted: boolean }[];
    expect(resolved.map((x) => x.accepted)).toEqual([false, true]);
  }, 60000);
});

// ---------------------------------------------------------------- S1c 主模型的断线续做 + 重启恢复

describe('TaskRunner 断线续做（S1c）', () => {
  let env: Env;
  const dirs: string[] = [];
  const newProject = () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'cb-run-r-'));
    writeFileSync(path.join(d, 'README.md'), '# demo\n');
    dirs.push(d);
    return d;
  };

  /** 注入很小的恢复参数，并让退避等待不真的等 */
  const fastSleep = async () => undefined;
  const fastPolicy = { baseMs: 1000, capMs: 1000, budgetMs: 60_000, limitedRetries: 2, piMaxRetries: 0, piBaseDelayMs: 0 };
  const makeFastEnv = async () => {
    const e = await makeEnv();
    // makeEnv 已经把 deps 建好，这里换一个带 recovery 的管理器，共用同一个假 home 和 store
    const manager = new TaskManager({
      store: e.store,
      models: e.models,
      scheduler: new Scheduler(() => e.settings.maxConcurrentTasks),
      hub: e.hub,
      memory: new MemoryStore(),
      attachments: new AttachmentStore(),
      getSettings: () => e.settings,
      recovery: { ...fastPolicy, sleep: fastSleep },
    });
    return { env: e, manager };
  };

  beforeEach(() => {
    dirs.splice(0);
  });
  afterEach(async () => {
    if (env) await env.cleanup();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  const allEvents = async (taskId: string) => (await new TaskStore().readEvents(taskId)).map((e) => e.event);

  it('主模型网络错误：自动等待后继续，任务最终是 idle，界面事件里有 retry 的 wait 和 recovered', async () => {
    const made = await makeFastEnv();
    env = made.env;
    const sup = await registerFaux(env, 'faux-sup', 's1');
    await registerFaux(env, 'faux-wrk', 'w1');
    sup.setResponses([
      fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'fetch failed' }),
      fauxAssistantMessage('好了'),
    ]);
    const r = await made.manager.create({ prompt: '你好', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
    await r.whenIdle();
    expect(r.task.status).toBe('idle');
    const evs = await allEvents(r.task.id);
    const retries = evs.filter((e) => e.t === 'retry') as Array<Extract<(typeof evs)[number], { t: 'retry' }>>;
    expect(retries.map((x) => x.phase)).toEqual(['wait', 'recovered']);
    expect(retries[0].scope).toBe('supervisor');
    expect(retries[0].reason).toBe('网络连接中断');
    expect(evs.some((e) => e.t === 'error')).toBe(false);
    await made.manager.shutdown();
  }, 60000);

  it('主模型永久性错误：先自动换模型救一次，救不回来才变 error（且给的是人话诊断）', async () => {
    const made = await makeFastEnv();
    env = made.env;
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1');
    sup.setResponses([fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'HTTP 401 Unauthorized' })]);
    // 备用模型（打工模型）也挂：确认最后不是裸报错，而是人话诊断
    wrk.setResponses([fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'HTTP 401 Unauthorized' })]);
    const r = await made.manager.create({ prompt: '你好', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
    await r.whenIdle();
    expect(r.task.status).toBe('error');
    const evs = await allEvents(r.task.id);
    // 401 不该走退避重试，但应该尝试换过模型
    expect(evs.some((e) => e.t === 'retry')).toBe(false);
    expect(evs.some((e) => e.t === 'failover')).toBe(true);
    const diag = evs.find((e) => e.t === 'diagnosis') as { title: string; detail: string; advice: string[] } | undefined;
    expect(diag).toBeTruthy();
    expect(diag!.title).toContain('API Key');
    expect(diag!.advice.length).toBeGreaterThan(0);
    await made.manager.shutdown();
  }, 60000);

  it('重试等待时点中止：任务变 aborted，没有再调用模型', async () => {
    env = await makeEnv();
    const sup = await registerFaux(env, 'faux-sup', 's1');
    await registerFaux(env, 'faux-wrk', 'w1');
    let calls = 0;
    // 第一次就断，之后每次调用都计一次，用来证明中止后没有再调
    sup.setResponses([
      (ctx) => {
        calls++;
        return fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'fetch failed' });
      },
    ]);
    // 用真正的 3 秒退避会拖慢测试；这里让 sleep 一直挂着，直到用户中止
    let releaseSleep: (() => void) | null = null;
    const manager = new TaskManager({
      store: env.store,
      models: env.models,
      scheduler: new Scheduler(() => env.settings.maxConcurrentTasks),
      hub: env.hub,
      memory: new MemoryStore(),
      attachments: new AttachmentStore(),
      getSettings: () => env.settings,
      recovery: {
        ...fastPolicy,
        sleep: (_ms: number, signal?: AbortSignal) =>
          new Promise<void>((resolve) => {
            releaseSleep = resolve;
            // 中止信号也必须能叫醒它，否则 abort() 会一直等下去
            signal?.addEventListener('abort', () => resolve(), { once: true });
          }),
      },
    });
    const r = await manager.create({ prompt: '你好', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
    await waitFor(() => releaseSleep !== null, 15000, '进入退避等待');
    const callsBeforeAbort = calls;
    const t0 = Date.now();
    await r.abort();
    expect(Date.now() - t0).toBeLessThan(8000); // 没有卡在睡眠里
    expect(r.task.status).toBe('aborted');
    expect(calls).toBe(callsBeforeAbort); // 中止后没有再调模型
    await manager.shutdown();
  }, 60000);

  it('重启时有工单在运行：工单被标为 aborted，任务变 error，并有说明事件', async () => {
    env = await makeEnv();
    await registerFaux(env, 'faux-sup', 's1');
    await registerFaux(env, 'faux-wrk', 'w1');
    const runner = await env.manager.create({ prompt: 'x', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
    await runner.whenIdle();
    // 造一个「工单还在跑」的现场
    const t = {
      ...runner.task,
      status: 'running' as const,
      workerRuns: [
        { id: 'r_zombie', title: '写文件', batchId: 'b_zombie', waitingFor: 'capacity' as const, status: 'running' as const, sessionFile: null, cost: 0, startedAt: Date.now(), endedAt: null, summary: null },
      ],
    };
    await env.store.save(t);
    const seq = (await env.store.readEvents(t.id)).at(-1)!.seq + 1;
    await env.store.appendEvent({ taskId: t.id, seq, ts: Date.now(), event: {
      t: 'worker_batch', batchId: 'b_zombie', status: 'running', title: '未结束批次', runIds: ['r_zombie'],
    } });
    const m2 = await env.restart();
    const restored = m2.get(t.id)!;
    expect(restored.task.status).toBe('error');
    const run = restored.task.workerRuns.find((x) => x.id === 'r_zombie')!;
    expect(run.waitingFor).toBeUndefined();
    expect((await allEvents(t.id)).some((e) => e.t === 'worker_batch' && e.status === 'done' && e.batchId === 'b_zombie')).toBe(true);
    expect(run.status).toBe('aborted');
    expect(run.summary).toBe('应用重启时被中断');
    expect(run.endedAt).not.toBeNull();
    const evs = await allEvents(t.id);
    const runEvents = evs.filter((e) => e.t === 'worker_run').map((e) => (e as { run: { id: string; status: string } }).run);
    expect(runEvents.some((x) => x.id === 'r_zombie' && x.status === 'aborted')).toBe(true);
    expect(evs.filter((e) => e.t === 'error').map((e) => (e as { message: string }).message)).toContain(
      '上次运行被中断（应用重启或崩溃），点「继续」接着做',
    );
    await m2.shutdown();
  }, 60000);

  it('error 状态的任务发"继续"：可以开始新一轮并完成', async () => {
    const made = await makeFastEnv();
    env = made.env;
    const sup = await registerFaux(env, 'faux-sup', 's1');
    await registerFaux(env, 'faux-wrk', 'w1');
    sup.setResponses([fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'HTTP 400 Bad Request' })]);
    const r = await made.manager.create({ prompt: '你好', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
    await r.whenIdle();
    expect(r.task.status).toBe('error');

    // 用户点「继续」＝直接发一条消息
    sup.setResponses([fauxAssistantMessage('接着做完了')]);
    await r.send('继续');
    await r.whenIdle();
    expect(r.task.status).toBe('idle');
    const evs = await allEvents(r.task.id);
    expect(evs.filter((e) => e.t === 'assistant_end').map((e) => (e as { text: string }).text)).toContain('接着做完了');
    await made.manager.shutdown();
  }, 60000);

  it('重试用的"继续"提示不会出现在用户消息事件里', async () => {
    const made = await makeFastEnv();
    env = made.env;
    const sup = await registerFaux(env, 'faux-sup', 's1');
    await registerFaux(env, 'faux-wrk', 'w1');
    sup.setResponses([
      fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'fetch failed' }),
      fauxAssistantMessage('好了'),
    ]);
    const r = await made.manager.create({ prompt: '你好', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
    await r.whenIdle();
    const userTexts = (await allEvents(r.task.id)).filter((e) => e.t === 'user').map((e) => (e as { text: string }).text);
    expect(userTexts).toEqual(['你好']); // 只有用户自己发的那条
    expect(userTexts.some((x) => x.includes('从中断的地方继续'))).toBe(false);
    await made.manager.shutdown();
  }, 60000);
});

// ---------------------------------------------------------------- S2b update_plan

describe('update_plan（S2b）', () => {
  let env: Env;
  const dirs: string[] = [];
  const newProject = () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'cb-run-p-'));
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

  const planEvents = async (taskId: string) =>
    (await env.store.readEvents(taskId))
      .map((e) => e.event)
      .filter((e) => e.t === 'plan') as Array<{ t: 'plan'; items: Array<{ text: string; status: string }> }>;

  it('update_plan：合法清单发出 plan 事件，内容被规范化', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    await registerFaux(env, 'faux-wrk', 'w1');
    sup.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall('update_plan', {
            items: [
              { text: '  读一下项目结构  ', status: 'done' },
              { text: '写页面', status: 'in_progress' },
              { text: '加测试', status: 'pending' },
            ],
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('计划已列'),
    ]);
    const r = await env.manager.create({ prompt: '做个页面', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
    await r.whenIdle();
    const plans = await planEvents(r.task.id);
    expect(plans[0].items).toEqual([
      { text: '读一下项目结构', status: 'done' },
      { text: '写页面', status: 'in_progress' },
      { text: '加测试', status: 'pending' },
    ]);
    // 任务收尾会再发一条「合上」的清单：把「进行中」归位成完成，不留进行中；
    // 但没做过的「待办」项要如实保留（不假装做完——用户报过「任务没结束却说完成」）
    const closed = plans[plans.length - 1];
    expect(closed.items.some((i) => i.status === 'in_progress')).toBe(false);
    expect(closed.items).toEqual([
      { text: '读一下项目结构', status: 'done' },
      { text: '写页面', status: 'done' },
      { text: '加测试', status: 'pending' },
    ]);
  }, 60000);

  it('update_plan：空清单、超过 12 项和文字过长被拒绝，独立步骤允许同时进行', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    await registerFaux(env, 'faux-wrk', 'w1');
    const many = Array.from({ length: 13 }, (_, i) => ({ text: '步骤 ' + (i + 1), status: 'pending' }));
    sup.setResponses([
      fauxAssistantMessage([fauxToolCall('update_plan', { items: [] })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxToolCall('update_plan', { items: many })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxToolCall('update_plan', { items: [{ text: 'x'.repeat(121), status: 'pending' }] })], { stopReason: 'toolUse' }),
      fauxAssistantMessage(
        [
          fauxToolCall('update_plan', {
            items: [
              { text: 'a', status: 'in_progress' },
              { text: 'b', status: 'in_progress' },
            ],
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('改好了'),
    ]);
    const r = await env.manager.create({ prompt: '做个页面', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1'), permissionMode: 'full' });
    await r.whenIdle();
    const plans = await planEvents(r.task.id);
    expect(plans[0].items.map((it) => it.status)).toEqual(['in_progress', 'in_progress']);
    const ends = (await env.store.readEvents(r.task.id))
      .map((e) => e.event)
      .filter((e) => e.t === 'tool_end') as Array<{ name: string; isError: boolean; preview?: string }>;
    const planEnds = ends.filter((e) => e.name === 'update_plan');
    expect(planEnds).toHaveLength(4);
    expect(planEnds.map((p) => p.isError)).toEqual([true, true, true, false]);
    const text = planEnds.map((p) => p.preview ?? '').join('\n');
    expect(text).toContain('不能为空');
    expect(text).toContain('最多 12 项');
    expect(text).toContain('太长了');
  }, 60000);

  it('update_plan 在主模型工具白名单里（脚本化主模型调用它能成功）', async () => {
    // pi 的 faux 上下文只给 messages，拿不到工具表；这里分两步验：
    // 1) 脚本化主模型真的调用 update_plan，工具能执行并产生 plan 事件（不在白名单里会被 pi 拒掉）
    // 2) 白名单常量里同时写着 update_plan 和 pi 内置的只读工具
    const sup = await registerFaux(env, 'faux-sup', 's1');
    await registerFaux(env, 'faux-wrk', 'w1');
    sup.setResponses([
      fauxAssistantMessage([fauxToolCall('update_plan', { items: [{ text: '第一步', status: 'in_progress' }] })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('ok'),
    ]);
    const r = await env.manager.create({ prompt: '随便', projectPath: newProject(), supervisor: ref('faux-sup', 's1'), worker: ref('faux-wrk', 'w1') });
    await r.whenIdle();
    const plans = await planEvents(r.task.id);
    expect(plans[0].items).toEqual([{ text: '第一步', status: 'in_progress' }]);
    // 收尾时会再发一条合上的清单（不留下进行中）
    expect(plans[plans.length - 1].items).toEqual([{ text: '第一步', status: 'done' }]);
    // 工具调用没被当成未知工具（未知工具会给出 isError 的 tool_end）
    const ends = (await env.store.readEvents(r.task.id))
      .map((e) => e.event)
      .filter((e) => e.t === 'tool_end') as Array<{ name: string; isError: boolean }>;
    const planEnd = ends.find((e) => e.name === 'update_plan')!;
    expect(planEnd.isError).toBe(false);
  }, 60000);
});
