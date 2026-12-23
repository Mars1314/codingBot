// @vitest-environment jsdom
// 自动更新的界面：设置「关于」页显示版本和更新状态、可以手动检查；新版本下载好后侧栏出现「重启更新」，
// 有任务在跑时先问用户；网页版和老版本桌面端不显示这些。
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { setLang } from '../src/i18n';
import { AppProvider } from '../src/store';
import type { ModelInfo, ProviderInfo, Settings } from '../src/types';
import { readUpdateState, updateStatusText } from '../src/update';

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
const SETTINGS: Settings = {
  supervisor: { provider: 'p', modelId: 'm', thinkingLevel: 'off' },
  worker: { provider: 'p', modelId: 'm', thinkingLevel: 'off' },
  maxConcurrentTasks: 3,
  checkCommand: null,
  checkTimeoutSec: 300,
  customProviders: [],
  permissionMode: 'auto-edit',
  language: 'zh',
};
const READY = { status: 'ready', current: '0.6.0', latest: '0.7.1', percent: 100, releaseUrl: 'https://github.com/Mars1314/codingBot/releases/tag/v0.7.1' };

beforeEach(() => {
  globalThis.fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const u = String(url).split('?')[0];
    const routes: Record<string, () => unknown> = {
      'GET /api/settings': () => SETTINGS,
      'GET /api/models': () => MODELS,
      'GET /api/providers': () => PROVIDERS,
      'GET /api/tasks': () => [],
      'GET /api/projects': () => [],
    };
    const h = routes[`${method} ${u}`];
    return h ? new Response(JSON.stringify(h()), { status: 200 }) : new Response(JSON.stringify({ error: 'not mocked' }), { status: 404 });
  }) as typeof fetch;
  (globalThis as any).WebSocket = FakeWS;
  location.hash = '';
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as { codingbot?: unknown }).codingbot;
});

/** 假的桌面端：updateState 返回 initial；push 模拟主进程推来新状态（侧栏和关于页各自订阅） */
function fakeDesktop(initial: unknown, withUpdates = true) {
  const listeners = new Set<(s: unknown) => void>();
  const api = {
    isDesktop: true as const,
    platform: 'win32',
    setLanguage: vi.fn(async () => undefined),
    onQuitPrompt: () => () => undefined,
    onOpenTask: () => () => undefined,
    onBrowserAgentOpened: () => () => undefined,
    onBrowserState: () => () => undefined,
    browserActive: vi.fn(async () => ({ taskId: null })),
    browserScene: vi.fn(async () => ({ ok: true })),
    updateState: vi.fn(async () => initial),
    checkForUpdates: vi.fn(async () => initial),
    installUpdate: vi.fn(async (_confirmed: boolean): Promise<{ ok: boolean; busy?: number; error?: string }> => ({ ok: true })),
    onUpdateState: (cb: (s: unknown) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
  if (!withUpdates) {
    const old: Partial<typeof api> = { ...api };
    delete old.updateState;
    delete old.checkForUpdates;
    delete old.installUpdate;
    delete old.onUpdateState;
    (window as { codingbot?: unknown }).codingbot = old;
  } else {
    (window as { codingbot?: unknown }).codingbot = api;
  }
  const push = (s: unknown) =>
    act(() => {
      for (const l of listeners) l(s);
    });
  return { api, push };
}

const mount = () =>
  render(
    <AppProvider>
      <App />
    </AppProvider>,
  );

const openAbout = async () => {
  location.hash = '#/settings';
  mount();
  // 设置窗口是懒加载的，第一次导入在并行跑满时会超过默认的 1 秒
  fireEvent.click(await screen.findByRole('button', { name: '关于' }, { timeout: 5000 }));
};

describe('自动更新：状态和文字', () => {
  it('主进程发来的状态逐字段校验：缺字段的整条不要，乱的字段丢掉', () => {
    expect(readUpdateState(null)).toBeNull();
    expect(readUpdateState({ status: 'weird', current: '0.6.0' })).toBeNull();
    expect(readUpdateState({ status: 'ready' })).toBeNull();
    expect(
      readUpdateState({ status: 'downloading', current: '0.6.0', latest: '0.7.0', percent: 140.6, releaseUrl: 'https://evil.example/x', errorKind: 'nope' }),
    ).toEqual({ status: 'downloading', current: '0.6.0', latest: '0.7.0', percent: 100 });
  });

  it('文字跟着界面语言走', () => {
    const downloading = { status: 'downloading', current: '0.6.0', latest: '0.7.0', percent: 42 } as const;
    expect(updateStatusText(downloading)).toBe('正在下载新版本 0.7.0（42%）');
    setLang('en');
    expect(updateStatusText(downloading)).toBe('Downloading version 0.7.0 (42%)');
    expect(updateStatusText({ status: 'error', current: '0.6.0', errorKind: 'no-release' })).toBe('No release on GitHub has update information yet');
    expect(updateStatusText({ status: 'error', current: '0.6.0', errorKind: 'other', error: 'boom' })).toBe('Update check failed: boom');
    expect(updateStatusText({ status: 'disabled', current: '0.6.0', disabled: 'dev' })).toBe("Development builds don't check for updates");
  });
});

describe('自动更新：界面', () => {
  it('关于页：显示版本和检查结果，可以手动检查，主进程推来的进度马上显示', async () => {
    const { api, push } = fakeDesktop({ status: 'none', current: '0.6.0', checkedAt: Date.UTC(2026, 11, 23, 8, 0) });
    await openAbout();
    expect(await screen.findByText('码班 0.6.0')).toBeTruthy();
    expect(screen.getByText(/^已经是最新版本（.+ 检查）$/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '检查更新' }));
    await waitFor(() => expect(api.checkForUpdates).toHaveBeenCalledTimes(1));

    push({ status: 'downloading', current: '0.6.0', latest: '0.7.1', percent: 42 });
    expect(await screen.findByText('正在下载新版本 0.7.1（42%）')).toBeTruthy();
    // 下载中不能再点检查
    expect((screen.getByRole('button', { name: '检查更新' }) as HTMLButtonElement).disabled).toBe(true);

    push(READY);
    expect(await screen.findByText('新版本 0.7.1 已下载好：现在重启就能用上，不重启的话下次退出时自动安装')).toBeTruthy();
    expect(screen.getByRole('link', { name: '查看发布说明' }).getAttribute('href')).toBe(READY.releaseUrl);
    fireEvent.click(screen.getByRole('button', { name: '重启并更新' }));
    await waitFor(() => expect(api.installUpdate).toHaveBeenCalledWith(false));
  });

  it('下载好后侧栏出现「重启更新」；有任务在跑时先问，确认了才带 confirmed 重试', async () => {
    const { api } = fakeDesktop(READY);
    api.installUpdate.mockResolvedValueOnce({ ok: false, busy: 2 }).mockResolvedValueOnce({ ok: true });
    const ask = vi.fn(() => true);
    vi.stubGlobal('confirm', ask);
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '重启并更新到 0.7.1' }));
    await waitFor(() => expect(api.installUpdate).toHaveBeenCalledTimes(2));
    expect(api.installUpdate.mock.calls.map((c) => c[0])).toEqual([false, true]);
    expect(ask).toHaveBeenCalledWith(expect.stringContaining('有 2 个任务正在进行'));
  });

  it('用户不同意重启就不装', async () => {
    const { api } = fakeDesktop(READY);
    api.installUpdate.mockResolvedValue({ ok: false, busy: 1 });
    const ask = vi.fn(() => false);
    vi.stubGlobal('confirm', ask);
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '重启并更新到 0.7.1' }));
    await waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    expect(api.installUpdate).toHaveBeenCalledTimes(1);
  });

  it('还没下载好时侧栏没有重启按钮', async () => {
    fakeDesktop({ status: 'downloading', current: '0.6.0', latest: '0.7.1', percent: 10 });
    mount();
    expect(await screen.findByText('开始一项新任务')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /重启并更新到/ })).toBeNull();
  });

  it('网页版：关于页说明没有自动更新', async () => {
    await openAbout();
    expect(await screen.findByText('网页版没有自动更新：桌面版会自动检查 GitHub 上的新版本。')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /重启并更新到/ })).toBeNull();
  });

  it('老版本桌面端（主进程没有更新接口）：关于页让用户去 GitHub 下载', async () => {
    fakeDesktop(null, false);
    await openAbout();
    expect(await screen.findByText('这个版本的桌面端还不能自动更新，请到 GitHub 下载新版安装包。')).toBeTruthy();
  });
});
