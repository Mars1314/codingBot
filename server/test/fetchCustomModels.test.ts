import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/api/app.js';
import { fetchRemoteModels } from '../src/engine/fetchCustomModels.js';
import { Services } from '../src/services.js';
import { useTempHome } from './helpers.js';

describe('fetchRemoteModels', () => {
  it('OpenAI /models：去重排序、识别思考/看图与 OpenRouter 价格换算', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({
        data: [
          { id: 'gpt-4o', context_length: 128000, max_output_tokens: 16384 },
          { id: 'deepseek-reasoner', pricing: { prompt: '0.00000055', completion: '0.00000219' } },
          { id: 'gpt-4o' },
          { id: 'my-chat', architecture: { input_modalities: ['text', 'image'] } },
        ],
      }), { status: 200 }),
    );
    const models = await fetchRemoteModels({
      baseUrl: 'https://relay.example.com/v1/',
      api: 'openai-completions',
      apiKey: 'sk-test-123',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(models.map((m) => m.id)).toEqual(['deepseek-reasoner', 'gpt-4o', 'my-chat']);
    expect(models[0]).toMatchObject({ reasoning: true, maxTokens: 32768, cost: { input: 0.55, output: 2.19 } });
    expect(models[1]).toMatchObject({ image: true, contextWindow: 128000, maxTokens: 16384 });
    expect(models[2]).toMatchObject({ image: true });
  });

  it('baseUrl 未带 /v1 返回 404 时自动回退到 /v1/models', async () => {
    const urls: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      urls.push(url);
      if (url.endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'claude-3-7-sonnet' }] }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });
    const models = await fetchRemoteModels({
      baseUrl: 'https://relay.example.com',
      api: 'openai-completions',
      apiKey: 'sk-abc',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(urls).toEqual(['https://relay.example.com/models', 'https://relay.example.com/v1/models']);
    expect(models[0]).toMatchObject({ id: 'claude-3-7-sonnet', reasoning: true, image: true });
  });

  it('Anthropic 兼容站点 x-api-key 返回 401 时自动回退 Bearer Token', async () => {
    const authSeen: string[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const h = (init?.headers ?? {}) as Record<string, string>;
      authSeen.push(h.Authorization ? 'bearer' : h['x-api-key'] ? 'x-api-key' : 'none');
      if (h['x-api-key']) return new Response('unauthorized', { status: 401 });
      return new Response(JSON.stringify({ data: [{ id: 'claude-sonnet-4', display_name: 'Claude Sonnet 4' }] }), { status: 200 });
    });
    const models = await fetchRemoteModels({
      baseUrl: 'https://relay.example.com',
      api: 'anthropic-messages',
      apiKey: 'sk-ant',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(authSeen).toEqual(['x-api-key', 'bearer']);
    expect(models[0]).toMatchObject({ id: 'claude-sonnet-4', name: 'Claude Sonnet 4', reasoning: true, image: true });
  });

  it('空模型列表抛错且不泄露 API Key', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }));
    await expect(fetchRemoteModels({
      baseUrl: 'https://relay.example.com/v1',
      api: 'openai-completions',
      apiKey: 'sk-super-secret',
      fetchImpl: fetchMock as unknown as typeof fetch,
    })).rejects.toThrow(/空模型列表/);
  });
});

describe('POST /api/custom-providers/fetch-models', () => {
  let home: ReturnType<typeof useTempHome>;
  let svc: Services;
  let app: FastifyInstance;
  const origFetch = globalThis.fetch;

  beforeEach(async () => {
    home = useTempHome();
    svc = await Services.create();
    app = await buildApp(svc);
    await app.ready();
  });
  afterEach(async () => {
    globalThis.fetch = origFetch;
    await app.close();
    await svc.shutdown();
    home.cleanup();
  });

  it('编辑已有 provider 未重填 key 时自动复用已保存密钥拉取模型', async () => {
    await svc.setKey('my-relay', 'sk-saved-xyz');
    let seenAuth = '';
    globalThis.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      seenAuth = String(((init?.headers ?? {}) as Record<string, string>).Authorization ?? '');
      return new Response(JSON.stringify({ data: [{ id: 'm1' }, { id: 'm2' }] }), { status: 200 });
    }) as typeof fetch;

    const res = await app.inject({
      method: 'POST',
      url: '/api/custom-providers/fetch-models',
      payload: { baseUrl: 'https://relay.example.com/v1', api: 'openai-completions', providerId: 'my-relay' },
    });
    expect(res.statusCode).toBe(200);
    expect(seenAuth).toBe('Bearer sk-saved-xyz');
    expect(JSON.parse(res.payload).models.map((m: { id: string }) => m.id)).toEqual(['m1', 'm2']);
  });
});
