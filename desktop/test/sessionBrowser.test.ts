// 会话浏览器：分区命名、网址校验，以及标签页归属、显示 / 隐藏、权限这些不靠真 Electron 也能钉住的规则。
// 这里钉死几条底线：每个会话一个独立分区、不同会话绝不共用；只允许 http/https；
// 并行的操作者各用各的标签页；不显示的标签页只设成不可见，绝不摘下来（摘下来以后截图和点击都会失效）。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeAddressInput, normalizeHttpUrl, partitionName, SessionBrowserManager } from '../src/sessionBrowser';

// 最小的 Electron 替身：只实现会话浏览器用到的接口，记录窗口尺寸、脚本在哪个 webContents 上跑、视图挂在哪。
const h = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void;

  interface FakeSession {
    permissionHandler: ((wc: unknown, permission: string, cb: (ok: boolean) => void) => void) | null;
    setPermissionRequestHandler: (fn: FakeSession['permissionHandler']) => void;
    setPermissionCheckHandler: (fn: unknown) => void;
  }

  interface FakeWc {
    _url: string;
    _scripts: string[];
    _opts: Record<string, unknown>;
    _cdp: Array<{ method: string; params: unknown }>;
    _openHandler: ((d: { url: string }) => { action: string }) | null;
    session: FakeSession;
    debugger: { attach: () => void; isAttached: () => boolean; sendCommand: (m: string, p?: unknown) => Promise<unknown> };
    on: (event: string, fn: Listener) => FakeWc;
    removeListener: (event: string, fn: Listener) => FakeWc;
    emit: (event: string, ...args: unknown[]) => void;
    isDestroyed: () => boolean;
    isLoading: () => boolean;
    setWindowOpenHandler: (fn: FakeWc['_openHandler']) => void;
    loadURL: (url: string) => Promise<void>;
    getURL: () => string;
    getTitle: () => string;
    executeJavaScript: (code: string) => Promise<unknown>;
    executeJavaScriptInIsolatedWorld: (world: number, scripts: Array<{ code: string }>) => Promise<unknown>;
    capturePage: () => Promise<{ toPNG: () => Buffer; isEmpty: () => boolean }>;
    close: () => void;
    stop: () => void;
    reload: () => void;
    navigationHistory: { canGoBack: () => boolean; canGoForward: () => boolean; goBack: () => void; goForward: () => void };
  }

  const sessions = new Map<string, FakeSession>();
  const sessionFor = (partition: string): FakeSession => {
    let s = sessions.get(partition);
    if (!s) {
      const created: FakeSession = {
        permissionHandler: null,
        setPermissionRequestHandler: (fn) => {
          created.permissionHandler = fn;
        },
        setPermissionCheckHandler: () => undefined,
      };
      s = created;
      sessions.set(partition, s);
    }
    return s;
  };

  const makeWc = (opts: Record<string, unknown> = {}): FakeWc => {
    const listeners = new Map<string, Listener[]>();
    let attached = false;
    const wc: FakeWc = {
      _url: '',
      _scripts: [],
      _opts: opts,
      _cdp: [],
      _openHandler: null,
      session: sessionFor(String(opts.partition ?? 'default')),
      debugger: {
        attach: () => {
          attached = true;
        },
        isAttached: () => attached,
        sendCommand: async (method, params) => {
          wc._cdp.push({ method, params });
          return {};
        },
      },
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
      isLoading: () => false,
      setWindowOpenHandler: (fn) => {
        wc._openHandler = fn;
      },
      loadURL: async (url) => {
        wc._url = url;
      },
      getURL: () => wc._url,
      getTitle: () => '测试页面',
      executeJavaScript: async (code) => {
        wc._scripts.push(code);
        return { url: wc._url, title: '测试页面', ok: true, issues: [], counts: { elements: 3, clickable: 1, textLen: 10, viewport: 1600 } };
      },
      executeJavaScriptInIsolatedWorld: async (_world, scripts) => {
        const code = scripts[0]?.code ?? '';
        wc._scripts.push(code);
        if (code.includes('return S.mut;')) return 1;
        if (code.includes('offView')) {
          return {
            url: wc._url,
            title: '测试页面',
            viewport: { width: 1280, height: 900 },
            scroll: { y: 0, height: 900 },
            items: [{ ref: 1, role: 'button', name: '提交' }],
            total: 1,
            text: '正文',
            focused: '',
          };
        }
        return null;
      },
      capturePage: async () => ({ toPNG: () => Buffer.from(''), isEmpty: () => true }),
      close: () => undefined,
      stop: () => undefined,
      reload: () => undefined,
      navigationHistory: { canGoBack: () => false, canGoForward: () => false, goBack: () => undefined, goForward: () => undefined },
    };
    return wc;
  };

  const wins: FakeWin[] = [];
  const views: WebContentsView[] = [];

  interface FakeWin {
    opts: Record<string, unknown>;
    webContents: FakeWc;
    contentSize: [number, number] | null;
    destroyed: boolean;
    visible: boolean;
    contentView: { children: unknown[]; addChildView: (v: unknown) => void; removeChildView: (v: unknown) => void; removed: unknown[] };
    setContentSize: (width: number, height: number) => void;
    isDestroyed: () => boolean;
    isVisible: () => boolean;
    destroy: () => void;
    on: () => void;
  }

  class BrowserWindow implements FakeWin {
    opts: Record<string, unknown>;
    webContents: FakeWc;
    contentSize: [number, number] | null = null;
    destroyed = false;
    visible = true;
    contentView = {
      children: [] as unknown[],
      removed: [] as unknown[],
      addChildView: (v: unknown) => {
        const i = this.contentView.children.indexOf(v);
        if (i >= 0) this.contentView.children.splice(i, 1);
        this.contentView.children.push(v);
      },
      removeChildView: (v: unknown) => {
        this.contentView.removed.push(v);
        const i = this.contentView.children.indexOf(v);
        if (i >= 0) this.contentView.children.splice(i, 1);
      },
    };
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
    isVisible(): boolean {
      return this.visible;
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
    visible = true;
    bounds = { x: 0, y: 0, width: 0, height: 0 };
    constructor(opts: Record<string, unknown> = {}) {
      this.webContents = makeWc((opts.webPreferences as Record<string, unknown>) ?? {});
      views.push(this);
    }
    setBackgroundColor(): void {}
    setBounds(b: { x: number; y: number; width: number; height: number }): void {
      this.bounds = { ...b };
    }
    setVisible(v: boolean): void {
      this.visible = v;
    }
    getVisible(): boolean {
      return this.visible;
    }
    getBounds() {
      return this.bounds;
    }
  }

  return { wins, views, sessions, BrowserWindow, WebContentsView };
});

vi.mock('electron', () => ({
  BrowserWindow: h.BrowserWindow,
  WebContentsView: h.WebContentsView,
  nativeImage: { createFromBuffer: () => ({ isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }) }) },
}));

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

  it('本机地址没写协议时补 http（本地开发服务一般没有证书）', () => {
    expect(normalizeAddressInput('localhost:5173')).toBe('http://localhost:5173/');
    expect(normalizeAddressInput('127.0.0.1:3737/x')).toBe('http://127.0.0.1:3737/x');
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
    h.views.length = 0;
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

    // 只应该创建一个隐藏窗口，而不是复用主窗口里的视图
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
    expect(h.views[0].webContents._scripts).not.toContain('AUDIT_SCRIPT');
    // 审查完就把窗口销毁
    expect(win.destroyed).toBe(true);
    expect(out.counts.viewport).toBe(1600);
  });

  it('没传尺寸时用 1280×900，可见标签页仍然打开同一地址', async () => {
    const manager = new SessionBrowserManager({ onEvent: () => undefined });
    await manager.inspect('t_default', { url: 'http://127.0.0.1:5173/', waitMs: 0, script: 'AUDIT_SCRIPT' });

    expect(h.wins[0].contentSize).toEqual([1280, 900]);
    expect(h.views[0].webContents._url).toBe('http://127.0.0.1:5173/');
  });
});

describe('标签页按操作者分开', () => {
  beforeEach(() => {
    h.wins.length = 0;
    h.views.length = 0;
  });

  const setup = () => {
    const main = new h.BrowserWindow();
    const opened: string[] = [];
    const manager = new SessionBrowserManager({ onEvent: () => undefined, agentOpened: (id) => opened.push(id) });
    manager.bindMainWindow(() => main as never);
    return { main, manager, opened };
  };

  it('两个并行的工人各开各的标签页，不会互相把页面切走', async () => {
    const { manager } = setup();
    const a = await manager.act({ taskId: 't_tabs01', action: 'open', url: 'http://127.0.0.1:1/a', actor: { scope: 'worker', runId: 'r1', label: '工人·甲' } });
    const b = await manager.act({ taskId: 't_tabs01', action: 'open', url: 'http://127.0.0.1:1/b', actor: { scope: 'worker', runId: 'r2', label: '工人·乙' } });
    expect(a.tabId).not.toBe(b.tabId);
    // 面板跟着最近动手的人走
    expect(manager.getState('t_tabs01').activeTabId).toBe(b.tabId);
    // 工人甲再操作时仍然在自己的页面上，面板切回它的标签页
    const again = await manager.act({ taskId: 't_tabs01', action: 'snapshot', actor: { scope: 'worker', runId: 'r1' } });
    expect(again.tabId).toBe(a.tabId);
    const state = manager.getState('t_tabs01');
    expect(state.tabs.map((t) => t.ownerLabel)).toEqual(['工人·甲', '工人·乙']);
    expect(state.tabs.find((t) => t.id === b.tabId)?.url).toBe('http://127.0.0.1:1/b');
    expect(state.activeTabId).toBe(a.tabId);
  });

  it('模型打开网页只通知界面展开面板，不切换会话；页面摘要和步骤记录一起返回', async () => {
    const { manager, opened } = setup();
    const out = await manager.act({ taskId: 't_tabs02', action: 'open', url: 'http://127.0.0.1:1/', actor: { scope: 'supervisor' } });
    expect(opened).toEqual(['t_tabs02']);
    expect(out.page).toContain('[1] button "提交"');
    expect(out.actions.map((a) => a.kind)).toEqual(['loaded']);
  });

  it('用户在地址栏打开网页时，不占用模型的标签页', async () => {
    const { manager } = setup();
    const agent = await manager.act({ taskId: 't_tabs03', action: 'open', url: 'http://127.0.0.1:1/agent', actor: { scope: 'supervisor' } });
    const user = manager.navigateInput('t_tabs03', 'example.com');
    expect(user.tabId).not.toBe(agent.tabId);
    expect(user.url).toBe('https://example.com/');
    const tabs = manager.getState('t_tabs03').tabs;
    expect(tabs.find((t) => t.id === agent.tabId)?.url).toBe('http://127.0.0.1:1/agent');
  });

  it('模型自己的标签页被用户关掉后，不会悄悄去点别的标签页', async () => {
    const { manager } = setup();
    const a = await manager.act({ taskId: 't_tabs04', action: 'open', url: 'http://127.0.0.1:1/', actor: { scope: 'supervisor' } });
    manager.navigateInput('t_tabs04', 'example.com');
    manager.tabOp('t_tabs04', 'close', a.tabId);
    await expect(manager.act({ taskId: 't_tabs04', action: 'click', target: { ref: 1 }, actor: { scope: 'supervisor' } })).rejects.toThrow(/被关掉/);
  });

  it('不显示的标签页只设成不可见，不从主窗口上摘下来', async () => {
    const { main, manager } = setup();
    manager.setScene({ taskId: 't_tabs05', visible: true, bounds: { x: 300, y: 60, width: 800, height: 600 } });
    await manager.act({ taskId: 't_tabs05', action: 'open', url: 'http://127.0.0.1:1/', actor: { scope: 'supervisor' } });
    const view = h.views[0];
    expect(main.contentView.children).toContain(view);
    expect(view.visible).toBe(true);
    expect(view.bounds).toEqual({ x: 300, y: 60, width: 800, height: 600 });

    manager.setScene({ visible: false });
    expect(view.visible).toBe(false);
    expect(main.contentView.children).toContain(view);
    expect(main.contentView.removed).not.toContain(view);
    // 不显示期间用视口模拟保住尺寸（沿用最后一次的面板大小），页面照常排版、能点能截图
    const emu = view.webContents._cdp.filter((c) => c.method === 'Emulation.setDeviceMetricsOverride').pop();
    expect(emu?.params).toMatchObject({ width: 800, height: 600 });
  });

  it('网页申请摄像头、定位等权限一律拒绝', async () => {
    const { manager } = setup();
    await manager.act({ taskId: 't_tabs06', action: 'open', url: 'http://127.0.0.1:1/', actor: { scope: 'supervisor' } });
    const ses = h.sessions.get('persist:codingbot-browser-t_tabs06');
    const answers: Record<string, boolean> = {};
    for (const p of ['media', 'geolocation', 'notifications', 'clipboard-sanitized-write']) {
      ses?.permissionHandler?.(null, p, (ok) => {
        answers[p] = ok;
      });
    }
    expect(answers).toEqual({ media: false, geolocation: false, notifications: false, 'clipboard-sanitized-write': true });
  });

  it('页面要开新窗口时在当前标签页打开，不另起窗口', async () => {
    const { manager } = setup();
    await manager.act({ taskId: 't_tabs07', action: 'open', url: 'http://127.0.0.1:1/', actor: { scope: 'supervisor' } });
    const wc = h.views[0].webContents;
    expect(wc._openHandler?.({ url: 'http://127.0.0.1:1/next' })).toEqual({ action: 'deny' });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 0));
    expect(wc._url).toBe('http://127.0.0.1:1/next');
    expect(wc._openHandler?.({ url: 'file:///C:/x' })).toEqual({ action: 'deny' });
  });
});
