import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { diagnoseError, shortReason } from '../src/engine/diagnose.js';
import { paths } from '../src/paths.js';
import type { TaskRecord, UiEvent } from '../src/types.js';
import { makeEnv, waitFor } from './engineEnv.js';

/**
 * 兜底机制：
 * - 主模型调用失败 → 自动用另一个模型顶上重跑，任务不该直接失败
 * - 两个都失败 → 给人话诊断（结论 + 已尝试 + 用户可操作），而不是裸报错
 */

const SSE_OK = [
  'event: message_start',
  'data: {"type":"message_start","message":{"id":"m1","type":"message","role":"assistant","content":[],"model":"good-model","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":10,"output_tokens":1}}}',
  '',
  'event: content_block_start',
  'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
  '',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"好的，我来做。"}}',
  '',
  'event: content_block_stop',
  'data: {"type":"content_block_stop","index":0}',
  '',
  'event: message_delta',
  'data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":4}}',
  '',
  'event: message_stop',
  'data: {"type":"message_stop"}',
  '',
  '',
].join('\n');

function stubServer(handler: (body: string) => { status: number; body: string; sse?: boolean }) {
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      bodies.push(raw);
      const out = handler(raw);
      res.writeHead(out.status, { 'content-type': out.sse ? 'text/event-stream' : 'application/json' });
      res.end(out.body);
    });
  });
  return { server, bodies };
}

const listen = (s: http.Server) =>
  new Promise<number>((r) =>
    s.listen(0, '127.0.0.1', () => {
      r((s.address() as AddressInfo).port);
    }),
  );

const model = (id: string) => ({
  id,
  name: id,
  reasoning: false,
  input: ['text'],
  cost: { input: 1, output: 1 },
  contextWindow: 100_000,
  maxTokens: 4_000,
});

describe('diagnose：人话诊断', () => {
  it('从 JSON 报错里挑出 message，别把整块 JSON 甩给用户', () => {
    expect(shortReason('{"error":{"message":"Invalid API key"}}')).toBe('Invalid API key');
    expect(shortReason('Failed to fetch\n/stack/line')).toBe('Failed to fetch');
  });

  it('常见错误各自给出结论和可操作建议', () => {
    const key = diagnoseError('{"error":{"message":"invalid_api_key"}}');
    expect(key.title).toContain('API Key');
    expect(key.advice.length).toBeGreaterThan(0);

    const think = diagnoseError('400 {"error":{"message":"claude-sonnet-5-5 requires adaptive thinking"}}');
    expect(think.title).toContain('思考');

    const net = diagnoseError('fetch failed: ECONNREFUSED 127.0.0.1:8787');
    expect(net.title).toContain('连不上');

    const quota = diagnoseError('429 {"message":"exceeded your current quota"}');
    expect(quota.title).toMatch(/额度|限流/);

    // 套餐按月的用量上限：不是「临时限流、等一会儿就好」
    const cap = diagnoseError('429 {"type":"error","error":{"type":"GoUsageLimitError","message":"OpenCode Go usage limit reached (monthly, resets in 16d 18h)."}}');
    expect(cap.title).toBe('模型额度用完了');
  });

  it('换过备用模型仍失败时，要说明「已经试过换模型」', () => {
    const d = diagnoseError('{"error":{"message":"invalid_api_key"}}', { triedFailover: true, backupName: 'good-model' });
    expect(d.actions.join('')).toContain('good-model');
    expect(d.advice.join('')).toContain('中转站');
  });
});

describe('主模型挂了自动换模型顶上', () => {
  let env: Awaited<ReturnType<typeof makeEnv>>;
  let bad: ReturnType<typeof stubServer>;
  let good: ReturnType<typeof stubServer>;
  let projectPath: string;

  beforeEach(async () => {
    env = await makeEnv();
    bad = stubServer(() => ({
      status: 400,
      body: JSON.stringify({ error: { message: 'relay rejected: invalid_request_error', type: 'invalid_request_error' } }),
    }));
    good = stubServer(() => ({ status: 200, body: SSE_OK, sse: true }));

    const badPort = await listen(bad.server);
    const goodPort = await listen(good.server);
    env.models.runtime.registerProvider('bad', {
      name: 'Bad Relay',
      baseUrl: `http://127.0.0.1:${badPort}`,
      api: 'anthropic-messages',
      models: [model('bad-model')],
    } as never);
    env.models.runtime.registerProvider('good', {
      name: 'Good Relay',
      baseUrl: `http://127.0.0.1:${goodPort}`,
      api: 'anthropic-messages',
      models: [model('good-model')],
    } as never);
    await env.models.runtime.setRuntimeApiKey('bad', 'sk-test-bad-0123456789');
    await env.models.runtime.setRuntimeApiKey('good', 'sk-test-good-0123456789');
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'cb-failover-'));
  });

  afterEach(async () => {
    await env.cleanup();
    await new Promise<void>((r) => bad.server.close(() => r()));
    await new Promise<void>((r) => good.server.close(() => r()));
    rmSync(projectPath, { recursive: true, force: true });
  });

  it('主模型 400 挂掉 → 自动切到打工模型把这一轮跑完，任务回到 idle', async () => {
    const r = await env.manager.create({
      prompt: '把桌面上的示例页面改一下',
      projectPath,
      supervisor: { provider: 'bad', modelId: 'bad-model', thinkingLevel: 'off' },
      worker: { provider: 'good', modelId: 'good-model', thinkingLevel: 'off' },
      permissionMode: 'full',
    });

    await waitFor(() => good.bodies.length > 0, 25_000, '备用模型没被调用');
    await waitFor(() => env.manager.get(r.task.id)?.task.status === 'idle', 25_000, '任务没回到 idle');

    const events = (await env.store.readEvents(r.task.id)).map((e) => e.event) as UiEvent[];
    expect(events.some((e) => e.t === 'failover' && e.ok === true)).toBe(true);
    // 救回来了就不该再给用户甩诊断
    expect(events.some((e) => e.t === 'diagnosis')).toBe(false);
    // 接管提示里要带上下文，备用模型才知道接着干什么
    expect(good.bodies[0]).toContain('自动接管');
    expect(env.manager.get(r.task.id)!.task.models.supervisor.modelId).toBe('bad-model');
  }, 60_000);

  it('顶替进行中：磁盘上的任务记录仍是用户选的主模型（中途崩溃也不会被改成打工模型）', async () => {
    const seenOnDisk: string[] = [];
    let taskId = '';
    const spy = stubServer(() => {
      // 备用模型正在被调用的这一刻，读一次磁盘上的任务记录
      if (taskId) seenOnDisk.push((JSON.parse(readFileSync(paths.taskFile(taskId), 'utf8')) as TaskRecord).models.supervisor.modelId);
      return { status: 200, body: SSE_OK, sse: true };
    });
    const spyPort = await listen(spy.server);
    env.models.runtime.registerProvider('spy', {
      name: 'Spy Relay',
      baseUrl: `http://127.0.0.1:${spyPort}`,
      api: 'anthropic-messages',
      models: [model('spy-model')],
    } as never);
    await env.models.runtime.setRuntimeApiKey('spy', 'sk-test-spy-0123456789');

    const r = await env.manager.create({
      prompt: '随便改一下',
      projectPath,
      supervisor: { provider: 'bad', modelId: 'bad-model', thinkingLevel: 'off' },
      worker: { provider: 'spy', modelId: 'spy-model', thinkingLevel: 'off' },
      permissionMode: 'full',
    });
    taskId = r.task.id;
    await r.whenIdle();
    expect(r.task.status).toBe('idle');

    expect(seenOnDisk.length).toBeGreaterThan(0);
    expect(new Set(seenOnDisk)).toEqual(new Set(['bad-model']));
    // 模拟崩溃后重启：读出来的主模型还是用户选的
    const m2 = await env.restart();
    expect(m2.get(r.task.id)!.task.models.supervisor.modelId).toBe('bad-model');
    await m2.shutdown();
    await new Promise<void>((rr) => spy.server.close(() => rr()));
  }, 60_000);

  it('设置里关掉自动顶替：主模型失败就直接给诊断，不把对话发给打工模型', async () => {
    env.settings.failover = false;
    const r = await env.manager.create({
      prompt: '把桌面上的示例页面改一下',
      projectPath,
      supervisor: { provider: 'bad', modelId: 'bad-model', thinkingLevel: 'off' },
      worker: { provider: 'good', modelId: 'good-model', thinkingLevel: 'off' },
      permissionMode: 'full',
    });
    await waitFor(() => env.manager.get(r.task.id)?.task.status === 'error', 25_000, '任务没进 error');
    expect(good.bodies).toHaveLength(0);
    const events = (await env.store.readEvents(r.task.id)).map((e) => e.event) as UiEvent[];
    expect(events.some((e) => e.t === 'failover')).toBe(false);
    expect(events.some((e) => e.t === 'diagnosis')).toBe(true);
  }, 60_000);

  it('两个模型都挂 → 输出人话诊断，而不是裸报错', async () => {
    const bad2 = stubServer(() => ({
      status: 401,
      body: JSON.stringify({ error: { message: 'invalid api key' } }),
    }));
    const port2 = await listen(bad2.server);
    env.models.runtime.registerProvider('bad2', {
      name: 'Bad Relay 2',
      baseUrl: `http://127.0.0.1:${port2}`,
      api: 'anthropic-messages',
      models: [model('bad2-model')],
    } as never);
    await env.models.runtime.setRuntimeApiKey('bad2', 'sk-test-bad2-0123456789');

    const r = await env.manager.create({
      prompt: '随便做点事',
      projectPath,
      supervisor: { provider: 'bad2', modelId: 'bad2-model', thinkingLevel: 'off' },
      worker: { provider: 'bad2', modelId: 'bad2-model', thinkingLevel: 'off' },
      permissionMode: 'full',
    });

    await waitFor(() => env.manager.get(r.task.id)?.task.status === 'error', 25_000, '任务没进 error');
    const events = (await env.store.readEvents(r.task.id)).map((e) => e.event) as UiEvent[];
    const diag = events.find((e) => e.t === 'diagnosis');
    expect(diag).toBeTruthy();
    if (diag && diag.t === 'diagnosis') {
      expect(diag.title).toContain('API Key');
      expect(diag.advice.length).toBeGreaterThan(0);
      // 不能把整块 JSON 原样丢给用户
      expect(diag.detail.length).toBeLessThan(200);
    }
    await new Promise<void>((rr) => bad2.server.close(() => rr()));
  }, 60_000);
});
