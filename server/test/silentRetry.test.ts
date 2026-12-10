/**
 * 模型静默 → 先诊断 → 同一个会话里自动重发。
 *
 * 用户原话：「模型很久没动静，不要超时就直接判失败、让班头从头再来。先弄清为什么断了，
 * 知道原因再重发几次；连着好几次都不行才算真失败。」
 *
 * 这里测的是程序强制的行为，不靠模型自觉：
 * - 没有工具在跑却超过 afterMs 没动静 → 掐掉当前请求，诊断后重发；
 * - 连不上模型服务 → 先等网络（这段时间不算失败次数），上限到了才算 1 次；
 * - 连续失败到上限（默认 5）→ 按「模型服务的问题」收尾，明确告诉班头别拆单重写；
 * - 用户中止和自动重发要分得清；有长命令在跑时不算静默。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import type { FauxResponseStep } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TaskRunner } from '../src/engine/taskRunner.js';
import { makeDispatchWorker } from '../src/engine/dispatchWorker.js';
import type { PiSession } from '../src/engine/pi.js';
import type { ModelRef, StoredEvent, UiEvent, WorkerRun } from '../src/types.js';
import { makeEnv, registerFaux, waitFor } from './engineEnv.js';
import type { Env } from './engineEnv.js';

type Faux = Awaited<ReturnType<typeof registerFaux>>;
const ref = (provider: string, modelId: string): ModelRef => ({ provider, modelId, thinkingLevel: 'off' });

/** 一条「挂住」的回复：只有请求被中止时才结束，模拟上游静默（既没输出也没报错） */
const HANG = (): FauxResponseStep => (_ctx, opts) =>
  new Promise((resolve) => {
    const finish = () => resolve(fauxAssistantMessage('', { stopReason: 'aborted', errorMessage: 'Request was aborted' }));
    if (opts?.signal?.aborted) finish();
    else opts?.signal?.addEventListener('abort', finish, { once: true });
  });

/** 跑得比静默阈值（300ms）还久的一条命令：验证「有工具在跑时不算静默」 */
const SLOW_CMD = `node -e "setTimeout(()=>{},1500)"`;

/** 合格工单：现场情报 + 施工方案 + 可执行验收，否则会被 validateWorkOrder 打回 */
const dispatchCall = () =>
  fauxToolCall('dispatch_worker', {
    title: '静默重发验证',
    instructions: '在项目根目录创建 note.txt，写入一行 ok。只改这一个文件，不要动别的文件。',
    files: ['note.txt'],
    acceptance: 'cat note.txt 输出 ok，且文件里没有别的行',
    plan: ['在项目根目录新建 note.txt', '把一行 ok 写进去并保存'],
    evidence: '已用 ls 确认项目根目录当前没有 note.txt；这是本轮唯一要新增的文件。',
  });

const retriesOf = (events: StoredEvent[]) =>
  events
    .map((e) => e.event)
    .filter((e): e is Extract<UiEvent, { t: 'retry' }> => e.t === 'retry' && e.scope === 'worker');

describe('模型静默：先诊断再自动重发', () => {
  let env: Env;
  const dirs: string[] = [];
  const servers: Array<() => Promise<void>> = [];
  const savedEnv: Record<string, string | undefined> = {};

  const newProject = () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'cb-silent-'));
    writeFileSync(path.join(d, 'README.md'), '# demo\n');
    dirs.push(d);
    return d;
  };

  beforeEach(async () => {
    // 测试里把静默阈值和巡检间隔压到毫秒级，免得白等
    savedEnv.CODINGBOT_SILENT_RETRY_MS = process.env.CODINGBOT_SILENT_RETRY_MS;
    savedEnv.CODINGBOT_GUARD_TICK_MS = process.env.CODINGBOT_GUARD_TICK_MS;
    process.env.CODINGBOT_SILENT_RETRY_MS = '300';
    process.env.CODINGBOT_GUARD_TICK_MS = '50';
    env = await makeEnv({ proxy: { mode: 'none', url: null } });
  });

  afterEach(async () => {
    await env.cleanup();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    for (const close of servers.splice(0)) await close();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  /** 起一个只会回 404 的本地服务：诊断只要拿到 HTTP 状态码就算「网络通」 */
  async function probeServer(): Promise<string> {
    const srv = createServer((_req, res) => {
      res.statusCode = 404;
      res.end('no');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    servers.push(() => new Promise<void>((r) => srv.close(() => r())));
    const { port } = srv.address() as AddressInfo;
    return `http://127.0.0.1:${port}/`;
  }

  /** 把工人模型的「服务地址」指到本地诊断服务：诊断才会返回「能连通」 */
  const pointWorkerAt = (url: string) => {
    const m = env.models.getModel({ provider: 'faux-wrk', modelId: 'w1' }) as { baseUrl?: string } | undefined;
    if (m) m.baseUrl = url;
  };

  async function startTask(): Promise<TaskRunner> {
    return env.manager.create({
      prompt: '按工单做一件事',
      projectPath: newProject(),
      supervisor: ref('faux-sup', 's1'),
      worker: ref('faux-wrk', 'w1'),
      // 命令类工具在 auto-edit 下要审批，测试里直接给完全访问
      permissionMode: 'full',
    });
  }

  const supervisorScript = (sup: Faux) =>
    sup.setResponses([
      fauxAssistantMessage([dispatchCall()], { stopReason: 'toolUse' }),
      fauxAssistantMessage('工单做完了，收工。'),
    ]);

  it('请求挂住 → 诊断后同一个工单里重发，第二次正常汇报，工单完成', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1');
    pointWorkerAt(await probeServer());
    wrk.setResponses([HANG(), fauxAssistantMessage('## 汇报\n- 状态：完成，已创建 note.txt')]);
    supervisorScript(sup);

    const runner = await startTask();
    await waitFor(() => runner.task.workerRuns[0]?.status === 'done', 30000, '工单完成');
    await runner.whenIdle();

    expect(runner.task.workerRuns).toHaveLength(1);
    expect(runner.task.workerRuns[0].status).toBe('done');
    const retries = retriesOf(await env.store.readEvents(runner.task.id));
    const wait = retries.find((r) => r.phase === 'wait');
    expect(wait?.reason).toContain('重发');
    expect(wait?.detail).toContain('诊断');
    expect(retries.some((r) => r.phase === 'recovered' && r.reason === '已恢复')).toBe(true);
  });

  it('工人正在跑长命令时不算静默：不重发', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1');
    pointWorkerAt(await probeServer());
    wrk.setResponses([
      fauxAssistantMessage([fauxToolCall('bash', { command: SLOW_CMD })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('## 汇报\n- 状态：完成'),
    ]);
    supervisorScript(sup);

    const runner = await startTask();
    await waitFor(() => runner.task.workerRuns[0]?.status === 'done', 30000, '工单完成');
    await runner.whenIdle();

    expect(runner.task.workerRuns[0].status).toBe('done');
    const events = (await env.store.readEvents(runner.task.id)).map((e) => e.event);
    // 确认那条慢命令真的跑完了：只有在「有工具在跑」的状态下不重发，才说明这条用例有意义
    const bash = events.find((e): e is Extract<UiEvent, { t: 'tool_end' }> => e.t === 'tool_end' && e.name === 'bash');
    expect(bash?.isError).toBe(false);
    expect(bash?.durationMs ?? 0).toBeGreaterThan(1000);
    const retries = retriesOf(await env.store.readEvents(runner.task.id));
    expect(retries.some((r) => r.reason.includes('重发'))).toBe(false);
  });

  it('请求挂住期间用户中止：工单记中止，不重发', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1');
    pointWorkerAt(await probeServer());
    wrk.setResponses([HANG(), fauxAssistantMessage('中止后不该走到这里')]);
    supervisorScript(sup);

    const runner = await startTask();
    await waitFor(() => runner.task.workerRuns[0]?.status === 'running', 15000, '工单开跑');
    // 还不到静默阈值（300ms）就中止：这是用户叫停，不是自动重发
    await new Promise((r) => setTimeout(r, 100));
    await runner.abort();
    await runner.whenIdle();

    expect(runner.task.workerRuns[0].status).toBe('aborted');
    const retries = retriesOf(await env.store.readEvents(runner.task.id));
    expect(retries.some((r) => r.reason.includes('重发'))).toBe(false);
  });

  it('每个请求都挂住：连续 5 次后按模型服务问题收尾，明确不要拆单', async () => {
    const sup = await registerFaux(env, 'faux-sup', 's1');
    const wrk = await registerFaux(env, 'faux-wrk', 'w1');
    pointWorkerAt(await probeServer());
    wrk.setResponses([HANG(), HANG(), HANG(), HANG(), HANG(), HANG(), HANG()]);
    supervisorScript(sup);

    const runner = await startTask();
    await waitFor(() => runner.task.workerRuns[0]?.status === 'error', 30000, '工单按连续失败收尾');
    await runner.whenIdle();

    const run = runner.task.workerRuns[0];
    expect(run.status).toBe('error');
    expect(run.summary).toContain('连续');
    expect(run.summary).toContain('不要拆单');
    const retries = retriesOf(await env.store.readEvents(runner.task.id));
    // 第 1~4 次重发各发一条 wait；第 5 次到上限直接收尾，不再发
    expect(retries.filter((r) => r.phase === 'wait' && r.reason.includes('自动重发'))).toHaveLength(4);
  });

  // ---------------------------------------------------------------- 单元层：等待网络不算失败次数

  type Step = 'hang' | 'ok';

  /** 可脚本化的假打工会话：'hang' 一直卡到被 abort，'ok' 正常输出一条汇报 */
  function silentWorker(script: Step[]) {
    let call = 0;
    let pending: (() => void) | null = null;
    const prompts: number[] = [];
    const messages: Array<{ role: string; stopReason?: string; errorMessage?: string }> = [{ role: 'user' }];
    const listeners = new Set<(e: unknown) => void>();
    const emit = (e: unknown) => {
      for (const fn of [...listeners]) fn(e);
    };
    const session = {
      sessionFile: 'fake.jsonl',
      isStreaming: false,
      get messages() {
        return messages;
      },
      subscribe: (fn: (e: unknown) => void) => {
        listeners.add(fn);
        return () => {
          listeners.delete(fn);
        };
      },
      prompt: async () => {
        const step = script[Math.min(call, script.length - 1)];
        call++;
        prompts.push(call);
        if (step === 'ok') {
          emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '## 汇报\n- 状态：完成' } });
          messages.push({ role: 'assistant', stopReason: 'stop' });
          return;
        }
        // 挂住：只有被掐断时才结束
        await new Promise<void>((resolve) => {
          pending = resolve;
        });
        pending = null;
        messages.push({ role: 'assistant', stopReason: 'aborted' });
      },
      getLastAssistantText: () => '## 汇报\n- 状态：完成',
      abort: async () => {
        pending?.();
      },
      dispose: () => undefined,
    };
    return { session: session as unknown as PiSession, prompts };
  }

  it('探测到连不上时先等网络：这段等待不算连续失败次数', async () => {
    const fake = silentWorker(['hang', 'ok']);
    const events: UiEvent[] = [];
    const runs: WorkerRun[] = [];
    let probes = 0;
    // max 故意设成 2：如果「等网络」也算失败，两次轮询就会超限，工单会被判失败
    const tool = makeDispatchWorker({
      createWorkerSession: async () => fake.session,
      onRunUpdate: (r) => runs.push(r),
      onEvent: (e) => events.push(e),
      addWorkerCost: () => undefined,
      guard: { tickMs: 20 },
      silentRetry: { afterMs: 120, max: 2, netPollMs: 40, netCapMs: 10_000 },
      probe: async () => {
        probes += 1;
        // 第一次诊断：连不上；之后：网络恢复、能连通
        return probes === 1 ? { reachable: false, reason: '连接被拒绝' } : { reachable: true, reason: 'HTTP 200，5ms' };
      },
    });
    const r = await tool.execute('id', unitOrder() as never, undefined, undefined, undefined as never);
    expect((r as { isError?: boolean }).isError).toBeFalsy();
    expect(runs[runs.length - 1].status).toBe('done');

    const retries = events.filter((e): e is Extract<UiEvent, { t: 'retry' }> => e.t === 'retry');
    const netWait = retries.find((e) => e.phase === 'wait' && e.reason.includes('连不上模型服务'));
    expect(netWait?.detail).toContain('连接被拒绝');
    // 等到网络恢复后才重发：第 1/2 次，没被等待拉满
    expect(retries.some((e) => e.phase === 'wait' && e.reason.includes('自动重发 第 1/2 次'))).toBe(true);
    expect(fake.prompts).toEqual([1, 2]);
    expect(retries.some((e) => e.phase === 'recovered')).toBe(true);
  });
});

/** 单元层用的合格工单（和 dispatch.test.ts 同形） */
function unitOrder() {
  return {
    title: '写 hello',
    instructions: '在项目根目录创建 hello.txt，写入一行 hello（纯文本，不要多余内容）。',
    files: ['hello.txt'],
    acceptance: 'cat hello.txt 输出 hello，且文件里没有别的行',
    plan: ['在项目根目录创建 hello.txt', '写入一行 hello 并保存'],
    evidence: '已用 ls 确认项目根目录当前没有 hello.txt；用户要求新增一个只含 hello 的文本文件。',
  };
}
