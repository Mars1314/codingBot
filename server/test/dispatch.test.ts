import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { createAgentSession, SessionManager } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeDispatchWorker } from '../src/engine/dispatchWorker.js';
import { makeLoader, makeSettingsManager } from '../src/engine/pi.js';
import { paths } from '../src/paths.js';
import type { UiEvent, WorkerRun } from '../src/types.js';
import { makeEnv, registerFaux, waitFor } from './engineEnv.js';
import type { PiSession } from '../src/engine/pi.js';
import type { Env } from './engineEnv.js';

const order = { title: '写 hello', instructions: '创建 hello.txt', files: ['hello.txt'], acceptance: '文件存在' };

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
