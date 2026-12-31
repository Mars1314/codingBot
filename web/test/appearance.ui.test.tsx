// @vitest-environment jsdom
// 外观（主题、字体、字号）：applyAppearance 的纯逻辑、设置里「外观」页签切换主题/字体/字号、桌面版只把偏好报给主进程。
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { APPEARANCE_CACHE_KEY, DEFAULT_APPEARANCE, applyAppearance, resolveTheme } from '../src/appearance';
import { setLang } from '../src/i18n';
import { AppProvider } from '../src/store';
import type { ModelInfo, ProviderInfo, Settings } from '../src/types';

interface Call {
  method: string;
  url: string;
  body: any;
}
let calls: Call[];
let settings: Settings;
/** /api/fonts 返回的字体列表（空 = 界面退回手填字体名） */
let fontList: string[];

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
  appearance: { ...DEFAULT_APPEARANCE },
});

const mockMatchMedia = (dark: boolean) => {
  (window as unknown as { matchMedia: unknown }).matchMedia = vi.fn().mockImplementation((q: string) => ({
    matches: q.includes('dark') ? dark : !dark,
    media: q,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
  }));
};

/** jsdom 默认的 <head> 里没有 theme-color，补一个（真实页面由 index.html 提供） */
const ensureThemeColorMeta = () => {
  let meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement('meta');
    meta.setAttribute('name', 'theme-color');
    document.head.appendChild(meta);
  }
};

beforeEach(() => {
  calls = [];
  settings = base();
  fontList = [];
  setLang('en');
  mockMatchMedia(true);
  ensureThemeColorMeta();
  localStorage.removeItem(APPEARANCE_CACHE_KEY);
  document.documentElement.classList.remove('light', 'dark');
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
      'GET /api/fonts': () => ({ fonts: fontList }),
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
  delete (window as unknown as { matchMedia?: unknown }).matchMedia;
  localStorage.removeItem(APPEARANCE_CACHE_KEY);
});

const mount = () =>
  render(
    <AppProvider>
      <App />
    </AppProvider>,
  );

describe('applyAppearance', () => {
  it('跟随系统：系统深色时是 dark，系统亮色时是 light', () => {
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
    expect(resolveTheme('light', true)).toBe('light');
    expect(resolveTheme('dark', false)).toBe('dark');
  });

  it('写根元素类名、字体变量、字号缩放、theme-color，并写缓存', () => {
    mockMatchMedia(false);
    const r = applyAppearance({ theme: 'system', fontUi: 'Microsoft YaHei', fontMono: 'JetBrains Mono', fontUiSize: 16, fontMonoSize: 15 });
    expect(r.resolved).toBe('light');
    const html = document.documentElement;
    expect(html.classList.contains('light')).toBe(true);
    expect(html.classList.contains('dark')).toBe(false);
    expect(html.style.getPropertyValue('--ui-scale')).toBe(String(Math.round((16 / 14) * 1000) / 1000));
    expect(html.style.getPropertyValue('--code-scale')).toBe('1.2');
    expect(html.style.getPropertyValue('--font-sans')).toContain('"Microsoft YaHei"');
    expect(html.style.getPropertyValue('--font-mono')).toContain('"JetBrains Mono"');
    expect(html.style.getPropertyValue('--font-mono')).toContain('Microsoft YaHei UI');
    const meta = document.querySelector('meta[name="theme-color"]');
    expect(meta?.getAttribute('content')).toBe('#f6f7f9');
    const cached = JSON.parse(localStorage.getItem(APPEARANCE_CACHE_KEY)!);
    expect(cached.theme).toBe('system');
    expect(cached.fontUi).toBe('Microsoft YaHei');
  });

  it('空字体回到默认栈', () => {
    applyAppearance({ theme: 'dark', fontUi: '', fontMono: '' });
    const html = document.documentElement;
    expect(html.classList.contains('dark')).toBe(true);
    expect(html.style.getPropertyValue('--font-sans')).toContain('system-ui');
    expect(html.style.getPropertyValue('--font-mono')).toContain('Consolas');
    expect(html.style.getPropertyValue('--ui-scale')).toBe('1');
    expect(document.querySelector('meta[name="theme-color"]')?.getAttribute('content')).toBe('#0c1118');
  });
});

describe('设置 → 外观', () => {
  it('切主题立即生效、写进设置；缩放、字体和字号也保存', async () => {
    mount();
    await screen.findByText('Start a new task');
    fireEvent.click(await screen.findByText(/Settings$/));
    fireEvent.click(await screen.findByRole('button', { name: 'Appearance' }));
    // 默认跟随系统 + 系统是深色 → dark
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Light' }));
    await waitFor(() => expect(document.documentElement.classList.contains('light')).toBe(true));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT' && c.body?.appearance?.theme === 'light')).toBe(true));
    expect(settings.appearance?.theme).toBe('light');

    // 没拿到本机字体列表时：字体退回手填输入框
    const uiFont = screen.getByLabelText(/UI font$/) as HTMLInputElement;
    fireEvent.change(uiFont, { target: { value: 'Microsoft YaHei' } });
    expect(document.documentElement.style.getPropertyValue('--font-sans')).toContain('"Microsoft YaHei"');
    await waitFor(() => expect(settings.appearance?.fontUi).toBe('Microsoft YaHei'));

    // 用户界面缩放：100% → 110% → 120%，步长 10%
    expect(screen.getByText('100%')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in interface' }));
    expect(screen.getByText('110%')).toBeTruthy();
    await waitFor(() => expect(settings.appearance?.fontUiSize).toBe(15.4));
    expect(document.documentElement.style.getPropertyValue('--ui-scale')).toBe('1.1');
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in interface' }));
    expect(screen.getByText('120%')).toBeTruthy();
    await waitFor(() => expect(settings.appearance?.fontUiSize).toBe(16.8));
    fireEvent.click(screen.getByRole('button', { name: 'Zoom out interface' }));
    expect(screen.getByText('110%')).toBeTruthy();

    // 代码字号：数字输入框 + − / + 按钮（步长 0.5）
    const monoSize = screen.getByLabelText('Code font size') as HTMLInputElement;
    fireEvent.change(monoSize, { target: { value: '14' } });
    await waitFor(() => expect(settings.appearance?.fontMonoSize).toBe(14));
    fireEvent.click(screen.getByRole('button', { name: 'Increase code font size' }));
    expect((screen.getByLabelText('Code font size') as HTMLInputElement).value).toBe('14.5');
    await waitFor(() => expect(settings.appearance?.fontMonoSize).toBe(14.5));
    fireEvent.click(screen.getByRole('button', { name: 'Decrease code font size' }));
    expect((screen.getByLabelText('Code font size') as HTMLInputElement).value).toBe('14');
    await waitFor(() => expect(settings.appearance?.fontMonoSize).toBe(14));

    // 小数输入中间态：敲到 15. 先不生效，也不把输入框里的字吞掉；敲完 15.5 才保存
    const box = screen.getByLabelText('Code font size') as HTMLInputElement;
    fireEvent.change(box, { target: { value: '15.' } });
    expect(box.value).toBe('15.');
    expect(settings.appearance?.fontMonoSize).toBe(14);
    fireEvent.change(box, { target: { value: '15.5' } });
    await waitFor(() => expect(settings.appearance?.fontMonoSize).toBe(15.5));
    expect(box.value).toBe('15.5');

    fireEvent.click(screen.getByRole('button', { name: 'Reset to defaults' }));
    await waitFor(() => expect(settings.appearance).toEqual(DEFAULT_APPEARANCE));
    // 保存后会重新读设置，界面上的缩放比例随后才回到默认值
    await waitFor(() => expect(document.documentElement.style.getPropertyValue('--ui-scale')).toBe('1'));
    expect(screen.getByText('100%')).toBeTruthy();
  });

  it('字体下拉：列出本机字体（按名字搜索、选中即生效）', async () => {
    fontList = ['Arial', 'JetBrains Mono', 'Microsoft YaHei', 'YouYuan'];
    mount();
    await screen.findByText('Start a new task');
    fireEvent.click(await screen.findByText(/Settings$/));
    fireEvent.click(await screen.findByRole('button', { name: 'Appearance' }));
    const combo = await screen.findByRole('button', { name: 'UI font' });
    await waitFor(() => expect(combo.getAttribute('aria-haspopup')).toBe('listbox'));
    fireEvent.click(combo);
    const listbox = await screen.findByRole('listbox', { name: 'UI font' });
    expect(listbox.textContent).toContain('Microsoft YaHei');
    expect(listbox.textContent).toContain('YouYuan');

    // 搜索过滤
    fireEvent.change(screen.getByLabelText('Search fonts'), { target: { value: 'yahei' } });
    expect(screen.queryByRole('option', { name: /Arial/ })).toBeNull();
    fireEvent.click(screen.getByRole('option', { name: /Microsoft YaHei/ }));
    expect(document.documentElement.style.getPropertyValue('--font-sans')).toContain('"Microsoft YaHei"');
    await waitFor(() => expect(settings.appearance?.fontUi).toBe('Microsoft YaHei'));

    // 清除按钮回到默认字体
    fireEvent.click(screen.getByRole('button', { name: 'Use default font' }));
    await waitFor(() => expect(settings.appearance?.fontUi).toBe(''));
  });

  it('切到别的分类时，防抖里还没发出去的改动会立刻补发', async () => {
    mount();
    await screen.findByText('Start a new task');
    fireEvent.click(await screen.findByText(/Settings$/));
    fireEvent.click(await screen.findByRole('button', { name: 'Appearance' }));
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in interface' }));
    // 不到 300ms 就切走：面板卸载时把这次改动补发出去
    fireEvent.click(screen.getByRole('button', { name: 'Models' }));
    await waitFor(() => expect(settings.appearance?.fontUiSize).toBe(15.4));
  });

  it('Ctrl + = / Ctrl + - 调整界面缩放（输入框里不触发）', async () => {
    mount();
    await screen.findByText('Start a new task');
    fireEvent.keyDown(window, { key: '=', ctrlKey: true });
    await waitFor(() => expect(settings.appearance?.fontUiSize).toBe(15.4));
    expect(document.documentElement.style.getPropertyValue('--ui-scale')).toBe('1.1');
    fireEvent.keyDown(window, { key: '-', ctrlKey: true });
    await waitFor(() => expect(settings.appearance?.fontUiSize).toBe(14));
    // 在输入框里按 Ctrl + = 不拦截
    const input = document.createElement('input');
    document.body.appendChild(input);
    fireEvent.keyDown(input, { key: '=', ctrlKey: true });
    expect(settings.appearance?.fontUiSize).toBe(14);
    input.remove();
  });

  it('桌面版：只把偏好值（不是解析后的深浅）报给主进程', async () => {
    const setTheme = vi.fn(async () => 'light');
    (window as { codingbot?: unknown }).codingbot = {
      isDesktop: true,
      platform: 'win32',
      setTheme,
      onQuitPrompt: () => () => undefined,
      onOpenTask: () => () => undefined,
      onBrowserAgentOpened: () => () => undefined,
      onBrowserState: () => () => undefined,
      browserActive: vi.fn(async () => ({ taskId: null })),
      browserScene: vi.fn(async () => ({ ok: true })),
    };
    settings = { ...base(), appearance: { ...DEFAULT_APPEARANCE, theme: 'system' } };
    mount();
    await screen.findByText('Start a new task');
    await waitFor(() => expect(setTheme).toHaveBeenCalledWith('system'));
    expect(setTheme).not.toHaveBeenCalledWith('dark');
    expect(setTheme).not.toHaveBeenCalledWith('light');
  });
});
