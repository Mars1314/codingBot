import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { createAgentSession, SessionManager } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeDispatchWorker } from '../src/engine/dispatchWorker.js';
import { makeLoader, makeSettingsManager, toolPreview } from '../src/engine/pi.js';
import type { RecoveryPolicy } from '../src/engine/resilience.js';
import { paths } from '../src/paths.js';
import type { UiEvent, WorkerRun } from '../src/types.js';
import { makeEnv, registerFaux, waitFor } from './engineEnv.js';
import type { PiSession } from '../src/engine/pi.js';
import type { Env } from './engineEnv.js';

// 一张「合格」的工单：现场情报 + 施工方案 + 可执行验收都在。含糊工单会被 validateWorkOrder 打回，见文末用例。
const order = {
  title: '写 hello',
  instructions: '在项目根目录创建 hello.txt，写入一行 hello（纯文本，不要多余内容）。',
  files: ['hello.txt'],
  acceptance: 'cat hello.txt 输出 hello，且文件里没有别的行',
  plan: ['在项目根目录创建 hello.txt', '写入一行 hello 并保存'],
  evidence: '已用 ls 确认项目根目录当前没有 hello.txt；用户要求新增一个只含 hello 的文本文件。',
};

describe('dispatch_worker（2.5）', () => {
  let env: Env;
  let work: string;
  beforeEach(async () => {
    env = await makeEnv();
    work = mkdtempSync(path.join(os.tmpdir(), 'cb-dispatch-'));
  });
  afterEach(async () => {
    await env.cleanup();
    rmSync(work, { recursive: true, force: true });
  });

  async function newWorker(model: ReturnType<Env['models']['getModel']>) {
    const sm = makeSettingsManager();
    const { session } = await createAgentSession({
      cwd: work,
      agentDir: paths.piAgentDir(),
      modelRuntime: env.models.runtime,
      model,
      thinkingLevel: 'off',
      tools: ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'],
      resourceLoader: await makeLoader(work, sm, 'ROLE: worker'),
      settingsManager: sm,
      sessionManager: SessionManager.inMemory(work),
    });
    return session;
  }

  const exec = (tool: ReturnType<typeof makeDispatchWorker>, signal?: AbortSignal) =>
    tool.execute('id', order as never, signal, undefined, undefined as never);
  const textOf = (r: Awaited<ReturnType<typeof exec>>) => (r.content[0] as { text: string }).text;

  it('超过次数上限：返回 isError，且不会创建打工会话', async () => {
    let created = 0;
    const tool = makeDispatchWorker({
      runCount: () => 3,
      maxRuns: () => 3,
      createWorkerSession: async () => {
        created++;
        throw new Error('不应被调用');
      },
      onRunUpdate: () => undefined,
      onEvent: () => undefined,
      addWorkerCost: () => undefined,
    });
    const r = await exec(tool);
    expect((r as { isError?: boolean }).isError).toBe(true);
    expect(textOf(r)).toContain('最大派工次数');
    expect(created).toBe(0);
  });

  it('正常派工：打工写文件，返回汇报，run 状态走完，费用累计', async () => {
    const wrk = await registerFaux(env, 'faux-wrk', 'w1');
    wrk.setResponses([
      fauxAssistantMessage([fauxToolCall('write', { path: 'hello.txt', content: 'hi\n' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('## 汇报\n- 状态：完成'),
    ]);
    const runs: WorkerRun[] = [];
    const events: UiEvent[] = [];
    let cost = 0;
    const holder: { s: unknown } = { s: null };
    const tool = makeDispatchWorker({
      runCount: () => 0,
      maxRuns: () => 5,
      createWorkerSession: () => newWorker(wrk.getModel() as never),
      onRunUpdate: (r) => runs.push(r),
      onEvent: (e) => events.push(e),
      addWorkerCost: (u) => (cost += u),
      onWorkerSession: (s) => (holder.s = s),
    });
    const r = await exec(tool);
    expect((r as { isError?: boolean }).isError).toBeFalsy();
    expect(textOf(r)).toContain('## 汇报');
    expect(readFileSync(path.join(work, 'hello.txt'), 'utf8')).toBe('hi\n');
    expect(runs[0].status).toBe('running');
    const last = runs[runs.length - 1];
    expect(last.status).toBe('done');
    expect(last.endedAt).not.toBeNull();
    expect(last.summary).toContain('汇报');
    expect(cost).toBe(0); // faux 模型不产生费用；费用累计见下一个测试
    expect(new Set(runs.map((x) => x.id)).size).toBe(1);
    expect(events.map((e) => e.t)).toEqual(expect.arrayContaining(['tool_start', 'tool_end', 'assistant_end']));
    expect(events.every((e) => !('runId' in e) || e.runId === last.id)).toBe(true);
    expect(holder.s).toBeNull(); // 结束后已通知清空
  });

  it('abort 信号：run 记为 aborted，打工会话停止流式输出', async () => {
    const wrk = await registerFaux(env, 'faux-slow', 's1', { tokensPerSecond: 3 });
    wrk.setResponses([fauxAssistantMessage('这是一段很长的回复，'.repeat(30))]);
    let worker: Awaited<ReturnType<typeof newWorker>> | null = null;
    const runs: WorkerRun[] = [];
    const tool = makeDispatchWorker({
      runCount: () => 0,
      maxRuns: () => 5,
      createWorkerSession: async () => (worker = await newWorker(wrk.getModel() as never)),
      onRunUpdate: (r) => runs.push(r),
      onEvent: () => undefined,
      addWorkerCost: () => undefined,
    });
    const ac = new AbortController();
    const p = exec(tool, ac.signal);
    await waitFor(() => worker !== null && worker.isStreaming, 10000, '打工会话开始流式输出');
    const t0 = Date.now();
    ac.abort();
    const r = await p;
    expect(Date.now() - t0).toBeLessThan(8000);
    expect((r as { isError?: boolean }).isError).toBe(true);
    expect(textOf(r)).toContain('中止');
    expect(runs[runs.length - 1].status).toBe('aborted');
    expect(worker!.isStreaming).toBe(false);
  });

  it('费用：每条 assistant 消息的 usage.cost.total 累计到 run 和任务（用假的打工会话注入）', async () => {
    type Listener = (e: unknown) => void;
    let listener: Listener | null = null;
    const fake = {
      sessionFile: 'fake.jsonl',
      isStreaming: false,
      messages: [{ role: 'assistant', stopReason: 'stop' }],
      subscribe: (fn: Listener) => {
        listener = fn;
        return () => {
          listener = null;
        };
      },
      prompt: async () => {
        for (const total of [0.002, 0.001, 0]) {
          listener?.({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'x' }], usage: { cost: { total } } } });
        }
      },
      getLastAssistantText: () => '## 汇报 ok',
      abort: async () => undefined,
      dispose: () => undefined,
    } as unknown as PiSession;
    const runs: WorkerRun[] = [];
    let cost = 0;
    const tool = makeDispatchWorker({
      runCount: () => 0,
      maxRuns: () => 5,
      createWorkerSession: async () => fake,
      onRunUpdate: (r) => runs.push(r),
      onEvent: () => undefined,
      addWorkerCost: (u) => (cost += u),
    });
    await exec(tool);
    expect(cost).toBeCloseTo(0.003, 6);
    expect(runs[runs.length - 1].cost).toBeCloseTo(0.003, 6);
    expect(runs[runs.length - 1].sessionFile).toBe('fake.jsonl');
  });

  it('创建打工会话失败：返回 isError，run 记为 error', async () => {
    const runs: WorkerRun[] = [];
    const tool = makeDispatchWorker({
      runCount: () => 0,
      maxRuns: () => 5,
      createWorkerSession: async () => {
        throw new Error('打工模型：还没有配置密钥');
      },
      onRunUpdate: (r) => runs.push(r),
      onEvent: () => undefined,
      addWorkerCost: () => undefined,
    });
    const r = await exec(tool);
    expect((r as { isError?: boolean }).isError).toBe(true);
    expect(textOf(r)).toContain('还没有配置密钥');
    expect(runs[runs.length - 1].status).toBe('error');
    expect(existsSync(path.join(work, 'hello.txt'))).toBe(false);
  });
});

// ---------------------------------------------------------------- S1b 断线续做

type Step = 'ok' | 'net' | 'limited' | '401';

/**
 * 可脚本化的假打工会话：每次 prompt 按脚本产出一条结果，并同步更新 messages，
 * 让 lastAssistantError / progressMark 读到真实的会话状态。
 */
function scriptedWorker(script: Step[]) {
  let call = 0;
  const prompts: number[] = [];
  const messages: Array<{ role: string; stopReason?: string; errorMessage?: string }> = [{ role: 'user' }];
  const session = {
    sessionFile: 'fake.jsonl',
    isStreaming: false,
    get messages() {
      return messages;
    },
    subscribe: () => () => undefined,
    prompt: async () => {
      const step = script[Math.min(call, script.length - 1)];
      call++;
      prompts.push(call);
      if (step === 'ok') {
        messages.push({ role: 'toolResult' });
        messages.push({ role: 'assistant', stopReason: 'stop' });
      } else if (step === 'limited') {
        messages.push({ role: 'assistant', stopReason: 'error', errorMessage: 'Upstream returned no displayable answer' });
      } else if (step === '401') {
        messages.push({ role: 'assistant', stopReason: 'error', errorMessage: 'HTTP 401 Unauthorized' });
      } else {
        messages.push({ role: 'assistant', stopReason: 'error', errorMessage: 'fetch failed' });
      }
    },
    getLastAssistantText: () => '## 汇报\n- 状态：完成',
    abort: async () => undefined,
    dispose: () => undefined,
  };
  return { session: session as unknown as PiSession, prompts };
}

describe('dispatch_worker 断线续做（S1b）', () => {
  let env: Env;
  let work: string;
  beforeEach(async () => {
    env = await makeEnv();
    work = mkdtempSync(path.join(os.tmpdir(), 'cb-dispatch-r-'));
  });
  afterEach(async () => {
    await env.cleanup();
    rmSync(work, { recursive: true, force: true });
  });

  const execTool = (tool: ReturnType<typeof makeDispatchWorker>, signal?: AbortSignal) =>
    tool.execute('id', order as never, signal, undefined, undefined as never);
  const textOf = (r: Awaited<ReturnType<typeof execTool>>) => (r.content[0] as { text: string }).text;

  const fastPolicy: Partial<RecoveryPolicy> = { baseMs: 1000, capMs: 1000, budgetMs: 60_000, limitedRetries: 2 };
  /** 什么都不用真等 */
  const noSleep = async () => undefined;

  it('打工会话遇到网络错误：等待后在同一个会话里继续，最终成功，主模型收到的是正常汇报，只创建了一个打工会话', async () => {
    const fake = scriptedWorker(['net', 'net', 'ok']);
    let created = 0;
    const runs: WorkerRun[] = [];
    const tool = makeDispatchWorker({
      runCount: () => 0,
      maxRuns: () => 5,
      createWorkerSession: async () => {
        created++;
        return fake.session;
      },
      onRunUpdate: (r) => runs.push(r),
      onEvent: () => undefined,
      addWorkerCost: () => undefined,
      recovery: { policy: fastPolicy, sleep: noSleep },
    });
    const r = await execTool(tool);
    expect((r as { isError?: boolean }).isError).toBeFalsy();
    expect(textOf(r)).toContain('## 汇报');
    expect(created).toBe(1); // 在同一个会话里续做，没有重新派工
    expect(fake.prompts).toEqual([1, 2, 3]);
    expect(runs[runs.length - 1].status).toBe('done');
  });

  it('暂时性错误持续超过预算：run 记为 error，返回给主模型的文字说明是模型调用问题', async () => {
    const fake = scriptedWorker(['net']);
    const runs: WorkerRun[] = [];
    const tool = makeDispatchWorker({
      runCount: () => 0,
      maxRuns: () => 5,
      createWorkerSession: async () => fake.session,
      onRunUpdate: (r) => runs.push(r),
      onEvent: () => undefined,
      addWorkerCost: () => undefined,
      recovery: { policy: { baseMs: 1000, capMs: 1000, budgetMs: 2500, limitedRetries: 2 }, sleep: noSleep },
    });
    const r = await execTool(tool);
    expect((r as { isError?: boolean }).isError).toBe(true);
    expect(textOf(r)).toContain('不是工单本身的问题');
    expect(runs[runs.length - 1].status).toBe('error');
    expect(runs[runs.length - 1].summary).toContain('fetch failed');
  });

  it('永久性错误（401）：不重试，立即失败', async () => {
    const fake = scriptedWorker(['401']);
    const runs: WorkerRun[] = [];
    const events: UiEvent[] = [];
    const tool = makeDispatchWorker({
      runCount: () => 0,
      maxRuns: () => 5,
      createWorkerSession: async () => fake.session,
      onRunUpdate: (r) => runs.push(r),
      onEvent: (e) => events.push(e),
      addWorkerCost: () => undefined,
      recovery: { policy: fastPolicy, sleep: noSleep },
    });
    const r = await execTool(tool);
    expect((r as { isError?: boolean }).isError).toBe(true);
    expect(fake.prompts).toEqual([1]); // 只试了一次
    expect(events.some((e) => e.t === 'retry')).toBe(false);
    expect(runs[runs.length - 1].summary).toContain('401');
  });

  it('等待重试期间用户中止：run 记为 aborted，不再继续', async () => {
    const fake = scriptedWorker(['net']);
    const ac = new AbortController();
    const runs: WorkerRun[] = [];
    const tool = makeDispatchWorker({
      runCount: () => 0,
      maxRuns: () => 5,
      createWorkerSession: async () => fake.session,
      onRunUpdate: (r) => runs.push(r),
      onEvent: () => undefined,
      addWorkerCost: () => undefined,
      recovery: {
        policy: fastPolicy,
        sleep: async () => {
          ac.abort(); // 模拟用户在等待倒计时里点了中止
        },
      },
    });
    const r = await execTool(tool, ac.signal);
    expect((r as { isError?: boolean }).isError).toBe(true);
    expect(textOf(r)).toContain('中止');
    expect(fake.prompts).toEqual([1]); // 没有发出 resume
    expect(runs[runs.length - 1].status).toBe('aborted');
  });

  it('重试事件：先 wait 后 recovered，且只发一次 recovered', async () => {
    const fake = scriptedWorker(['net', 'ok']);
    const events: UiEvent[] = [];
    const tool = makeDispatchWorker({
      runCount: () => 0,
      maxRuns: () => 5,
      createWorkerSession: async () => fake.session,
      onRunUpdate: () => undefined,
      onEvent: (e) => events.push(e),
      addWorkerCost: () => undefined,
      recovery: { policy: fastPolicy, sleep: noSleep, now: () => 5_000 },
    });
    await execTool(tool);
    const retries = events.filter((e) => e.t === 'retry') as Array<Extract<UiEvent, { t: 'retry' }>>;
    expect(retries.map((r) => r.phase)).toEqual(['wait', 'recovered']);
    expect(retries[0].retryAt).toBe(6_000);
    expect(retries[0].reason).toBe('网络连接中断');
    expect(retries.every((r) => r.scope === 'worker')).toBe(true);
    expect(retries.filter((r) => r.phase === 'recovered')).toHaveLength(1);
  });

  it('有限重试（no displayable answer）：最多再试 2 次，错误文字里带输出上限的建议', async () => {
    const fake = scriptedWorker(['limited']);
    const tool = makeDispatchWorker({
      runCount: () => 0,
      maxRuns: () => 5,
      createWorkerSession: async () => fake.session,
      onRunUpdate: () => undefined,
      onEvent: () => undefined,
      addWorkerCost: () => undefined,
      recovery: { policy: fastPolicy, sleep: noSleep },
    });
    const r = await execTool(tool);
    expect((r as { isError?: boolean }).isError).toBe(true);
    expect(fake.prompts).toEqual([1, 2, 3]); // 首次 + 2 次重试
    expect(textOf(r)).toContain('最大输出');
  });
});

// ---------------------------------------------------------------- S2a 工具结果摘要和耗时

describe('toolPreview（S2a）', () => {
  const out = (text: string) => ({ content: [{ type: 'text', text }], details: {} });

  it('bash 取末尾，read 取开头，超长有省略号', () => {
    const head = 'A'.repeat(400);
    const tail = 'B'.repeat(400);
    const long = `${head}END-MARK`;
    // bash：结尾是结论（退出码、报错），要能看到 END-MARK
    const bash = toolPreview('bash', out(long));
    expect(bash).toContain('END-MARK');
    expect(bash!.startsWith('…')).toBe(true);
    expect(bash!.length).toBe(301); // 300 字符 + 一个省略号
    // read：开头是文件头和 import，要能看到开头
    const read = toolPreview('read', out(long));
    expect(read!.startsWith('AAA')).toBe(true);
    expect(read!.endsWith('…')).toBe(true);
    expect(read).not.toContain('END-MARK');
    // 短内容原样返回，不加省略号
    expect(toolPreview('bash', out('ok'))).toBe('ok');
    const short = 'B'.repeat(200);
    expect(toolPreview('read', out(short))).toBe(short);
  });

  it('没有文字结果时不带 preview', () => {
    expect(toolPreview('read', { content: [{ type: 'image', data: 'xx', mimeType: 'image/png' }], details: {} })).toBeUndefined();
    expect(toolPreview('read', { content: [], details: {} })).toBeUndefined();
    expect(toolPreview('read', { content: [{ type: 'text', text: '   ' }], details: {} })).toBeUndefined();
    expect(toolPreview('read', undefined)).toBeUndefined();
    expect(toolPreview('read', {})).toBeUndefined();
  });

  it('多段文字按行拼接', () => {
    const r = { content: [{ type: 'text', text: 'line1' }, { type: 'image' }, { type: 'text', text: 'line2' }] };
    expect(toolPreview('grep', r)).toBe('line1\nline2');
  });
});

describe('tool_end 事件带 durationMs 和 preview（S2a）', () => {
  it('打工模型：tool_end 里有耗时和结果摘要', async () => {
    // 造一个假会话，触发一条 tool_execution_end
    let listener: ((e: unknown) => void) | null = null;
    const fake = {
      sessionFile: 'x.jsonl',
      isStreaming: false,
      messages: [{ role: 'user' }, { role: 'assistant', stopReason: 'stop' }],
      subscribe: (fn: (e: unknown) => void) => {
        listener = fn;
        return () => {
          listener = null;
        };
      },
      prompt: async () => {
        listener?.({
          type: 'tool_execution_end',
          toolCallId: 't1',
          toolName: 'bash',
          result: { content: [{ type: 'text', text: 'exit 0' }] },
          isError: false,
          durationMs: 42,
        });
      },
      getLastAssistantText: () => '## 汇报',
      abort: async () => undefined,
      dispose: () => undefined,
    } as unknown as PiSession;
    const events: UiEvent[] = [];
    const tool = makeDispatchWorker({
      runCount: () => 0,
      maxRuns: () => 5,
      createWorkerSession: async () => fake,
      onRunUpdate: () => undefined,
      onEvent: (e) => events.push(e),
      addWorkerCost: () => undefined,
    });
    await tool.execute('id', order as never, undefined, undefined, undefined as never);
    const end = events.find((e) => e.t === 'tool_end') as Extract<UiEvent, { t: 'tool_end' }>;
    expect(end).toMatchObject({ t: 'tool_end', name: 'bash', isError: false, durationMs: 42, preview: 'exit 0' });
  });
});
