// 会话浏览器：分区命名、网址校验，以及标签页归属、显示 / 隐藏、权限这些不靠真 Electron 也能钉住的规则。
// 这里钉死几条底线：每个会话一个独立分区、不同会话绝不共用；只允许 http/https；
// 并行的操作者各用各的标签页；不显示的标签页只设成不可见，绝不摘下来（摘下来以后截图和点击都会失效）。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FRAME_PROBE_SCRIPT } from '../src/pageTools';
import { isLocalAddress, normalizeAddressInput, normalizeHttpUrl, partitionName, SessionBrowserManager, SHARED_PARTITION } from '../src/sessionBrowser';
import { checkUploadFits, checkUploadPaths, TabDriver } from '../src/tabDriver';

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
    /** 发出的调试协议命令；sessionId 是跨域 iframe 的会话（主页面没有） */
    _cdp: Array<{ method: string; params: unknown; sessionId?: string }>;
    /** 算作用户操作执行的脚本（executeJavaScriptInIsolatedWorld 的第三个参数） */
    _gestures: string[];
    _openHandler: ((d: { url: string }) => { action: string }) | null;
    session: FakeSession;
    /** 调试接口的事件监听（测试用它假装网页打开了选择文件窗口） */
    _dbg: Listener[];
    debugger: {
      attach: () => void;
      isAttached: () => boolean;
      sendCommand: (m: string, p?: unknown, sessionId?: string) => Promise<unknown>;
      on: (event: string, fn: Listener) => void;
    };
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
    executeJavaScriptInIsolatedWorld: (world: number, scripts: Array<{ code: string }>, userGesture?: boolean) => Promise<unknown>;
    capturePage: () => Promise<{ toPNG: () => Buffer; isEmpty: () => boolean }>;
    close: () => void;
    stop: () => void;
    reload: () => void;
    navigationHistory: { canGoBack: () => boolean; canGoForward: () => boolean; goBack: () => void; goForward: () => void };
  }

  /** 测试可以接管注入脚本的返回值：返回 undefined 时走默认的假页面 */
  const page: { fn: ((code: string, wc: FakeWc) => unknown) | null } = { fn: null };
  /** 测试可以接管调试协议命令的返回值：返回 undefined 时回 {} */
  const cdp: { fn: ((method: string, params: Record<string, unknown>, wc: FakeWc, sessionId?: string) => unknown) | null } = { fn: null };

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
      _gestures: [],
      _openHandler: null,
      session: sessionFor(String(opts.partition ?? 'default')),
      _dbg: [],
      debugger: {
        attach: () => {
          attached = true;
        },
        isAttached: () => attached,
        sendCommand: async (method, params, sessionId) => {
          wc._cdp.push({ method, params, ...(sessionId ? { sessionId } : {}) });
          const custom = cdp.fn?.(method, (params ?? {}) as Record<string, unknown>, wc, sessionId);
          return custom === undefined ? {} : custom;
        },
        on: (event, fn) => {
          if (event === 'message') wc._dbg.push(fn);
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
      executeJavaScriptInIsolatedWorld: async (_world, scripts, userGesture) => {
        const code = scripts[0]?.code ?? '';
        wc._scripts.push(code);
        if (userGesture) wc._gestures.push(code);
        const custom = page.fn?.(code, wc);
        if (custom !== undefined) return custom;
        if (code.includes('return S.mut;')) return 1;
        // 脚本模拟的点击：假页面上总是点得到
        if (code.includes("ptr('pointerover'")) return { ok: true, desc: 'button "提交"', ref: 1 };
        if (code.includes('textRoots')) {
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
    minimized: boolean;
    contentView: { children: unknown[]; addChildView: (v: unknown) => void; removeChildView: (v: unknown) => void; removed: unknown[] };
    setContentSize: (width: number, height: number) => void;
    isDestroyed: () => boolean;
    isVisible: () => boolean;
    isMinimized: () => boolean;
    destroy: () => void;
    on: (event: string, fn: () => void) => void;
    emit: (event: string) => void;
  }

  class BrowserWindow implements FakeWin {
    opts: Record<string, unknown>;
    webContents: FakeWc;
    contentSize: [number, number] | null = null;
    destroyed = false;
    visible = true;
    minimized = false;
    private listeners = new Map<string, Array<() => void>>();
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
    isMinimized(): boolean {
      return this.minimized;
    }
    destroy(): void {
      this.destroyed = true;
    }
    loadURL(url: string): Promise<void> {
      return this.webContents.loadURL(url);
    }
    /** 主窗口的显示、隐藏、最小化、恢复事件：会话浏览器据此把标签页收起来或贴回面板 */
    on(event: string, fn: () => void): void {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), fn]);
    }
    emit(event: string): void {
      for (const fn of this.listeners.get(event) ?? []) fn();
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

  return { wins, views, sessions, page, cdp, BrowserWindow, WebContentsView };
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
    h.page.fn = null;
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

  it('主窗口最小化时标签页收起来（改用视口模拟），恢复后贴回面板', async () => {
    const { main, manager } = setup();
    manager.setScene({ taskId: 't_tabs07', visible: true, bounds: { x: 300, y: 60, width: 800, height: 600 } });
    await manager.act({ taskId: 't_tabs07', action: 'open', url: 'http://127.0.0.1:1/', actor: { scope: 'supervisor' } });
    const view = h.views[0];
    expect(view.visible).toBe(true);

    // 最小化不再把窗口藏进托盘（issue #1），窗口还算「显示着」，但网页不出画面了
    main.minimized = true;
    main.emit('minimize');
    expect(view.visible).toBe(false);
    expect(manager.getState('t_tabs07').shown).toBe(false);
    const emu = view.webContents._cdp.filter((c) => c.method === 'Emulation.setDeviceMetricsOverride').pop();
    expect(emu?.params).toMatchObject({ width: 800, height: 600 });

    main.minimized = false;
    main.emit('restore');
    expect(view.visible).toBe(true);
    expect(view.bounds).toEqual({ x: 300, y: 60, width: 800, height: 600 });
    expect(manager.getState('t_tabs07').shown).toBe(true);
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

describe('接手、这一步要干什么、页面变了什么', () => {
  beforeEach(() => {
    h.wins.length = 0;
    h.views.length = 0;
    h.page.fn = null;
  });

  const setup = () => {
    const main = new h.BrowserWindow();
    const events: Array<{ kind: string; intent?: string; sender?: string }> = [];
    const manager = new SessionBrowserManager({ onEvent: (e) => events.push(e) });
    manager.bindMainWindow(() => main as never);
    return { manager, events };
  };

  const snap = (over: Record<string, unknown> = {}) => ({
    url: 'http://127.0.0.1:1/',
    title: '写文章',
    viewport: { width: 1280, height: 900 },
    scroll: { y: 0, height: 900 },
    items: [{ ref: 1, role: 'button', name: '发布文章' }],
    total: 1,
    text: '正文',
    focused: '',
    ...over,
  });
  const located = { ok: true, x: 120, y: 40, rx: 80, ry: 30, rw: 80, rh: 20, desc: 'button "发布文章"', ref: 1, disabled: false, occludedBy: '' };

  it('用户接手期间模型的操作一律被拒（423），面板也不切到模型的标签页；交还后照常', async () => {
    const { manager, events } = setup();
    const agent = await manager.act({ taskId: 't_take01', action: 'open', url: 'http://127.0.0.1:1/', actor: { scope: 'supervisor' } });
    const user = manager.navigateInput('t_take01', 'example.com');
    expect(manager.setTakeover('t_take01', true)).toEqual({ ok: true, takeover: true });
    expect(manager.getState('t_take01').takeover).toBe(true);

    const err = (await manager
      .act({ taskId: 't_take01', action: 'click', target: { ref: 1 }, actor: { scope: 'supervisor' } })
      .catch((e: unknown) => e)) as Error & { status?: number };
    expect(err).toBeInstanceOf(Error);
    expect(err.status).toBe(423);
    expect(err.message).toMatch(/我来接手/);
    expect(manager.getState('t_take01').activeTabId).toBe(user.tabId);

    manager.setTakeover('t_take01', false);
    // 重复点同一个状态不重复记
    manager.setTakeover('t_take01', false);
    expect(events.filter((e) => e.kind === 'takeover').map((e) => e.sender)).toEqual(['user', 'user']);
    const again = await manager.act({ taskId: 't_take01', action: 'snapshot', actor: { scope: 'supervisor' } });
    expect(again.tabId).toBe(agent.tabId);
    expect(manager.getState('t_take01').takeover).toBe(false);
  });

  it('接手期间审查页面只在隐藏窗口里量，不动面板上的标签页', async () => {
    const { manager } = setup();
    manager.navigateInput('t_take02', 'example.com');
    manager.setTakeover('t_take02', true);
    await manager.inspect('t_take02', { url: 'http://127.0.0.1:5173/', waitMs: 0, script: 'AUDIT_SCRIPT' });
    const tabs = manager.getState('t_take02').tabs;
    expect(tabs.map((t) => t.owner)).toEqual(['user']);
    expect(tabs[0].url).toBe('https://example.com/');
  });

  it('点击前后各读一次页面，把变化交给模型；intent 写在指针旁边和操作记录里', async () => {
    const { manager, events } = setup();
    manager.setScene({ taskId: 't_take03', visible: true, bounds: { x: 300, y: 60, width: 800, height: 600 } });
    let reads = 0;
    let clicked = false;
    h.page.fn = (code) => {
      // 页面在出画面
      if (code === FRAME_PROBE_SCRIPT) return true;
      if (code.includes('textRoots')) {
        reads += 1;
        return clicked
          ? snap({
              dialogs: [{ name: '发布文章', text: '发布文章 添加标签' }],
              items: [
                { ref: 1, role: 'button', name: '发布文章' },
                { ref: 2, role: 'textbox', name: '添加标签', layer: 0 },
              ],
              total: 2,
            })
          : snap();
      }
      if (code.includes('occludedBy')) {
        clicked = true;
        return located;
      }
      return undefined;
    };
    await manager.act({ taskId: 't_take03', action: 'open', url: 'http://127.0.0.1:1/', actor: { scope: 'supervisor' } });
    reads = 0;
    const out = await manager.act({ taskId: 't_take03', action: 'click', target: { ref: 1 }, intent: '打开发布弹窗', actor: { scope: 'supervisor' } });

    expect(reads).toBe(2);
    expect(out.changes).toContain('弹出了「发布文章」');
    expect(out.changes).toContain('[2] textbox "添加标签"');
    // 标签页显示在面板上：指针移过去，旁边写的是 intent；页面在出画面，用协议发真实鼠标事件
    const wc = h.views[0].webContents;
    expect(wc._scripts.some((c) => c.includes('ensurePointer') && c.includes('打开发布弹窗'))).toBe(true);
    expect(wc._cdp.some((c) => c.method === 'Input.dispatchMouseEvent')).toBe(true);
    expect(wc._scripts.some((c) => c.includes("ptr('pointerover'"))).toBe(false);
    expect(events.find((e) => e.kind === 'click')?.intent).toBe('打开发布弹窗');
  });

  it('标签页没显示在面板上：不画指针，点击改用页面脚本模拟（真实鼠标事件送不进去），并告诉模型；点了页面没变化要提醒', async () => {
    const { manager } = setup();
    h.page.fn = (code) => (code.includes('occludedBy') ? located : undefined);
    await manager.act({ taskId: 't_take04', action: 'open', url: 'http://127.0.0.1:1/', actor: { scope: 'supervisor' } });
    const out = await manager.act({ taskId: 't_take04', action: 'click', target: { ref: 1 }, intent: '提交表单', actor: { scope: 'supervisor' } });
    const wc = h.views[0].webContents;
    expect(wc._scripts.some((c) => c.includes('ensurePointer'))).toBe(false);
    expect(wc._cdp.some((c) => c.method === 'Input.dispatchMouseEvent')).toBe(false);
    expect(wc._scripts.some((c) => c.includes("ptr('pointerover'"))).toBe(true);
    expect(out.message).toContain('页面脚本模拟');
    expect(out.changes).toContain('页面看不出变化');
  });

  it('显示着、但页面这会儿不出画面（两帧内没回音）时也改用脚本模拟', async () => {
    const { manager } = setup();
    manager.setScene({ taskId: 't_take06', visible: true, bounds: { x: 300, y: 60, width: 800, height: 600 } });
    h.page.fn = (code) => (code.includes('occludedBy') ? located : code === FRAME_PROBE_SCRIPT ? new Promise(() => undefined) : undefined);
    await manager.act({ taskId: 't_take06', action: 'open', url: 'http://127.0.0.1:1/', actor: { scope: 'supervisor' } });
    const out = await manager.act({ taskId: 't_take06', action: 'click', target: { ref: 1 }, actor: { scope: 'supervisor' } });
    expect(h.views[0].webContents._cdp.some((c) => c.method === 'Input.dispatchMouseEvent')).toBe(false);
    expect(out.message).toContain('页面脚本模拟');
  });

  it('读页面、截图不做前后对比', async () => {
    const { manager } = setup();
    let reads = 0;
    h.page.fn = (code) => {
      if (code.includes('textRoots')) reads += 1;
      return undefined;
    };
    await manager.act({ taskId: 't_take05', action: 'open', url: 'http://127.0.0.1:1/', actor: { scope: 'supervisor' } });
    reads = 0;
    const out = await manager.act({ taskId: 't_take05', action: 'snapshot', actor: { scope: 'supervisor' } });
    expect(reads).toBe(1);
    expect(out.changes).toBe('');
  });
});

describe('选文件、选文件夹（upload）：不弹系统窗口，直接把文件交给网页', () => {
  beforeEach(() => {
    h.wins.length = 0;
    h.views.length = 0;
    h.page.fn = null;
    h.cdp.fn = null;
  });

  const dir = mkdtempSync(path.join(os.tmpdir(), 'maban-upload-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const cover = path.join(dir, 'cover.png');
  const notes = path.join(dir, 'notes.txt');
  const photos = path.join(dir, 'photos');
  const empty = path.join(dir, 'empty');
  writeFileSync(cover, 'png');
  writeFileSync(notes, 'hi');
  mkdirSync(path.join(photos, 'sub'), { recursive: true });
  writeFileSync(path.join(photos, 'one.jpg'), '1');
  writeFileSync(path.join(photos, 'sub', 'two.jpg'), '2');
  mkdirSync(empty);

  type Wc = (typeof h.views)[number]['webContents'];
  const setup = () => {
    const main = new h.BrowserWindow();
    const events: Array<{ kind: string; detail?: string; ok?: boolean }> = [];
    const manager = new SessionBrowserManager({ onEvent: (e) => events.push(e) });
    manager.bindMainWindow(() => main as never);
    return { manager, events };
  };
  const open = (manager: SessionBrowserManager, taskId: string) => manager.act({ taskId, action: 'open', url: 'http://127.0.0.1:1/', actor: { scope: 'supervisor' } });
  const upload = (manager: SessionBrowserManager, taskId: string, paths: string[], target?: { ref: number }) =>
    manager.act({ taskId, action: 'upload', paths, ...(target ? { target } : {}), actor: { scope: 'supervisor' } });
  const filled = (wc: Wc) =>
    wc._cdp.filter((c) => c.method === 'DOM.setFileInputFiles').map((c) => ({ ...(c.params as Record<string, unknown>), ...(c.sessionId ? { sessionId: c.sessionId } : {}) }));
  /** 某个调试会话（默认主页面）里选择文件窗口拦截的开关顺序 */
  const intercepts = (wc: Wc, sessionId?: string) =>
    wc._cdp.filter((c) => c.method === 'Page.setInterceptFileChooserDialog' && c.sessionId === sessionId).map((c) => (c.params as { enabled: boolean }).enabled);
  /** 假装网页打开了选择文件窗口（被拦下时浏览器发的事件）；sessionId：在跨域 iframe 里打开的；没有节点号：showOpenFilePicker 被协议直接拒了 */
  const openChooser = (wc: Wc, backendNodeId?: number, sessionId?: string) => {
    for (const fn of wc._dbg) fn({}, 'Page.fileChooserOpened', { ...(backendNodeId !== undefined ? { backendNodeId } : {}), mode: 'selectSingle', frameId: 'F1' }, sessionId);
  };
  /** 假装页面里有一个跨域 iframe（浏览器自动连上它的调试会话） */
  const attachFrame = (wc: Wc, sessionId: string) => {
    for (const fn of wc._dbg) fn({}, 'Target.attachedToTarget', { sessionId, targetInfo: { type: 'iframe', targetId: `T-${sessionId}`, url: '' }, waitingForDebugger: false });
  };
  /** 页面里 showOpenFilePicker 钩子的调用（看表达式里调的是哪个方法） */
  const fsaCall = (method: string, params: Record<string, unknown>, name: string) => method === 'Runtime.evaluate' && String(params.expression).includes(`__mabanFsa.${name}(`);
  const markedLookup = (method: string, params: Record<string, unknown>) => method === 'Runtime.evaluate' && String(params.expression).includes('const walk');
  const isFileScript = (code: string) => code.includes("'many-file-inputs'");
  const isInfo = (method: string, params: Record<string, unknown>) => method === 'Runtime.callFunctionOn' && String(params.functionDeclaration).includes('webkitdirectory');
  const isChosen = (method: string, params: Record<string, unknown>) => method === 'Runtime.callFunctionOn' && String(params.functionDeclaration).includes('webkitRelativePath');
  const inputInfo = (over: Record<string, unknown> = {}) => ({ result: { value: { file: true, multiple: false, directory: false, accept: '', desc: 'file "avatar"', ...over } } });
  const chosen = (names: string[]) => ({ result: { value: { count: names.length, names } } });
  const button = { ok: true, x: 120, y: 40, rx: 80, ry: 30, rw: 80, rh: 20, desc: 'button "上传封面"', ref: 3, disabled: false, occludedBy: '' };

  it('路径要是绝对路径、文件要在，文件夹不能是空的；记下是文件还是文件夹', () => {
    // 文件夹顺便列好里面的文件（标签页不出画面时浏览器不去列，要用这份）
    expect(checkUploadPaths([cover, photos])).toEqual([
      { path: cover, dir: false },
      {
        path: photos,
        dir: true,
        entries: [
          { path: path.join(photos, 'one.jpg'), rel: 'photos/one.jpg' },
          { path: path.join(photos, 'sub', 'two.jpg'), rel: 'photos/sub/two.jpg' },
        ],
      },
    ]);
    expect(() => checkUploadPaths([])).toThrow(/paths/);
    expect(() => checkUploadPaths(['cover.png'])).toThrow(/绝对路径/);
    expect(() => checkUploadPaths([path.join(dir, 'nope.png')])).toThrow(/找不到/);
    expect(() => checkUploadPaths([empty])).toThrow(/是空的/);
    expect(() => checkUploadPaths(Array(21).fill(cover))).toThrow(/最多/);
  });

  it('选的东西要和输入框对得上：选文件夹的只收一个文件夹，普通的只收文件，单选的只收一个', () => {
    const file = { path: cover, dir: false };
    const folder = { path: photos, dir: true };
    expect(() => checkUploadFits({ multiple: false, directory: false }, [file])).not.toThrow();
    expect(() => checkUploadFits({ multiple: true, directory: false }, [file, file])).not.toThrow();
    expect(() => checkUploadFits({ multiple: false, directory: false }, [file, file])).toThrow(/一次只能选一个/);
    expect(() => checkUploadFits({ multiple: true, directory: false }, [folder])).toThrow(/不能选文件夹/);
    expect(() => checkUploadFits({ multiple: false, directory: true }, [file])).toThrow(/要选文件夹/);
    expect(() => checkUploadFits({ multiple: false, directory: true }, [folder])).not.toThrow();
  });

  it('指定了文件输入框（隐藏的也行）：直接填进去，不点、不拦窗口；用完擦掉记号', async () => {
    const { manager, events } = setup();
    h.page.fn = (code) => (isFileScript(code) ? { ok: true, ref: 5, desc: 'file "头像"', multiple: false, directory: false, accept: 'image/*', hidden: true } : undefined);
    h.cdp.fn = (method, params) => {
      if (method === 'Runtime.evaluate' && String(params.expression).includes('data-maban-file')) return { result: { objectId: 'obj-5' } };
      if (isChosen(method, params)) return chosen(['cover.png']);
      return undefined;
    };
    await open(manager, 't_up0001');
    const out = await upload(manager, 't_up0001', [cover], { ref: 5 });
    const wc = h.views[0].webContents;
    expect(out.message).toBe('在 [5] file "头像" 里选了 1 个文件：cover.png');
    expect(filled(wc)).toEqual([{ files: [cover], objectId: 'obj-5' }]);
    expect(intercepts(wc)).toEqual([]);
    expect(wc._cdp.some((c) => c.method === 'Input.dispatchMouseEvent')).toBe(false);
    expect(wc._scripts.some((c) => c.includes("removeAttribute('data-maban-file')"))).toBe(true);
    expect(events.find((e) => e.kind === 'upload')).toMatchObject({ ok: true, detail: out.message });
  });

  it('click 点开了网站的上传按钮：拦下选择文件窗口、提示模型用 upload；接着 upload 不指定元素就填网页要的那个输入框', async () => {
    const { manager } = setup();
    manager.setScene({ taskId: 't_up0002', visible: true, bounds: { x: 300, y: 60, width: 800, height: 600 } });
    h.page.fn = (code) => {
      if (code === FRAME_PROBE_SCRIPT) return true;
      if (code.includes('occludedBy')) return button;
      if (isFileScript(code)) return { ok: false, error: 'no-file-input' };
      return undefined;
    };
    h.cdp.fn = (method, params, wc) => {
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') openChooser(wc, 42);
      if (method === 'DOM.resolveNode' && params.backendNodeId === 42) return { object: { objectId: 'obj-42' } };
      if (isInfo(method, params)) return inputInfo({ accept: 'image/*' });
      if (isChosen(method, params)) return chosen(['cover.png']);
      return undefined;
    };
    await open(manager, 't_up0002');
    const click = await manager.act({ taskId: 't_up0002', action: 'click', target: { ref: 3 }, actor: { scope: 'supervisor' } });
    const wc = h.views[0].webContents;
    expect(click.message).toContain('已经拦下，没有弹出系统窗口');
    expect(click.message).toContain('action=upload');
    // 页面本来就不会变，不提醒「没点中」
    expect(click.changes).not.toContain('页面看不出变化');
    // 点之前打开拦截、点完关掉：用户自己点上传按钮时照常弹窗口
    expect(intercepts(wc)).toEqual([true, false]);
    const on = wc._cdp.findIndex((c) => c.method === 'Page.setInterceptFileChooserDialog');
    const down = wc._cdp.findIndex((c) => c.method === 'Input.dispatchMouseEvent' && (c.params as { type: string }).type === 'mousePressed');
    expect(on).toBeGreaterThanOrEqual(0);
    expect(on).toBeLessThan(down);

    // 单选的控件给了两个文件：报出来，输入框留着，改了 paths 再来
    await expect(upload(manager, 't_up0002', [cover, notes])).rejects.toThrow(/一次只能选一个/);
    const up = await upload(manager, 't_up0002', [cover]);
    expect(up.message).toBe('在 [3] button "上传封面" 里选了 1 个文件：cover.png');
    expect(filled(wc)).toEqual([{ files: [cover], objectId: 'obj-42' }]);
    // 填过就不再留着：再 upload 按页面上现有的文件输入框找
    await expect(upload(manager, 't_up0002', [cover])).rejects.toThrow(/页面上没有选择文件的输入框/);
  });

  it('upload 指定的是网站自己画的上传按钮、标签页没显示：用脚本点一下（算作用户操作），拦下窗口，填网页要的输入框', async () => {
    const { manager } = setup();
    h.page.fn = (code, wc) => {
      if (isFileScript(code)) return { ok: true, needClick: true, ref: 3, desc: 'button "上传封面"' };
      if (code.includes('occludedBy')) return button;
      if (code.includes("ptr('pointerover'")) {
        openChooser(wc, 7);
        return { ok: true, desc: 'button "上传封面"', ref: 3 };
      }
      return undefined;
    };
    h.cdp.fn = (method, params) => {
      if (method === 'DOM.resolveNode' && params.backendNodeId === 7) return { object: { objectId: 'obj-7' } };
      if (isInfo(method, params)) return inputInfo({ multiple: true });
      if (isChosen(method, params)) return chosen(['cover.png', 'notes.txt']);
      return undefined;
    };
    await open(manager, 't_up0003');
    const out = await upload(manager, 't_up0003', [cover, notes], { ref: 3 });
    const wc = h.views[0].webContents;
    expect(out.message).toBe('在 [3] button "上传封面" 里选了 2 个文件：cover.png、notes.txt');
    expect(filled(wc)).toEqual([{ files: [cover, notes], objectId: 'obj-7' }]);
    expect(wc._gestures.some((c) => c.includes("ptr('pointerover'"))).toBe(true);
    expect(wc._cdp.some((c) => c.method === 'Input.dispatchMouseEvent')).toBe(false);
    expect(intercepts(wc)).toEqual([true, false]);
  });

  it('没指定元素、页面上有好几个文件输入框：列出来（隐藏的也列）让模型用 ref 挑，一个都不填', async () => {
    const { manager } = setup();
    h.page.fn = (code) =>
      isFileScript(code)
        ? {
            ok: false,
            error: 'many-file-inputs',
            count: 2,
            inputs: [
              { ref: 5, desc: 'file "头像"', multiple: false, directory: false, accept: 'image/*', hidden: true },
              { ref: 6, desc: 'file "附件"', multiple: true, directory: false, accept: '', hidden: false },
            ],
          }
        : undefined;
    await open(manager, 't_up0004');
    const err = (await upload(manager, 't_up0004', [cover]).catch((e: unknown) => e)) as Error & { status?: number };
    expect(err.status).toBe(422);
    expect(err.message).toContain('页面上有 2 个选择文件的输入框');
    expect(err.message).toContain('[5] file "头像"（隐藏）（只收 image/*）、[6] file "附件"（可多选）');
    expect(filled(h.views[0].webContents)).toEqual([]);
  });

  it('选文件夹、标签页没显示：浏览器不去列文件夹，把列好的文件经临时输入框交过去，带上相对路径', async () => {
    const { manager } = setup();
    h.page.fn = (code) => (isFileScript(code) ? { ok: true, ref: 8, desc: 'file "相册"', multiple: false, directory: true, accept: '', hidden: false } : undefined);
    h.cdp.fn = (method, params) => {
      if (method === 'Runtime.evaluate' && String(params.expression).includes('data-maban-file')) return { result: { objectId: 'obj-8' } };
      if (method === 'Runtime.callFunctionOn' && String(params.functionDeclaration).includes('createElement("input")')) return { result: { objectId: 'tmp-8' } };
      if (method === 'Runtime.callFunctionOn' && String(params.functionDeclaration).includes('new DataTransfer')) return { result: { value: 2 } };
      if (isChosen(method, params)) return chosen(['photos/one.jpg', 'photos/sub/two.jpg']);
      return undefined;
    };
    await open(manager, 't_up0011');
    const out = await upload(manager, 't_up0011', [photos], { ref: 8 });
    const wc = h.views[0].webContents;
    expect(out.message).toBe('在 [8] file "相册" 里选了文件夹 photos，共 2 个文件');
    expect(filled(wc)).toEqual([{ files: [path.join(photos, 'one.jpg'), path.join(photos, 'sub', 'two.jpg')], objectId: 'tmp-8' }]);
    const moved = wc._cdp.find((c) => c.method === 'Runtime.callFunctionOn' && String((c.params as { functionDeclaration: string }).functionDeclaration).includes('new DataTransfer'));
    expect(moved?.params).toMatchObject({ objectId: 'obj-8', arguments: [{ objectId: 'tmp-8' }, { value: ['photos/one.jpg', 'photos/sub/two.jpg'] }] });
  });

  it('选文件夹、标签页显示着：交给浏览器自己列，等它列完，结果写文件夹名和文件数；给它文件就报出来', async () => {
    const { manager } = setup();
    manager.setScene({ taskId: 't_up0005', visible: true, bounds: { x: 300, y: 60, width: 800, height: 600 } });
    h.page.fn = (code) =>
      code === FRAME_PROBE_SCRIPT ? true : isFileScript(code) ? { ok: true, ref: 8, desc: 'file "相册"', multiple: false, directory: true, accept: '', hidden: false } : undefined;
    let reads = 0;
    h.cdp.fn = (method, params) => {
      if (method === 'Runtime.evaluate' && String(params.expression).includes('data-maban-file')) return { result: { objectId: 'obj-8' } };
      if (isChosen(method, params)) {
        reads += 1;
        // 浏览器在后台列文件夹：第一次读还是空的
        return reads === 1 ? chosen([]) : chosen(['photos/one.jpg', 'photos/sub/two.jpg']);
      }
      return undefined;
    };
    await open(manager, 't_up0005');
    const out = await upload(manager, 't_up0005', [photos], { ref: 8 });
    expect(out.message).toBe('在 [8] file "相册" 里选了文件夹 photos，共 2 个文件');
    expect(reads).toBe(2);
    expect(filled(h.views[0].webContents)).toEqual([{ files: [photos], objectId: 'obj-8' }]);
    await expect(upload(manager, 't_up0005', [cover], { ref: 8 })).rejects.toThrow(/要选文件夹/);
  });

  it('跨域 iframe 里的上传控件：按坐标点开时那个 iframe 的会话也拦着，接着 upload 不指定元素就在那个会话里填', async () => {
    const { manager } = setup();
    manager.setScene({ taskId: 't_up0006', visible: true, bounds: { x: 300, y: 60, width: 800, height: 600 } });
    h.page.fn = (code) => (code === FRAME_PROBE_SCRIPT ? true : undefined);
    h.cdp.fn = (method, params, wc, sessionId) => {
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') openChooser(wc, 21, 'S1');
      if (method === 'DOM.resolveNode' && params.backendNodeId === 21 && sessionId === 'S1') return { object: { objectId: 'obj-21' } };
      if (isInfo(method, params) && sessionId === 'S1') return inputInfo();
      if (isChosen(method, params) && sessionId === 'S1') return chosen(['cover.png']);
      return undefined;
    };
    await open(manager, 't_up0006');
    const wc = h.views[0].webContents;
    attachFrame(wc, 'S1');
    const click = await manager.act({ taskId: 't_up0006', action: 'click', x: 400, y: 300, actor: { scope: 'supervisor' } });
    expect(click.message).toContain('已经拦下，没有弹出系统窗口');
    expect(intercepts(wc)).toEqual([true, false]);
    expect(intercepts(wc, 'S1')).toEqual([true, false]);
    const up = await upload(manager, 't_up0006', [cover]);
    expect(up.message).toBe('在 file "avatar" 里选了 1 个文件：cover.png');
    expect(filled(wc)).toEqual([{ files: [cover], objectId: 'obj-21', sessionId: 'S1' }]);
  });

  it('不指定元素：主页面没有、跨域 iframe 里只有一个文件输入框时直接填它；两边都有就列出来，跨域里的给 selector', async () => {
    const { manager } = setup();
    let mainHas = false;
    h.page.fn = (code) =>
      isFileScript(code)
        ? mainHas
          ? { ok: true, ref: 5, desc: 'file "头像"', multiple: false, directory: false, accept: '', hidden: false }
          : { ok: false, error: 'no-file-input' }
        : undefined;
    const inFrame = { ok: true, ref: 1, desc: 'file "附件" #w1', multiple: false, directory: false, accept: '', hidden: false, sel: '#w1', host: 'widget.example' };
    h.cdp.fn = (method, params, _wc, sessionId) => {
      if (sessionId !== 'S1') return undefined;
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
      if (method === 'Runtime.evaluate' && params.contextId === 7 && String(params.expression).includes("'many-file-inputs'")) return { result: { value: inFrame } };
      if (markedLookup(method, params) && params.contextId === 7) return { result: { objectId: 'obj-w1' } };
      if (isChosen(method, params)) return chosen(['cover.png']);
      return undefined;
    };
    await open(manager, 't_up0007');
    const wc = h.views[0].webContents;
    attachFrame(wc, 'S1');
    const out = await upload(manager, 't_up0007', [cover]);
    expect(out.message).toBe('在 file "附件" #w1 里选了 1 个文件：cover.png（在跨域内嵌页面 widget.example 里）');
    expect(filled(wc)).toEqual([{ files: [cover], objectId: 'obj-w1', sessionId: 'S1' }]);

    mainHas = true;
    const err = (await upload(manager, 't_up0007', [cover]).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain('页面上有 2 个选择文件的输入框，主页面里的用 ref、跨域内嵌页面里的用 selector');
    expect(err.message).toContain('[5] file "头像"、file "附件" #w1（在跨域内嵌页面 widget.example 里，selector=#w1）');
  });

  it('showOpenFilePicker：click 点开时页面里的钩子把请求挂起来，提示用 upload；upload 交文件给网页，不弹系统窗口', async () => {
    const { manager } = setup();
    manager.setScene({ taskId: 't_up0008', visible: true, bounds: { x: 300, y: 60, width: 800, height: 600 } });
    h.page.fn = (code) => (code === FRAME_PROBE_SCRIPT ? true : code.includes('occludedBy') ? button : undefined);
    let clicked = false;
    h.cdp.fn = (method, params) => {
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') clicked = true;
      if (fsaCall(method, params, 'disarm')) return { result: { value: clicked ? JSON.stringify([{ id: 3, kind: 'open', multiple: true, accept: 'image/*' }]) : '[]' } };
      if (fsaCall(method, params, 'alive')) return { result: { value: true } };
      if (fsaCall(method, params, 'input')) return { result: { objectId: 'fsa-in-3' } };
      if (fsaCall(method, params, 'count')) return { result: { value: 2 } };
      if (fsaCall(method, params, 'fulfill')) return { result: { value: 2 } };
      return undefined;
    };
    await open(manager, 't_up0008');
    const wc = h.views[0].webContents;
    // 页面一打开就装好钩子（每个新页面开头先跑）
    expect(wc._cdp.some((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument' && String((c.params as { source: string }).source).includes('showOpenFilePicker'))).toBe(true);
    const click = await manager.act({ taskId: 't_up0008', action: 'click', target: { ref: 3 }, actor: { scope: 'supervisor' } });
    expect(click.message).toContain('已经拦下，没有弹出系统窗口');
    expect(click.message).toContain('（只收 image/*）');
    // 先让钩子接住、再开协议的拦截；先关协议的拦截、再撤钩子
    const order = wc._cdp.map((c) => (c.method === 'Page.setInterceptFileChooserDialog' ? `intercept:${(c.params as { enabled: boolean }).enabled}` : fsaCall(c.method, c.params as Record<string, unknown>, 'arm') ? 'arm' : fsaCall(c.method, c.params as Record<string, unknown>, 'disarm') ? 'disarm' : ''));
    expect(order.filter(Boolean)).toEqual(['arm', 'intercept:true', 'intercept:false', 'disarm']);
    const up = await upload(manager, 't_up0008', [cover, notes]);
    expect(up.message).toBe('在 [3] button "上传封面" 里选了 2 个文件：cover.png、notes.txt');
    expect(filled(wc)).toEqual([{ files: [cover, notes], objectId: 'fsa-in-3' }]);
    expect(wc._cdp.some((c) => fsaCall(c.method, c.params as Record<string, unknown>, 'fulfill'))).toBe(true);
  });

  it('upload 指定的按钮打开的是 showDirectoryPicker：点一下、等到钩子挂着的请求，把文件夹交给网页；用到的请求不作废', async () => {
    const { manager } = setup();
    h.page.fn = (code) => {
      if (isFileScript(code)) return { ok: true, needClick: true, ref: 3, desc: 'button "选择文件夹"' };
      if (code.includes('occludedBy')) return button;
      if (code.includes("ptr('pointerover'")) return { ok: true, desc: 'button "选择文件夹"', ref: 3 };
      return undefined;
    };
    const dirReq = JSON.stringify([{ id: 4, kind: 'directory', multiple: false, accept: '' }]);
    const listed = [path.join(photos, 'one.jpg'), path.join(photos, 'sub', 'two.jpg')];
    h.cdp.fn = (method, params) => {
      if (fsaCall(method, params, 'waiting') || fsaCall(method, params, 'disarm')) return { result: { value: dirReq } };
      if (fsaCall(method, params, 'input')) return { result: { objectId: 'fsa-in-4' } };
      if (fsaCall(method, params, 'count')) return { result: { value: 2 } };
      if (fsaCall(method, params, 'fulfill')) return { result: { value: 2 } };
      return undefined;
    };
    await open(manager, 't_up0009');
    const out = await upload(manager, 't_up0009', [photos], { ref: 3 });
    const wc = h.views[0].webContents;
    expect(out.message).toBe('在 [3] button "选择文件夹" 里选了文件夹 photos，共 2 个文件');
    // 文件夹在这边列好、带上相对路径交给钩子，不靠浏览器去列
    expect(filled(wc)).toEqual([{ files: listed, objectId: 'fsa-in-4' }]);
    const fulfill = wc._cdp.find((c) => fsaCall(c.method, c.params as Record<string, unknown>, 'fulfill'));
    expect(String((fulfill?.params as { expression: string }).expression)).toContain('fulfill(4, "photos", ["photos/one.jpg","photos/sub/two.jpg"])');
    expect(wc._cdp.some((c) => fsaCall(c.method, c.params as Record<string, unknown>, 'cancel'))).toBe(false);
  });

  it('showOpenFilePicker 绕过了钩子（页面一打开就存下了原来的函数）被协议拒掉：告诉模型先刷新页面', async () => {
    const { manager } = setup();
    manager.setScene({ taskId: 't_up0010', visible: true, bounds: { x: 300, y: 60, width: 800, height: 600 } });
    h.page.fn = (code) => (code === FRAME_PROBE_SCRIPT ? true : code.includes('occludedBy') ? button : undefined);
    h.cdp.fn = (method, params, wc) => {
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') openChooser(wc);
      return undefined;
    };
    await open(manager, 't_up0010');
    const click = await manager.act({ taskId: 't_up0010', action: 'click', target: { ref: 3 }, actor: { scope: 'supervisor' } });
    expect(click.message).toContain('先刷新页面（action=reload）');
    expect(click.message).not.toContain('不用指定元素');
  });
});

describe('外网网站的登录状态各会话共用，本机和内网地址各用各的', () => {
  beforeEach(() => {
    h.wins.length = 0;
    h.views.length = 0;
    h.page.fn = null;
  });

  const setup = () => {
    const main = new h.BrowserWindow();
    const manager = new SessionBrowserManager({ onEvent: () => undefined });
    manager.bindMainWindow(() => main as never);
    return { manager };
  };
  const partitionOfView = (i: number) => (h.views[i].webContents._opts as { partition?: string }).partition;

  it('认得出本机和内网地址', () => {
    for (const u of [
      'http://localhost:5173/',
      'http://app.localhost/',
      'http://127.0.0.1:3000/',
      'http://0.0.0.0:8080/',
      'http://10.1.2.3/',
      'http://172.20.0.5/',
      'http://192.168.1.8:8000/',
      'http://169.254.1.1/',
      'http://100.101.102.103/',
      'http://[::1]:5173/',
      'http://[fd12:3456::1]/',
      'http://devbox:8080/',
      'http://nas.local/',
      'http://api.internal/',
      'http://shop.test/',
    ]) {
      expect(isLocalAddress(u), u).toBe(true);
    }
    for (const u of ['https://mp.csdn.net/', 'https://github.com/login', 'http://172.32.0.1/', 'http://11.0.0.1/', 'https://192.168.example.com/', 'not a url']) {
      expect(isLocalAddress(u), u).toBe(false);
    }
  });

  it('两个会话打开外网网站用同一个分区（登录一次都能用），打开本机地址各用各的', async () => {
    const { manager } = setup();
    await manager.act({ taskId: 't_share01', action: 'open', url: 'https://mp.csdn.net/', actor: { scope: 'supervisor' } });
    await manager.act({ taskId: 't_share02', action: 'open', url: 'https://mp.csdn.net/edit', actor: { scope: 'supervisor' } });
    await manager.act({ taskId: 't_share01', action: 'open', url: 'http://127.0.0.1:5173/', actor: { scope: 'supervisor' } });
    await manager.act({ taskId: 't_share02', action: 'open', url: 'http://localhost:5173/', actor: { scope: 'supervisor' } });
    expect([0, 1, 2, 3].map(partitionOfView)).toEqual([SHARED_PARTITION, SHARED_PARTITION, partitionName('t_share01'), partitionName('t_share02')]);
    expect(h.views[0].webContents.session).toBe(h.views[1].webContents.session);
    // 同一个操作者外网、本机各一个标签页；之后的操作作用于最近用过的那个
    const state = manager.getState('t_share01');
    expect(state.tabs.map((t) => t.shared)).toEqual([true, false]);
    const next = await manager.act({ taskId: 't_share01', action: 'snapshot', actor: { scope: 'supervisor' } });
    expect(next.tabId).toBe(state.tabs[1].id);
    // 再打开外网网站回到外网那个标签页，不再新建
    await manager.act({ taskId: 't_share01', action: 'open', url: 'https://github.com/', actor: { scope: 'supervisor' } });
    expect(manager.getState('t_share01').tabs).toHaveLength(2);
  }, 20000);

  it('地址栏：外网和本机地址各用对应分区的标签页；还没打开过网页的空白标签页直接换成对的分区', async () => {
    const { manager } = setup();
    const blank = manager.tabOp('t_share03', 'new');
    const local = manager.navigateInput('t_share03', 'localhost:5173');
    let tabs = manager.getState('t_share03').tabs;
    expect(tabs.map((t) => t.id)).not.toContain(blank.tabId);
    expect(tabs.find((t) => t.id === local.tabId)?.shared).toBe(false);
    // 本机页面上输入外网网址：另用外网的标签页，本机那个保留
    const web = manager.navigateInput('t_share03', 'mp.csdn.net');
    tabs = manager.getState('t_share03').tabs;
    expect(web.tabId).not.toBe(local.tabId);
    expect(tabs.map((t) => t.shared).sort()).toEqual([false, true]);
    expect(manager.getState('t_share03').activeTabId).toBe(web.tabId);
  });

  it('后台截图、页面审查的隐藏窗口用和标签页一样的分区', async () => {
    const { manager } = setup();
    // 面板没显示：截图改在隐藏窗口里重新打开
    await manager.act({ taskId: 't_share04', action: 'open', url: 'https://mp.csdn.net/', actor: { scope: 'supervisor' } });
    const shotWin = h.wins.find((w) => w.opts.show === false);
    expect((shotWin?.opts.webPreferences as { partition?: string } | undefined)?.partition).toBe(SHARED_PARTITION);
    await manager.inspect('t_share04', { url: 'http://127.0.0.1:5173/', waitMs: 0, script: 'AUDIT_SCRIPT' });
    const auditWin = h.wins.find((w) => w.webContents._scripts.includes('AUDIT_SCRIPT'));
    expect((auditWin?.opts.webPreferences as { partition?: string } | undefined)?.partition).toBe(partitionName('t_share04'));
  });
});

describe('页面按面板的大小排版（不会只显示一半）', () => {
  beforeEach(() => {
    h.wins.length = 0;
    h.views.length = 0;
    h.page.fn = null;
    h.cdp.fn = null;
  });
  const emulation = (wc: { _cdp: Array<{ method: string; params: unknown }> }) =>
    wc._cdp
      .filter((c) => c.method.startsWith('Emulation.'))
      .map((c) => (c.method === 'Emulation.clearDeviceMetricsOverride' ? 'clear' : `${(c.params as { width: number }).width}x${(c.params as { height: number }).height}`));

  it('截图等不到画面、我们早就不等了，它后来才截完：截完以后按现在该有的样子把视口模拟再设一遍', async () => {
    const wc = new h.WebContentsView().webContents;
    const driver = new TabDriver(wc as never);
    let answer: (v: unknown) => void = () => undefined;
    h.cdp.fn = (method) =>
      method === 'Page.captureScreenshot'
        ? new Promise((r) => {
            answer = r;
          })
        : undefined;
    // 面板显示着，模型要一张 1280 宽的图；截图期间面板被收起（或被浮层盖住），截图一直等不到画面
    const shot = driver.captureCdp({ width: 1280, height: 900 }, 50).then(
      () => 'ok',
      () => 'timeout',
    );
    await new Promise((r) => setTimeout(r, 20));
    await driver.setEmulation({ width: 640, height: 600 });
    expect(await shot).toBe('timeout');
    // 收着的时候按面板最后的大小排版，不是截图前的「不模拟」
    expect(emulation(wc).at(-1)).toBe('640x600');
    // 面板又打开了
    await driver.setEmulation(null);
    expect(emulation(wc).at(-1)).toBe('clear');
    const before = wc._cdp.length;
    // 迟到的截图这时才截完：Chromium 会把开始截图时 1280 宽的模拟放回来，我们紧接着再清一次
    answer({ data: '' });
    await new Promise((r) => setTimeout(r, 10));
    expect(wc._cdp.slice(before).map((c) => c.method)).toEqual(['Emulation.clearDeviceMetricsOverride']);
  });

  it('面板上显示着，页面却没按面板的宽度排版：清掉视口模拟；对得上就什么都不发', async () => {
    const wc = new h.WebContentsView().webContents;
    const driver = new TabDriver(wc as never);
    h.page.fn = (code) => (code === '[innerWidth, innerHeight]' ? [1280, 600] : undefined);
    expect(await driver.checkShownLayout(640, 600)).toBe(false);
    expect(wc._cdp.map((c) => c.method)).toContain('Emulation.clearDeviceMetricsOverride');
    await new Promise((r) => setTimeout(r, 10));
    h.page.fn = (code) => (code === '[innerWidth, innerHeight]' ? [640, 600] : undefined);
    const n = wc._cdp.length;
    expect(await driver.checkShownLayout(640, 600)).toBe(true);
    expect(wc._cdp.length).toBe(n);
  });

  it('标签页贴到面板上、面板换了大小以后都核对一次排版，不对就修', async () => {
    const main = new h.BrowserWindow();
    const manager = new SessionBrowserManager({ onEvent: () => undefined });
    manager.bindMainWindow(() => main as never);
    manager.setScene({ taskId: 't_layout01', visible: true, bounds: { x: 300, y: 60, width: 640, height: 600 } });
    await manager.act({ taskId: 't_layout01', action: 'open', url: 'http://127.0.0.1:1/', actor: { scope: 'supervisor' } });
    const wc = h.views[0].webContents;
    // 页面还按 1280 宽排着（比如被放回了旧的视口模拟）
    h.page.fn = (code) => (code === '[innerWidth, innerHeight]' ? [1280, 900] : undefined);
    const n = wc._cdp.length;
    manager.setScene({ bounds: { x: 280, y: 60, width: 660, height: 600 } });
    await new Promise((r) => setTimeout(r, 900));
    expect(wc._cdp.slice(n).map((c) => c.method)).toContain('Emulation.clearDeviceMetricsOverride');
  });
});