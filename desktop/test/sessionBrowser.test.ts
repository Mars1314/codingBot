// 会话浏览器里与 Electron 无关的纯函数：分区命名和网址校验。
// 这里钉死「每个会话一个独立分区、不同会话绝不共用」以及「只允许 http/https」两条底线。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeAddressInput, normalizeHttpUrl, partitionName, SessionBrowserManager } from '../src/sessionBrowser';

// 最小的 Electron 替身：只实现会话浏览器用到的接口，记录窗口尺寸、脚本在哪个 webContents 上跑。
const h = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void;

  interface FakeWc {
    _url: string;
    _scripts: string[];
    _opts: Record<string, unknown>;
    on: (event: string, fn: Listener) => FakeWc;
    removeListener: (event: string, fn: Listener) => FakeWc;
    emit: (event: string, ...args: unknown[]) => void;
    isDestroyed: () => boolean;
    setWindowOpenHandler: () => void;
    loadURL: (url: string) => Promise<void>;
    getURL: () => string;
    getTitle: () => string;
    executeJavaScript: (code: string) => Promise<unknown>;
    capturePage: () => Promise<{ toPNG: () => Buffer }>;
    close: () => void;
    navigationHistory: { canGoBack: () => boolean; canGoForward: () => boolean };
  }

  interface FakeWin {
    opts: Record<string, unknown>;
    webContents: FakeWc;
    contentSize: [number, number] | null;
    destroyed: boolean;
    contentView: { children: unknown[]; removeChildView: (view: unknown) => void };
    setContentSize: (width: number, height: number) => void;
    isDestroyed: () => boolean;
    destroy: () => void;
    on: () => void;
  }

  const makeWc = (opts: Record<string, unknown> = {}): FakeWc => {
    const listeners = new Map<string, Listener[]>();
    const wc: FakeWc = {
      _url: '',
      _scripts: [],
      _opts: opts,
      on(event, fn) {
        const list = listeners.get(event) ?? [];
        list.push(fn);
        listeners.set(event, list);
        return wc;
      },
      removeListener(event, fn) {
        const list = listeners.get(event) ?? [];
        const i = list.indexOf(fn);
        if (i >= 0) list.splice(i, 1);
        return wc;
      },
      emit(event, ...args) {
        for (const fn of listeners.get(event) ?? []) fn(...args);
      },
      isDestroyed: () => false,
      setWindowOpenHandler: () => undefined,
      loadURL: async (url) => {
        wc._url = url;
      },
      getURL: () => wc._url,
      getTitle: () => '测试页面',
      executeJavaScript: async (code) => {
        wc._scripts.push(code);
        return { url: wc._url, title: '测试页面', ok: true, issues: [], counts: { elements: 3, clickable: 1, textLen: 10, viewport: 1600 } };
      },
      capturePage: async () => ({ toPNG: () => Buffer.from('') }),
      close: () => undefined,
      navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    };
    return wc;
  };

  const wins: FakeWin[] = [];
  const viewWcs: FakeWc[] = [];

  class BrowserWindow implements FakeWin {
    opts: Record<string, unknown>;
    webContents: FakeWc;
    contentSize: [number, number] | null = null;
    destroyed = false;
    contentView = { children: [] as unknown[], removeChildView: (_view: unknown) => undefined };
    constructor(opts: Record<string, unknown> = {}) {
      this.opts = opts;
      this.webContents = makeWc((opts.webPreferences as Record<string, unknown>) ?? {});
      wins.push(this);
    }
    setContentSize(width: number, height: number): void {
      this.contentSize = [width, height];
    }
    isDestroyed(): boolean {
      return this.destroyed;
    }
    destroy(): void {
      this.destroyed = true;
    }
    loadURL(url: string): Promise<void> {
      return this.webContents.loadURL(url);
    }
    on(): void {
      /* 主窗口事件用不到 */
    }
  }

  class WebContentsView {
    webContents: FakeWc;
    constructor(opts: Record<string, unknown> = {}) {
      this.webContents = makeWc((opts.webPreferences as Record<string, unknown>) ?? {});
      viewWcs.push(this.webContents);
    }
    setBackgroundColor(): void {}
    setBounds(): void {}
    setVisible(): void {}
    getVisible(): boolean {
      return true;
    }
    getBounds() {
      return { x: 0, y: 0, width: 0, height: 0 };
    }
  }

  return { wins, viewWcs, BrowserWindow, WebContentsView };
});

vi.mock('electron', () => ({ BrowserWindow: h.BrowserWindow, WebContentsView: h.WebContentsView }));

describe('partitionName', () => {
  it('每个会话一个独立分区，两个会话不会共用同一份 Cookie', () => {
    const a = partitionName('t_abc123');
    const b = partitionName('t_def456');
    expect(a).toBe('persist:codingbot-browser-t_abc123');
    expect(b).not.toBe(a);
  });

  it('同一会话每次得到同一个分区（重启后登录态还在）', () => {
    expect(partitionName('t_same')).toBe(partitionName('t_same'));
  });

  it('去掉不安全字符，不能借 id 注入别的分区路径', () => {
    expect(partitionName('t_../x y')).toBe('persist:codingbot-browser-t_xy');
    expect(() => partitionName('../')).toThrow();
    expect(() => partitionName('')).toThrow();
  });
});

describe('normalizeHttpUrl', () => {
  it('接受 http 和 https', () => {
    expect(normalizeHttpUrl('http://127.0.0.1:5173')).toBe('http://127.0.0.1:5173/');
    expect(normalizeHttpUrl(' https://example.com/a?b=1 ')).toBe('https://example.com/a?b=1');
  });

  it('拒绝 file: / javascript: / 空值，避免把本地文件带进浏览器', () => {
    expect(() => normalizeHttpUrl('file:///C:/Windows/win.ini')).toThrow();
    expect(() => normalizeHttpUrl('javascript:alert(1)')).toThrow();
    expect(() => normalizeHttpUrl('')).toThrow();
    expect(() => normalizeHttpUrl('example.com')).toThrow();
  });
});

describe('normalizeAddressInput', () => {
  it('地址栏输入没写协议时补 https，写了 http 就照原样', () => {
    expect(normalizeAddressInput('example.com/a')).toBe('https://example.com/a');
    expect(normalizeAddressInput(' http://localhost:3000 ')).toBe('http://localhost:3000/');
  });

  it('空值和非 http/https 协议一律拒绝', () => {
    expect(() => normalizeAddressInput('   ')).toThrow();
    expect(() => normalizeAddressInput('javascript:alert(1)')).toThrow();
    expect(() => normalizeAddressInput('file:///C:/a.txt')).toThrow();
  });
});

describe('SessionBrowserManager.inspect', () => {
  beforeEach(() => {
    h.wins.length = 0;
    h.viewWcs.length = 0;
  });

  it('在请求尺寸的隐藏窗口里审查，脚本不跑在界面里的视图上', async () => {
    const manager = new SessionBrowserManager({ onEvent: () => undefined });
    const out = await manager.inspect('t_audit', {
      url: 'http://127.0.0.1:5173/',
      width: 1600,
      height: 1000,
      waitMs: 0,
      script: 'AUDIT_SCRIPT',
    });

    // 只应该创建一个隐藏窗口，而不是复用主窗口里的 WebContentsView
    expect(h.wins).toHaveLength(1);
    const win = h.wins[0];
    expect(win.opts.width).toBe(1600);
    expect(win.opts.height).toBe(1000);
    // 内容区正好是要求的尺寸，不能把窗口边框算进去
    expect(win.contentSize).toEqual([1600, 1000]);
    // 跟会话共用分区，登录态一致
    expect((win.webContents._opts as { partition?: string }).partition).toBe('persist:codingbot-browser-t_audit');
    // 脚本跑在隐藏窗口的 webContents 上，而不是界面里的视图
    expect(win.webContents._scripts).toContain('AUDIT_SCRIPT');
    expect(h.viewWcs[0]._scripts).not.toContain('AUDIT_SCRIPT');
    // 审查完就把窗口销毁
    expect(win.destroyed).toBe(true);
    expect(out.counts.viewport).toBe(1600);
  });

  it('没传尺寸时用 1280×900，可见视图仍然打开同一地址', async () => {
    const manager = new SessionBrowserManager({ onEvent: () => undefined });
    await manager.inspect('t_default', { url: 'http://127.0.0.1:5173/', waitMs: 0, script: 'AUDIT_SCRIPT' });

    expect(h.wins[0].contentSize).toEqual([1280, 900]);
    expect(h.viewWcs[0]._url).toBe('http://127.0.0.1:5173/');
  });
});
