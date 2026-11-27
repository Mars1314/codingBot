import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { effortForBudget, needsAdaptiveThinking, normalizeThinkingPayload } from '../src/engine/thinkingCompat.js';
import type { ModelRef } from '../src/types.js';
import { makeEnv, waitFor } from './engineEnv.js';

/**
 * Claude 新模型的 thinking 兼容。
 * 单测覆盖改写规则；再起一个真的 Anthropic 兼容 HTTP 桩，让整条链路（TaskRunner → pi → 请求体）
 * 跑一遍，确认发出去的 body 里确实没有不合法的 thinking。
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
  'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
  '',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"好的"}}',
  '',
  'event: content_block_stop',
  'data: {"type":"content_block_stop","index":0}',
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
    expect(needsAdaptiveThinking('claude-sonnet-4-5')).toBe(false);
    expect(needsAdaptiveThinking('deepseek-v4.1-flash')).toBe(false);
  });

  it('budget → effort 的映射', () => {
    expect(effortForBudget(undefined)).toBe('medium');
    expect(effortForBudget(2000)).toBe('low');
    expect(effortForBudget(8000)).toBe('medium');
    expect(effortForBudget(32000)).toBe('high');
  });

  it('关闭思考：删掉 thinking 字段（不再发 disabled）', () => {
    const out = normalizeThinkingPayload({ model: 'claude-sonnet-5-5', thinking: { type: 'disabled' } }, 'claude-sonnet-5-5') as Record<
      string,
      unknown
    >;
    expect('thinking' in out).toBe(false);
    expect(out.model).toBe('claude-sonnet-5-5');
  });

  it('老模型的 disabled 也统一改成省略（语义不变，永远合法）', () => {
    const out = normalizeThinkingPayload({ thinking: { type: 'disabled' } }, 'claude-sonnet-4-5') as Record<string, unknown>;
    expect('thinking' in out).toBe(false);
  });

  it('打开思考 + 新 Claude：改成 adaptive + output_config.effort', () => {
    const out = normalizeThinkingPayload(
      { thinking: { type: 'enabled', budget_tokens: 8000 } },
      'claude-sonnet-5-5',
    ) as Record<string, unknown>;
    expect(out.thinking).toEqual({ type: 'adaptive' });
    expect(out.output_config).toEqual({ effort: 'medium' });
  });

  it('打开思考 + 老模型：保持原样', () => {
    const payload = { thinking: { type: 'enabled', budget_tokens: 8000 } };
    const out = normalizeThinkingPayload(payload, 'claude-sonnet-4-5') as Record<string, unknown>;
    expect(out.thinking).toEqual({ type: 'enabled', budget_tokens: 8000 });
  });

  it('没有 thinking、非对象 payload：原样返回，不抛', () => {
    expect(normalizeThinkingPayload({ a: 1 }, 'claude-sonnet-5-5')).toEqual({ a: 1 });
    expect(normalizeThinkingPayload(null, 'claude-sonnet-5-5')).toBeNull();
    expect(normalizeThinkingPayload('x', 'claude-sonnet-5-5')).toBe('x');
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

  it('思考关闭时，发出去的请求里没有 thinking 字段', async () => {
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
    expect('thinking' in body).toBe(false);
  }, 40_000);

  it('打开思考时，改成 adaptive + effort', async () => {
    await env.manager.create({
      prompt: '你好',
      projectPath,
      supervisor: ref('stubclaude', 'claude-sonnet-5-5', 'high'),
      worker: ref('stubclaude', 'claude-sonnet-5-5', 'high'),
      permissionMode: 'full',
    });

    await waitFor(() => bodies.length > 0, 20_000, '主模型请求没发出来');
    const body = bodies[0];
    expect((body.thinking as { type?: string } | undefined)?.type).toBe('adaptive');
    const effort = (body.output_config as { effort?: string } | undefined)?.effort;
    expect(typeof effort).toBe('string');
  }, 40_000);
});
