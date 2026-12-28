// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsDialog } from '../src/components/SettingsDialog';
import { AppProvider } from '../src/store';
import type { ModelInfo, ProviderInfo, Settings } from '../src/types';

/**
 * 用户要求：
 * 1) 每模型有「支持看图」勾选框；勾了保存时 input 写成 ['text','image']
 * 2) 上下文长度有 128K/256K/512K/1M 预设，点一下自动把上下文和最大输出填好
 */

const ref = (provider: string, modelId: string) => ({ provider, modelId, thinkingLevel: 'off' as const });
const SETTINGS: Settings = {
  supervisor: ref('p1', 'big'),
  worker: ref('p1', 'big'),
  maxConcurrentTasks: 3,
  checkCommand: null,
  checkTimeoutSec: 300,
  customProviders: [],
  permissionMode: 'auto-edit',
};
const MODELS: ModelInfo[] = [
  {
    provider: 'p1',
    providerName: '甲',
    id: 'big',
    name: 'Big',
    reasoning: true,
    thinkingLevels: ['off', 'low'],
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    hasAuth: true,
    input: ['text'],
  },
];
const PROVIDERS: ProviderInfo[] = [{ id: 'p1', name: '甲', hasKey: true, keyMask: 'sk-…abcd', custom: true }];

class FakeWS {
  static instances: FakeWS[] = [];
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor() {
    FakeWS.instances.push(this);
  }
  send() {}
  close() {}
}

type Calls = Array<{ method: string; url: string; body?: Record<string, unknown> }>;
let calls: Calls = [];

let settingsData: Settings = SETTINGS;
let fetchModelsResult: unknown = [
  { id: 'deepseek-chat', name: 'DeepSeek Chat', reasoning: false, image: false, contextWindow: 128000, maxTokens: 8192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
  { id: 'deepseek-reasoner', name: 'DeepSeek R1', reasoning: true, image: false, contextWindow: 128000, maxTokens: 32768, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
  { id: 'gpt-4o', name: 'GPT-4o', reasoning: false, image: true, contextWindow: 128000, maxTokens: 16384, cost: { input: 2.5, output: 10, cacheRead: 0, cacheWrite: 0 } },
];

beforeEach(() => {
  calls = [];
  FakeWS.instances = [];
  settingsData = SETTINGS;
  fetchModelsResult = [
    { id: 'deepseek-chat', name: 'DeepSeek Chat', reasoning: false, image: false, contextWindow: 128000, maxTokens: 8192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
    { id: 'deepseek-reasoner', name: 'DeepSeek R1', reasoning: true, image: false, contextWindow: 128000, maxTokens: 32768, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
    { id: 'gpt-4o', name: 'GPT-4o', reasoning: false, image: true, contextWindow: 128000, maxTokens: 16384, cost: { input: 2.5, output: 10, cacheRead: 0, cacheWrite: 0 } },
  ];
  const routes: Record<string, () => unknown> = {
    'GET /api/settings': () => settingsData,
    'GET /api/models': () => MODELS,
    'GET /api/providers': () => PROVIDERS,
    'GET /api/projects': () => [],
    'GET /api/tasks': () => [],
    'GET /api/custom-providers': () => settingsData.customProviders,
  };
  globalThis.fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const u = String(url).split('?')[0];
    calls.push({ method, url: u, body });
    const key = `${method} ${u}`;
    if (key in routes) return new Response(JSON.stringify(routes[key]()), { status: 200 });
    if (key === 'POST /api/custom-providers/fetch-models') {
      return new Response(JSON.stringify({ models: fetchModelsResult }), { status: 200 });
    }
    // POST /api/custom-providers 等写操作一律当成功
    if (method !== 'GET') return new Response(JSON.stringify({ ok: true }), { status: 200 });
    return new Response(JSON.stringify({ error: `未模拟 ${key}` }), { status: 404 });
  }) as typeof fetch;
  (globalThis as any).WebSocket = FakeWS;
});
afterEach(() => {
  cleanup();
});

const mount = () => render(<AppProvider><SettingsDialog /></AppProvider>);

/** 打开设置页并切到自定义 provider，填好最小必填项 */
async function fillMinimal(providerId: string, modelId: string) {
  mount();
  // 等首屏数据加载完
  await screen.findByText('自定义 provider');
  fireEvent.click(screen.getByText('自定义 provider'));
  await screen.findByPlaceholderText('my-relay');
  fireEvent.change(screen.getByPlaceholderText('my-relay'), { target: { value: providerId } });
  fireEvent.change(screen.getByPlaceholderText('https://example.com/v1'), { target: { value: 'https://x.example.invalid/v1' } });
  fireEvent.change(screen.getByPlaceholderText('模型 id'), { target: { value: modelId } });
  fireEvent.change(screen.getByPlaceholderText('输入单价 $/M'), { target: { value: '1' } });
  fireEvent.change(screen.getByPlaceholderText('输出单价 $/M'), { target: { value: '2' } });
}

const postedHome = () => calls.find((c) => c.method === 'POST' && c.url === '/api/custom-providers');

describe('设置页：支持看图 + 上下文预设', () => {
  it('点 256K / 1M 自动填上下文和最大输出；勾选支持看图后保存 input 含 image', async () => {
    await fillMinimal('relay-t', 'm-t');

    const ctxInput = screen.getByPlaceholderText('上下文长度') as HTMLInputElement;
    const maxInput = screen.getByPlaceholderText('最大输出') as HTMLInputElement;
    // 默认 128K
    expect(ctxInput.value).toBe('128000');
    expect(maxInput.value).toBe('8192');

    // 点 256K
    fireEvent.click(screen.getByRole('button', { name: '256K' }));
    expect(ctxInput.value).toBe('256000');
    expect(maxInput.value).toBe('16384');

    // 点 1M
    fireEvent.click(screen.getByRole('button', { name: '1M' }));
    expect(ctxInput.value).toBe('1000000');
    expect(maxInput.value).toBe('65536');

    // 勾「支持看图」
    fireEvent.click(screen.getByLabelText('支持看图'));

    fireEvent.click(screen.getByRole('button', { name: '添加' }));

    await waitFor(() => expect(postedHome()).toBeTruthy());
    const models = (postedHome()!.body as { models: Array<{ input: string[]; contextWindow: number; maxTokens: number }> }).models;
    expect(models[0].input).toEqual(['text', 'image']);
    expect(models[0].contextWindow).toBe(1000000);
    expect(models[0].maxTokens).toBe(65536);
  }, 20000);

  it('不勾支持看图时保存的 input 只有 text', async () => {
    await fillMinimal('relay-t2', 'm-t2');
    fireEvent.click(screen.getByRole('button', { name: '添加' }));
    await waitFor(() => expect(postedHome()).toBeTruthy());
    const models = (postedHome()!.body as { models: Array<{ input: string[] }> }).models;
    expect(models[0].input).toEqual(['text']);
  }, 20000);

  it('勾选「支持思考」后，选 512K 会把最大输出给到 32768 以上', async () => {
    await fillMinimal('relay-t3', 'm-t3');
    fireEvent.click(screen.getByLabelText('支持思考'));
    fireEvent.click(screen.getByRole('button', { name: '512K' }));
    const maxInput = screen.getByPlaceholderText('最大输出') as HTMLInputElement;
    expect(Number(maxInput.value)).toBeGreaterThanOrEqual(32768);
  }, 20000);

  it('填写 baseUrl + key 后一键同步模型列表，紧凑展示并支持逐个删除后直接保存', async () => {
    mount();
    await screen.findByText('自定义 provider');
    fireEvent.click(screen.getByText('自定义 provider'));
    await screen.findByPlaceholderText('https://example.com/v1');

    fireEvent.change(screen.getByPlaceholderText('https://example.com/v1'), { target: { value: 'https://api.myrelay.dev/v1' } });
    fireEvent.change(screen.getByPlaceholderText('sk-…'), { target: { value: 'sk-sync-123' } });
    fireEvent.click(screen.getByRole('button', { name: '同步模型列表' }));

    await screen.findByText('deepseek-chat');
    expect(screen.getByText('deepseek-reasoner')).toBeTruthy();
    expect(screen.getByText('gpt-4o')).toBeTruthy();
    // id 自动从域名生成
    expect((screen.getByPlaceholderText('my-relay') as HTMLInputElement).value).toBe('myrelay');

    // 删除中间的 deepseek-reasoner
    const deleteButtons = screen.getAllByRole('button', { name: '删除' });
    fireEvent.click(deleteButtons[1]);
    expect(screen.queryByText('deepseek-reasoner')).toBeNull();

    // 直接点添加保存剩余 2 个模型
    fireEvent.click(screen.getByRole('button', { name: '添加' }));
    await waitFor(() => expect(postedHome()).toBeTruthy());
    const body = postedHome()!.body as { id: string; models: Array<{ id: string; input: string[] }> };
    expect(body.id).toBe('myrelay');
    expect(body.models.map((m) => m.id)).toEqual(['deepseek-chat', 'gpt-4o']);
    expect(body.models[1].input).toEqual(['text', 'image']);
  }, 20000);

  it('兼容已有模型：编辑已保存 provider 再同步时保留原模型单价/显示名/compat，仅追加新模型', async () => {
    settingsData = {
      ...SETTINGS,
      customProviders: [
        {
          id: 'p1',
          name: '老中转站',
          baseUrl: 'https://old.example.com/v1',
          api: 'openai-completions',
          models: [
            {
              id: 'deepseek-chat',
              name: '自定义 DS',
              reasoning: true,
              input: ['text', 'image'],
              contextWindow: 64000,
              maxTokens: 16000,
              cost: { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0.1 },
              compat: { requiresReasoningContentOnAssistantMessages: true },
            },
          ],
        },
      ],
    };
    fetchModelsResult = [
      { id: 'deepseek-chat', name: 'Upstream DS', reasoning: false, image: false, contextWindow: 128000, maxTokens: 8192, cost: { input: 9, output: 9, cacheRead: 0, cacheWrite: 0 } },
      { id: 'gpt-4o-mini', name: 'GPT-4o mini', reasoning: false, image: true, contextWindow: 128000, maxTokens: 16384, cost: { input: 0.15, output: 0.6, cacheRead: 0, cacheWrite: 0 } },
    ];

    mount();
    await screen.findByText('自定义 provider');
    fireEvent.click(screen.getByText('自定义 provider'));
    await screen.findByText('老中转站');
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    await screen.findByRole('button', { name: '同步模型列表' });

    fireEvent.click(screen.getByRole('button', { name: '同步模型列表' }));
    await screen.findByText('gpt-4o-mini');

    const syncCall = calls.find((c) => c.method === 'POST' && c.url === '/api/custom-providers/fetch-models');
    expect(syncCall?.body).toMatchObject({ baseUrl: 'https://old.example.com/v1', api: 'openai-completions', providerId: 'p1' });

    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
    await waitFor(() => expect(postedHome()).toBeTruthy());
    const saved = (postedHome()!.body as {
      id: string;
      models: Array<{
        id: string;
        name: string;
        reasoning: boolean;
        input: string[];
        contextWindow: number;
        maxTokens: number;
        cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
        compat?: Record<string, unknown>;
      }>;
    }).models;
    expect(saved.map((m) => m.id)).toEqual(['deepseek-chat', 'gpt-4o-mini']);
    expect(saved[0]).toEqual({
      id: 'deepseek-chat',
      name: '自定义 DS',
      reasoning: true,
      input: ['text', 'image'],
      contextWindow: 64000,
      maxTokens: 16000,
      cost: { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0.1 },
      compat: { requiresReasoningContentOnAssistantMessages: true },
    });
    expect(saved[1]).toMatchObject({ id: 'gpt-4o-mini', name: 'GPT-4o mini', input: ['text', 'image'], cost: { input: 0.15, output: 0.6 } });
  }, 20000);
});
