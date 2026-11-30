import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AdaptiveThinkingStore,
  adaptiveThinking,
  effortForLevel,
  isAdaptiveThinkingError,
  normalizeThinkingPayload,
} from '../src/engine/thinkingCompat.js';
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
  // 老版本这里是一串「按型号名判断」的断言。用户明确否掉了这种做法：
  // 型号是别人家的名字，随时会出现我们没见过的写法（`claude-opus-5-5` 就这么漏了一次）。
  // 现在判断依据只有两个：模型自己声明 compat.forceAdaptiveThinking，或上游拒绝过一次后被记住。
  it('不再按型号名判断：没声明也没被拒绝过的一律不动', () => {
    for (const id of ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-4-5', 'gpt-5', 'deepseek-v4.1-flash']) {
      const payload = { thinking: { type: 'enabled', budget_tokens: 4000 } };
      expect(normalizeThinkingPayload(payload, id, 'high')).toEqual({ thinking: { type: 'enabled', budget_tokens: 4000 } });
    }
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
      true,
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
      true,
    ) as Record<string, unknown>;
    expect(out.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(out.output_config).toEqual({ effort: 'high' });
  });

  it('已经是 adaptive 的：不动 thinking，只补 effort', () => {
    const out = normalizeThinkingPayload(
      { thinking: { type: 'adaptive', display: 'summarized' }, output_config: { foo: 1 } },
      'claude-sonnet-5-5',
      'medium',
      true,
    ) as Record<string, unknown>;
    expect(out.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(out.output_config).toEqual({ foo: 1, effort: 'medium' });
  });

  it('没被证明要自适应的模型：一律不动（不按型号名猜，也不顺手改坏别人）', () => {
    // 关键：不再根据 modelId 判断。用户明确要求「型号的正则别写死」——
    // 别人的型号随时会冒出没见过的写法，靠名字猜必然漏。只有真被上游拒绝过才动。
    for (const id of ['claude-sonnet-4-5', 'claude-opus-5-5', 'gpt-5', 'deepseek-v4.1-flash', '未来某个没见过的型号-9']) {
      const payload = { thinking: { type: 'enabled', budget_tokens: 4000 } };
      expect(normalizeThinkingPayload(payload, id, 'high')).toEqual({ thinking: { type: 'enabled', budget_tokens: 4000 } });
    }
  });

  it('本次调用本来就没带 thinking：不硬加', () => {
    const out = normalizeThinkingPayload({ model: 'claude-sonnet-5-5' }, 'claude-sonnet-5-5', 'off', true) as Record<string, unknown>;
    expect('thinking' in out).toBe(false);
    expect('output_config' in out).toBe(false);
  });

  it('非对象 payload：原样返回，不抛', () => {
    expect(normalizeThinkingPayload(null, 'claude-sonnet-5-5', 'off', true)).toBeNull();
    expect(normalizeThinkingPayload('x', 'claude-sonnet-5-5', 'off', true)).toBe('x');
  });

  it('认得出「上游嫌思考格式不对」这类错误（只认错误文本，不认型号名）', () => {
    const cases = [
      // 用户实测原文
      '{"error":{"message":"claude-opus-5-5 requires adaptive thinking: omit thinking or use thinking.type=adaptive and output_config.effort","type":"invalid_request_error"}}',
      '400 claude-opus-5-5 requires adaptive thinking or thinking.type=between_tools; omit thinking or use one of those modes',
      'Error: thinking.type must be one of adaptive/between_tools',
    ];
    for (const m of cases) expect(isAdaptiveThinkingError(m), m).toBe(true);

    const notThis = ['429 rate limit exceeded', '401 Invalid API key', 'upstream timeout after 60s', '', undefined];
    for (const m of notThis) expect(isAdaptiveThinkingError(m as string | undefined), String(m)).toBe(false);
  });

  it('学到就记住：落盘，换一个实例（= 重启）仍然认得这个模型', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cb-adaptive-'));
    const file = () => path.join(dir, 'thinking-adaptive.json');
    try {
      const store = new AdaptiveThinkingStore(file);
      expect(store.has('relay:claude-opus-5-5')).toBe(false);
      store.add('relay:claude-opus-5-5');
      expect(store.has('relay:claude-opus-5-5')).toBe(true);
      expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual(['relay:claude-opus-5-5']);

      const afterRestart = new AdaptiveThinkingStore(file);
      expect(afterRestart.has('relay:claude-opus-5-5')).toBe(true);
      expect(afterRestart.has('relay:别的模型')).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('thinking 兼容：真链路（本地 Anthropic 兼容桩）', () => {
  let env: Awaited<ReturnType<typeof makeEnv>>;
  let server: http.Server;
  const bodies: Array<Record<string, unknown>> = [];
  let projectPath: string;
  /** 桩的口味：true = 只接受自适应思考，别的形态一律 400（模拟 claude-opus-5-5 那种上游） */
  let rejectNonAdaptive = false;

  beforeEach(async () => {
    bodies.length = 0;
    rejectNonAdaptive = false;
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        let parsed: Record<string, unknown> = { __unparsed: true };
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        } catch {
          /* 解析不了就按未解析记录 */
        }
        bodies.push(parsed);
        const thinkingType = (parsed.thinking as { type?: string } | undefined)?.type;
        if (rejectNonAdaptive && thinkingType !== 'adaptive') {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              type: 'error',
              error: {
                type: 'invalid_request_error',
                message: `${String(parsed.model ?? 'model')} requires adaptive thinking: omit thinking or use thinking.type=adaptive and output_config.effort`,
              },
            }),
          );
          return;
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
          // 模型自己声明：这类模型只认自适应思考（pi 原生认这个字段，我们也认）
          compat: { forceAdaptiveThinking: true },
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
    // 每个用例都从「什么都没学过」开始
    const home = process.env.CODINGBOT_HOME;
    if (home) rmSync(path.join(home, 'thinking-adaptive.json'), { force: true });
    adaptiveThinking().reload();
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

  it('上游只认自适应思考时：自动改参数、同一个模型重试就通，不换模型顶上', async () => {
    // 这个模型没有声明 compat，名字也不在我们的任何规则里——就是要证明：不靠型号名猜，
    // 靠「上游拒绝一次 → 记住 → 改参数重试」这条路也能自愈。
    rejectNonAdaptive = true;
    await env.manager.create({
      prompt: '你好',
      projectPath,
      supervisor: ref('stubclaude', 'claude-opus-5-5', 'high'),
      worker: ref('stubclaude', 'claude-opus-5-5', 'high'),
      permissionMode: 'full',
    });

    await waitFor(
      () => bodies.some((b) => (b.thinking as { type?: string } | undefined)?.type === 'adaptive'),
      30_000,
      '始终没等到「改成自适应思考」的那次请求',
    );

    // 先被拒一次（老格式），自动改成自适应后再发一次
    expect((bodies[0].thinking as { type?: string } | undefined)?.type).not.toBe('adaptive');
    const last = bodies[bodies.length - 1];
    expect(last.model).toBe('claude-opus-5-5'); // 始终同一个模型，没有降级换备用
    expect(last.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect((last.output_config as { effort?: string }).effort).toBe('high');

    // 学到的已落盘：重启后不用再撞一次
    expect(adaptiveThinking().has('stubclaude:claude-opus-5-5')).toBe(true);
  }, 60_000);
});
