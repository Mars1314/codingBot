import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { effortForLevel, needsAdaptiveThinking, normalizeThinkingPayload } from '../src/engine/thinkingCompat.js';
import type { ModelRef } from '../src/types.js';
import { makeEnv, waitFor } from './engineEnv.js';

/**
 * Claude 新模型的 thinking 兼容。
 * 要求：**思考必须照发**，只是换成 Claude 认的 adaptive 格式（不是把思考关掉）。
 * 单测覆盖改写规则；再起一个真的 Anthropic 兼容 HTTP 桩，让整条链路（TaskRunner → pi → HTTP）
 * 跑一遍，抓真实请求体断言。
 */

const ref = (provider: string, modelId: string, thinkingLevel: 'off' | 'high' = 'off'): ModelRef => ({
  provider,
  modelId,
  thinkingLevel,
});

const SSE = [
  'event: message_start',
  'data: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-sonnet-5-5","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":12,"output_tokens":1}}}',
  '',
  'event: content_block_start',
  'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
  '',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"先想一下"}}',
  '',
  'event: content_block_stop',
  'data: {"type":"content_block_stop","index":0}',
  '',
  'event: content_block_start',
  'data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}',
  '',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"好的"}}',
  '',
  'event: content_block_stop',
  'data: {"type":"content_block_stop","index":1}',
  '',
  'event: message_delta',
  'data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":3}}',
  '',
  'event: message_stop',
  'data: {"type":"message_stop"}',
  '',
  '',
].join('\n');

describe('thinking 兼容：改写规则', () => {
  it('识别只认 adaptive 的新 Claude', () => {
    expect(needsAdaptiveThinking('claude-sonnet-5-5')).toBe(true);
    expect(needsAdaptiveThinking('claude-opus-4.8')).toBe(true);
    expect(needsAdaptiveThinking('claude-fable-1')).toBe(true);
    expect(needsAdaptiveThinking('claude-sonnet-4-5')).toBe(false);
    expect(needsAdaptiveThinking('deepseek-v4.1-flash')).toBe(false);
  });

  it('档位 → effort：off 也给 low（模型必须思考，只是最省）', () => {
    expect(effortForLevel('off')).toBe('low');
    expect(effortForLevel('minimal')).toBe('low');
    expect(effortForLevel('low')).toBe('low');
    expect(effortForLevel('medium')).toBe('medium');
    expect(effortForLevel('high')).toBe('high');
    expect(effortForLevel('xhigh')).toBe('high');
    expect(effortForLevel('max')).toBe('max');
    expect(effortForLevel(undefined)).toBe('medium');
  });

  it('关闭档：也发自适应思考，不是 disabled、也不是不发', () => {
    const out = normalizeThinkingPayload(
      { model: 'claude-sonnet-5-5', thinking: { type: 'disabled' } },
      'claude-sonnet-5-5',
      'off',
    ) as Record<string, unknown>;
    expect(out.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(out.output_config).toEqual({ effort: 'low' });
    expect(out.model).toBe('claude-sonnet-5-5');
  });

  it('打开档：老的 budget 形态换成 adaptive + 对应 effort', () => {
    const out = normalizeThinkingPayload(
      { thinking: { type: 'enabled', budget_tokens: 8000 } },
      'claude-sonnet-5-5',
      'high',
    ) as Record<string, unknown>;
    expect(out.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(out.output_config).toEqual({ effort: 'high' });
  });

  it('已经是 adaptive 的：不动 thinking，只补 effort', () => {
    const out = normalizeThinkingPayload(
      { thinking: { type: 'adaptive', display: 'summarized' }, output_config: { foo: 1 } },
      'claude-sonnet-5-5',
      'medium',
    ) as Record<string, unknown>;
    expect(out.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(out.output_config).toEqual({ foo: 1, effort: 'medium' });
  });

  it('老模型、非 Claude：一律不动（不顺手改坏别人）', () => {
    const oldClaude = { thinking: { type: 'disabled' } };
    expect(normalizeThinkingPayload(oldClaude, 'claude-sonnet-4-5', 'off')).toEqual({
      thinking: { type: 'disabled' },
    });
    const gpt = { thinking: { type: 'enabled', budget_tokens: 4000 } };
    expect(normalizeThinkingPayload(gpt, 'gpt-5', 'high')).toEqual({ thinking: { type: 'enabled', budget_tokens: 4000 } });
  });

  it('本次调用本来就没带 thinking：不硬加', () => {
    const out = normalizeThinkingPayload({ model: 'claude-sonnet-5-5' }, 'claude-sonnet-5-5', 'off') as Record<string, unknown>;
    expect('thinking' in out).toBe(false);
    expect('output_config' in out).toBe(false);
  });

  it('非对象 payload：原样返回，不抛', () => {
    expect(normalizeThinkingPayload(null, 'claude-sonnet-5-5', 'off')).toBeNull();
    expect(normalizeThinkingPayload('x', 'claude-sonnet-5-5', 'off')).toBe('x');
  });

  // 用户实测：claude-opus-5-5 报 400 requires adaptive thinking，程序被迫换 deepseek 顶上。
  // 根因是识别型号用了写死的正则（只到 sonnet-5~9 / opus-4.7~4.9），opus-5 没被认出来。
  it('按版本号认新 Claude：opus 5 / sonnet 5 都要认，老型号和 haiku 不许动', () => {
    for (const id of [
      'claude-opus-5-5',
      'claude-opus-5',
      'anthropic/claude-opus-5-5',
      'claude-opus-5-5-20260101',
      'claude-sonnet-5-5',
      'claude-sonnet-6',
      'claude-opus-4-7',
      'claude-opus-4.8',
      'fable-1',
      'claude-5',
    ]) {
      expect(needsAdaptiveThinking(id), `${id} 应该认成新格式`).toBe(true);
    }
    for (const id of ['claude-sonnet-4-5', 'claude-3-7-sonnet', 'claude-haiku-4-5', 'claude-haiku-5', 'gpt-5-1', 'deepseek-v4.1-flash']) {
      expect(needsAdaptiveThinking(id), `${id} 不该被改`).toBe(false);
    }
  });

  it('opus-5-5 的 payload 真的被改成 adaptive + effort', () => {
    const p = normalizeThinkingPayload({ model: 'claude-opus-5-5', thinking: { type: 'disabled' } }, 'claude-opus-5-5', 'off');
    expect((p as { thinking: unknown }).thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect((p as { output_config: { effort: string } }).output_config.effort).toBe('low');

    const q = normalizeThinkingPayload(
      { model: 'claude-opus-5-5', thinking: { type: 'enabled', budget_tokens: 4096 } },
      'claude-opus-5-5',
      'high',
    );
    expect((q as { thinking: unknown }).thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect((q as { output_config: { effort: string } }).output_config.effort).toBe('high');
  });
});

describe('thinking 兼容：真链路（本地 Anthropic 兼容桩）', () => {
  let env: Awaited<ReturnType<typeof makeEnv>>;
  let server: http.Server;
  const bodies: Array<Record<string, unknown>> = [];
  let projectPath: string;

  beforeEach(async () => {
    bodies.length = 0;
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        try {
          bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
        } catch {
          bodies.push({ __unparsed: true });
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(SSE);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as AddressInfo).port;

    env = await makeEnv();
    env.models.runtime.registerProvider('stubclaude', {
      name: 'Stub Claude',
      baseUrl: `http://127.0.0.1:${port}`,
      api: 'anthropic-messages' as never,
      models: [
        {
          id: 'claude-sonnet-5-5',
          name: 'Claude Sonnet 5.5',
          reasoning: true,
          input: ['text'] as ('text' | 'image')[],
          cost: { input: 3, output: 15 } as never,
          contextWindow: 200_000,
          maxTokens: 8_000,
        } as never,
        {
          id: 'claude-opus-5-5',
          name: 'Claude Opus 5.5',
          reasoning: true,
          input: ['text'] as ('text' | 'image')[],
          cost: { input: 15, output: 75 } as never,
          contextWindow: 200_000,
          maxTokens: 8_000,
        } as never,
      ],
    } as never);
    await env.models.runtime.setRuntimeApiKey('stubclaude', 'sk-test-0123456789abcdef');

    projectPath = mkdtempSync(path.join(os.tmpdir(), 'cb-think-'));
  });

  afterEach(async () => {
    await env.cleanup();
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(projectPath, { recursive: true, force: true });
  });

  it('思考档位「关闭」：请求里仍是自适应思考（low），没有 disabled', async () => {
    await env.manager.create({
      prompt: '你好',
      projectPath,
      supervisor: ref('stubclaude', 'claude-sonnet-5-5', 'off'),
      worker: ref('stubclaude', 'claude-sonnet-5-5', 'off'),
      permissionMode: 'full',
    });

    await waitFor(() => bodies.length > 0, 20_000, '主模型请求没发出来');
    const body = bodies[0];
    expect(body.model).toBe('claude-sonnet-5-5');
    expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect((body.output_config as { effort?: string }).effort).toBe('low');
  }, 40_000);

  it('思考档位 high：自适应思考 + high 投入', async () => {
    await env.manager.create({
      prompt: '你好',
      projectPath,
      supervisor: ref('stubclaude', 'claude-sonnet-5-5', 'high'),
      worker: ref('stubclaude', 'claude-sonnet-5-5', 'high'),
      permissionMode: 'full',
    });

    await waitFor(() => bodies.length > 0, 20_000, '主模型请求没发出来');
    const body = bodies[0];
    expect((body.thinking as { type?: string }).type).toBe('adaptive');
    expect((body.output_config as { effort?: string }).effort).toBe('high');
  }, 40_000);

  it('claude-opus-5-5：真链路里也发 adaptive + effort，不会再因思考格式被上游打回', async () => {
    await env.manager.create({
      prompt: '你好',
      projectPath,
      supervisor: ref('stubclaude', 'claude-opus-5-5', 'high'),
      worker: ref('stubclaude', 'claude-opus-5-5', 'high'),
      permissionMode: 'full',
    });

    await waitFor(() => bodies.length > 0, 20_000, '主模型请求没发出来');
    const body = bodies[0];
    expect(body.model).toBe('claude-opus-5-5');
    expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect((body.output_config as { effort?: string }).effort).toBe('high');
  }, 40_000);
});
