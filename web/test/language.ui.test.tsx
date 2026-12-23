// @vitest-environment jsdom
// 界面语言：默认英文，设置里切中文立即生效并存进设置；设置里存的语言启动时就生效；桌面版收到通知。
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { getLang, setLang } from '../src/i18n';
import { AppProvider } from '../src/store';
import type { ModelInfo, ProviderInfo, Settings } from '../src/types';

interface Call {
  method: string;
  url: string;
  body: any;
}
let calls: Call[];
let settings: Settings;

class FakeWS {
  static OPEN = 1;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((m: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor() {
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.();
    }, 0);
  }
  send() {}
  close() {
    this.readyState = 3;
  }
}

const MODELS: ModelInfo[] = [
  { provider: 'p', providerName: 'Provider', id: 'm', name: 'Model', reasoning: false, thinkingLevels: ['off'], cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, hasAuth: true },
];
const PROVIDERS: ProviderInfo[] = [{ id: 'p', name: 'Provider', hasKey: true, keyMask: 'sk-…1234', custom: false }];
const base = (): Settings => ({
  supervisor: { provider: 'p', modelId: 'm', thinkingLevel: 'off' },
  worker: { provider: 'p', modelId: 'm', thinkingLevel: 'off' },
  maxConcurrentTasks: 3,
  checkCommand: null,
  checkTimeoutSec: 300,
  customProviders: [],
  permissionMode: 'auto-edit',
  language: 'en',
});

beforeEach(() => {
  calls = [];
  settings = base();
  setLang('en');
  globalThis.fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const u = String(url).split('?')[0];
    calls.push({ method, url: u, body });
    const routes: Record<string, () => unknown> = {
      'GET /api/settings': () => settings,
      'GET /api/models': () => MODELS,
      'GET /api/providers': () => PROVIDERS,
      'GET /api/tasks': () => [],
      'GET /api/projects': () => [],
      'PUT /api/settings': () => {
        settings = { ...settings, ...body };
        return settings;
      },
    };
    const h = routes[`${method} ${u}`];
    return h ? new Response(JSON.stringify(h()), { status: 200 }) : new Response(JSON.stringify({ error: 'not mocked' }), { status: 404 });
  }) as typeof fetch;
  (globalThis as any).WebSocket = FakeWS;
  location.hash = '';
});
afterEach(() => {
  cleanup();
  delete (window as { codingbot?: unknown }).codingbot;
});

const mount = () =>
  render(
    <AppProvider>
      <App />
    </AppProvider>,
  );

describe('界面语言', () => {
  it('默认英文：首页、侧栏、输入框都是英文', async () => {
    mount();
    expect(await screen.findByText('Start a new task')).toBeTruthy();
    expect(screen.getByText('New task')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/开始一项新任务|新建任务/);
    expect(document.documentElement.lang).toBe('en');
  });

  it('设置里切到中文：立即生效、存进设置，再切回英文也一样', async () => {
    mount();
    fireEvent.click(await screen.findByText(/Settings$/));
    const picker = (await screen.findByLabelText('Language')) as HTMLSelectElement;
    expect(picker.value).toBe('en');
    fireEvent.change(picker, { target: { value: 'zh' } });
    expect(await screen.findByText('开始一项新任务')).toBeTruthy();
    expect(screen.getByRole('dialog', { name: '设置' })).toBeTruthy();
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT' && c.url === '/api/settings' && c.body.language === 'zh')).toBe(true));
    // 只改语言，其它设置原样带上
    const put = calls.find((c) => c.method === 'PUT' && c.url === '/api/settings')!;
    expect(put.body.supervisor).toEqual(base().supervisor);
    expect(document.documentElement.lang).toBe('zh-CN');

    fireEvent.change(screen.getByLabelText('界面语言'), { target: { value: 'en' } });
    expect(await screen.findByText('Start a new task')).toBeTruthy();
    await waitFor(() => expect(settings.language).toBe('en'));
  });

  it('设置里存的是中文时，启动就按中文显示', async () => {
    settings = { ...base(), language: 'zh' };
    mount();
    expect(await screen.findByText('开始一项新任务')).toBeTruthy();
    expect(getLang()).toBe('zh');
  });

  it('保存失败时退回原来的语言并提示', async () => {
    mount();
    fireEvent.click(await screen.findByText(/Settings$/));
    const original = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'PUT') return new Response(JSON.stringify({ error: 'disk full' }), { status: 500 });
      return original(url as RequestInfo, init);
    }) as typeof fetch;
    fireEvent.change(await screen.findByLabelText('Language'), { target: { value: 'zh' } });
    expect(await screen.findByText(/Could not switch language/)).toBeTruthy();
    expect(getLang()).toBe('en');
  });

  it('桌面版：语言变了告诉主进程（托盘菜单、对话框跟着换）', async () => {
    const setLanguage = vi.fn(async () => undefined);
    (window as { codingbot?: unknown }).codingbot = {
      isDesktop: true,
      platform: 'win32',
      setLanguage,
      onQuitPrompt: () => () => undefined,
      onOpenTask: () => () => undefined,
      onBrowserAgentOpened: () => () => undefined,
      onBrowserState: () => () => undefined,
      browserActive: vi.fn(async () => ({ taskId: null })),
      browserScene: vi.fn(async () => ({ ok: true })),
    };
    mount();
    await waitFor(() => expect(setLanguage).toHaveBeenCalledWith('en'));
    fireEvent.click(await screen.findByText(/Settings$/));
    fireEvent.change(await screen.findByLabelText('Language'), { target: { value: 'zh' } });
    await waitFor(() => expect(setLanguage).toHaveBeenLastCalledWith('zh'));
  });
});
