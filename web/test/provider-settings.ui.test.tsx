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
  maxWorkerRunsPerTask: 20,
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

beforeEach(() => {
  calls = [];
  FakeWS.instances = [];
  const routes: Record<string, unknown> = {
    'GET /api/settings': SETTINGS,
    'GET /api/models': MODELS,
    'GET /api/providers': PROVIDERS,
    'GET /api/projects': [],
    'GET /api/tasks': [],
    'GET /api/custom-providers': [],
  };
  globalThis.fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const u = String(url).split('?')[0];
    calls.push({ method, url: u, body });
    const key = `${method} ${u}`;
    if (key in routes) return new Response(JSON.stringify(routes[key]), { status: 200 });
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
});
