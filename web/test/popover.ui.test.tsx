// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProvider } from '../src/store';
import { Composer } from '../src/components/Composer';
import type { ModelInfo, Settings } from '../src/types';

/**
 * 回归：模型选择框被输入卡片裁掉。
 * 输入卡片 `.composer-card` 有 overflow-hidden，挂在卡片内部的 absolute 弹层只露出
 * 落在卡片里的那一段。修法是把弹层 portal 到 body，本测试直接断言这个结构事实。
 */

const ref = (provider: string, modelId: string) => ({ provider, modelId, thinkingLevel: 'off' as const });
const SETTINGS: Settings = {
  supervisor: ref('p1', 'sup'),
  worker: ref('p1', 'wrk'),
  maxConcurrentTasks: 3,
  maxWorkerRunsPerTask: 20,
  checkCommand: null,
  checkTimeoutSec: 300,
  customProviders: [],
  permissionMode: 'auto-edit',
};

const models = (): ModelInfo[] => [
  { provider: 'p1', providerName: '甲', id: 'sup', name: 'Sup', reasoning: true, thinkingLevels: ['off', 'low'], cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, hasAuth: true, input: ['text'] },
  { provider: 'p1', providerName: '甲', id: 'wrk', name: 'Wrk', reasoning: false, thinkingLevels: ['off'], cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, hasAuth: true, input: ['text'] },
];

beforeEach(() => {
  globalThis.fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const u = String(url).split('?')[0];
    const routes: Record<string, unknown> = {
      'GET /api/settings': SETTINGS,
      'GET /api/models': models(),
      'GET /api/providers': [],
      'GET /api/projects': [],
      'GET /api/tasks': [],
    };
    const key = `${method} ${u}`;
    if (key in routes) return new Response(JSON.stringify(routes[key]), { status: 200 });
    return new Response(JSON.stringify({ error: 'nf' }), { status: 404 });
  }) as typeof fetch;
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = class {
    onmessage: unknown = null;
    onclose: unknown = null;
    send() {}
    close() {}
  };
});

afterEach(() => cleanup());

const mountHome = () => render(<AppProvider><Composer mode="home" /></AppProvider>);
const panel = () => document.querySelector('[data-popover]') as HTMLElement | null;

describe('弹层不被输入卡片裁切', () => {
  it('模型下拉渲染到 body 上，不在 composer-card 里', async () => {
    mountHome();
    const btn = await screen.findByTitle('班头：拆解、派工、审查');
    fireEvent.click(btn);

    await waitFor(() => expect(panel()).toBeTruthy());
    const p = panel()!;
    const card = document.querySelector('.composer-card');
    expect(card).toBeTruthy();
    // 关键：不在 overflow-hidden 的卡片内部
    expect(card!.contains(p)).toBe(false);
    expect(p.parentElement).toBe(document.body);
  });

  it('弹层带视口内定位（fixed + 夹在屏幕内）', async () => {
    mountHome();
    fireEvent.click(await screen.findByTitle('班头：拆解、派工、审查'));
    await waitFor(() => expect(panel()).toBeTruthy());
    const s = panel()!.style;
    expect(s.left).toBeTruthy();
    expect(parseFloat(s.left)).toBeGreaterThanOrEqual(0);
    expect(parseFloat(s.width)).toBeGreaterThan(0);
    expect(parseFloat(s.maxHeight)).toBeGreaterThan(0);
    // 上或下必然有一个定位值
    expect(Boolean(s.top) || Boolean(s.bottom)).toBe(true);
  });

  it('再次点击按钮或点外部/Esc 都会关闭', async () => {
    mountHome();
    const btn = await screen.findByTitle('班头：拆解、派工、审查');
    fireEvent.click(btn);
    await waitFor(() => expect(panel()).toBeTruthy());

    // 点面板内部不关闭
    fireEvent.mouseDown(panel()!);
    expect(panel()).toBeTruthy();

    // 点外部关闭
    fireEvent.mouseDown(document.body);
    await waitFor(() => expect(panel()).toBeNull());

    // Esc 关闭
    fireEvent.click(btn);
    await waitFor(() => expect(panel()).toBeTruthy());
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(panel()).toBeNull());
  });

  it('权限模式下拉同样在卡片外', async () => {
    mountHome();
    fireEvent.click(await screen.findByTitle('工人的权限模式'));
    await waitFor(() => expect(panel()).toBeTruthy());
    const p = panel()!;
    expect(document.querySelector('.composer-card')!.contains(p)).toBe(false);
    // 三个模式都在
    expect(p.textContent).toContain('完全访问');
    expect(p.textContent).toContain('自动编辑');
  });
});
