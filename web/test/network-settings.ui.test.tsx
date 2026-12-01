// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsDialog } from '../src/components/SettingsDialog';
import { AppProvider } from '../src/store';
import type { Settings } from '../src/types';

/**
 * 设置 → 网络：
 * - 代理三种模式，自定义时才出现地址输入框；
 * - 「测试连接」用还没保存的设置去测，结果用人话显示；
 * - 「自动顶替」可以关掉，保存时一起写进设置。
 */

const SETTINGS: Settings = {
  supervisor: null,
  worker: null,
  maxConcurrentTasks: 3,
  maxWorkerRunsPerTask: 20,
  checkCommand: null,
  checkTimeoutSec: 300,
  customProviders: [],
  permissionMode: 'auto-edit',
  failover: true,
  proxy: { mode: 'system', url: null },
};

class FakeWS {
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  send() {}
  close() {}
}

type Call = { method: string; url: string; body?: Record<string, unknown> };
let calls: Call[] = [];
let testReply: Record<string, unknown> = {};

beforeEach(() => {
  calls = [];
  testReply = { url: 'https://relay.example', ok: true, status: 200, ms: 120, via: 'http://127.0.0.1:7890', error: null };
  const routes: Record<string, () => unknown> = {
    'GET /api/settings': () => SETTINGS,
    'GET /api/models': () => [],
    'GET /api/providers': () => [],
    'GET /api/projects': () => [],
    'GET /api/tasks': () => [],
    'GET /api/network': () => ({ managed: true, source: 'windows', via: 'http://127.0.0.1:7897' }),
    'POST /api/network/test': () => testReply,
  };
  globalThis.fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const u = String(url).split('?')[0];
    calls.push({ method, url: u, body });
    const key = `${method} ${u}`;
    if (key in routes) return new Response(JSON.stringify(routes[key]()), { status: 200 });
    if (method !== 'GET') return new Response(JSON.stringify(body ?? { ok: true }), { status: 200 });
    return new Response(JSON.stringify({ error: `未模拟 ${key}` }), { status: 404 });
  }) as typeof fetch;
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWS;
});
afterEach(() => cleanup());

async function openNetworkTab() {
  render(
    <AppProvider>
      <SettingsDialog />
    </AppProvider>,
  );
  await screen.findByText('网络');
  fireEvent.click(screen.getByText('网络'));
  await screen.findByText('网络代理');
}

describe('设置页：网络', () => {
  it('显示现在模型请求实际走哪条路', async () => {
    await openNetworkTab();
    expect(await screen.findByText(/现在模型请求：http:\/\/127\.0\.0\.1:7897（Windows 系统代理）/)).toBeTruthy();
  });

  it('自定义代理：填地址后测试连接，用的是还没保存的设置', async () => {
    await openNetworkTab();
    expect(screen.queryByPlaceholderText('http://127.0.0.1:7890')).toBeNull();
    fireEvent.change(screen.getByDisplayValue('跟随系统（推荐）'), { target: { value: 'custom' } });
    fireEvent.change(screen.getByPlaceholderText('http://127.0.0.1:7890'), { target: { value: ' http://127.0.0.1:7890 ' } });
    fireEvent.click(screen.getByText('测试连接'));
    expect(await screen.findByText(/通了：https:\/\/relay\.example 返回 HTTP 200/)).toBeTruthy();
    const sent = calls.find((c) => c.method === 'POST' && c.url === '/api/network/test');
    expect(sent?.body).toEqual({ proxy: { mode: 'custom', url: 'http://127.0.0.1:7890' } });
    // 测试不等于保存
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('测试不通时显示原因', async () => {
    testReply = { url: 'https://relay.example', ok: false, status: null, ms: 10, via: '直连', error: '连接超时：直连不通' };
    await openNetworkTab();
    fireEvent.click(screen.getByText('测试连接'));
    expect(await screen.findByText(/不通：连接超时：直连不通/)).toBeTruthy();
  });

  it('保存：代理和「自动顶替」开关一起写进设置，其它设置不丢', async () => {
    await openNetworkTab();
    fireEvent.change(screen.getByDisplayValue('跟随系统（推荐）'), { target: { value: 'none' } });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByText('保存'));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT' && c.url === '/api/settings')).toBe(true));
    const put = calls.find((c) => c.method === 'PUT' && c.url === '/api/settings')!;
    expect(put.body).toMatchObject({ proxy: { mode: 'none', url: null }, failover: false, maxConcurrentTasks: 3, permissionMode: 'auto-edit' });
  });
});
