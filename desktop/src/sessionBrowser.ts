// 会话浏览器：每个会话一个 WebContentsView，直接嵌在主窗口里，不再另开窗口。
//
// 几点设计决定：
//   * 每个会话（任务）一个独立分区 `persist:codingbot-browser-<taskId>`：Cookie、localStorage、登录态互不共享，
//     同一会话第二次打开还在原来的登录状态。分区名持久化，重启应用后仍然分开。
//   * 「打开浏览器」= 切到主窗口的「浏览器」标签页，并把主界面已有的地址栏/步骤条一起亮出来；
//     用户不会看到任何额外的系统窗口，关掉标签页视图就释放。
//   * 同屏只亮一个：切到「对话」或别的标签时把视图摘下来（不销毁），回到「浏览器」再挂回去，状态各管各的。
//   * 只会打开 http/https：file:、javascript: 等一律拒绝，避免把本地文件带进浏览器。
//     打开新标签/新窗口的请求一律拒绝，避免模型借着页面跳出去开一堆视图。
//   * 事件流保存每一步（正在打开/已加载/打不开/关闭/用户操作），界面据此实时显示「它在干什么」。
import { BrowserWindow, WebContentsView } from 'electron';
import type { Rectangle } from 'electron';

export type SessionBrowserEventKind = 'open' | 'loaded' | 'error' | 'navigate' | 'closed';

export interface SessionBrowserEvent {
  seq: number;
  ts: number;
  kind: SessionBrowserEventKind;
  /** 会话（任务）id，界面按它过滤 */
  taskId: string;
  url: string;
  title?: string;
  /** 给人看的一句话，例如「正在打开 http://127.0.0.1:5173/」「页面加载完成」 */
  detail: string;
  scope?: 'supervisor' | 'worker';
  runId?: string;
  sender?: 'agent' | 'user';
}

export interface SessionBrowserSnapshot {
  taskId: string;
  url: string;
  title: string;
  loading: boolean;
  /** png 的 base64，直接给 <img src> 用 */
  png: string;
  at: number;
}

export interface OpenOptions {
  taskId: string;
  url: string;
  width?: number;
  height?: number;
  /** 打开后等多久再提交给模型（毫秒） */
  waitMs?: number;
  scope?: 'supervisor' | 'worker';
  runId?: string;
  sender?: 'agent' | 'user';
}

export interface OpenOutcome {
  url: string;
  title: string;
  text: string;
  png: Buffer;
  actions: SessionBrowserEvent[];
}

/** 在会话浏览器里量页面：不截图、不靠模型主观判断 */
export interface AuditOutcomeInSession {
  url: string;
  title: string;
  ok: boolean;
  issues: Array<{ kind: string; detail: string; selector?: string }>;
  counts: { elements: number; clickable: number; textLen: number; viewport: number };
  consoleErrors: number;
}

/** 主界面报告给主进程：当前在哪个任务、什么标签、浏览器内容区多大 */
export interface BrowserSessionState {
  taskId: string | null;
  tab: string;
  bounds: Rectangle;
}

interface Entry {
  view: WebContentsView;
  address: string;
  title: string;
  loading: boolean;
  destroyed: boolean;
  consoleErrors: number;
}

export type SessionBrowserHooks = {
  onEvent: (e: SessionBrowserEvent) => void;
  /** 会话浏览器状态变了（加载中/标题/地址/前进后退可用性），通知界面刷新工具栏 */
  onState?: (s: {
    taskId: string;
    active: boolean;
    url: string;
    title: string;
    loading: boolean;
    canGoBack: boolean;
    canGoForward: boolean;
  }) => void;
  /** 想切到某个任务（用户让模型打开网页时会自动切过去） */
  focusTask?: (taskId: string) => void;
};

const MAX_ACTIONS = 60;
const MAX_WAIT_MS = 15_000;
const MIN_W = 240;
const MIN_H = 160;

function clamp(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function formatAddress(url: string): string {
  try {
    const u = new URL(url);
    const p = u.pathname === '/' ? '' : u.pathname;
    return `${u.host}${p}${u.search}`;
  } catch {
    return url;
  }
}

/** 分区名只能包含小写字母、数字和少数符号，任务 id 形如 t_xxx，已经满足；再做一次白名单过滤防止注入。 */
export function partitionName(taskId: string): string {
  const safe = String(taskId ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safe) throw Object.assign(new Error('会话 id 不合法'), { status: 400 });
  return `persist:codingbot-browser-${safe}`;
}

/** 只允许 http(s)，其它协议不进浏览器 */
export function normalizeHttpUrl(raw: unknown): string {
  const url = String(raw ?? '').trim();
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw Object.assign(new Error(`网址不合法：${url || '(空)'}`), { status: 400 });
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw Object.assign(new Error('只能打开 http:// 或 https:// 的网页'), { status: 400 });
  }
  return u.href;
}

/** 地址栏输入：https://a.com、a.com、127.0.0.1:5173/x 都能接受，补齐协议；其它协议拒绝 */
export function normalizeAddressInput(raw: unknown): string {
  const text = String(raw ?? '').trim();
  if (!text) throw Object.assign(new Error('地址不能为空'), { status: 400 });
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text)) return normalizeHttpUrl(text);
  return normalizeHttpUrl(`https://${text}`);
}

/** 把内容区夹进主窗口；界面上报的坐标可能因为窗口缩小而越界 */
function fitBounds(b: unknown): Rectangle | null {
  if (!b || typeof b !== 'object') return null;
  const o = b as Record<string, unknown>;
  const x = clamp(o.x, 0, -2000, 8000);
  const y = clamp(o.y, 0, -2000, 8000);
  const width = clamp(o.width, 0, 0, 8000);
  const height = clamp(o.height, 0, 0, 8000);
  if (width < MIN_W || height < MIN_H) return null;
  return { x, y, width, height };
}

export class SessionBrowserManager {
  private readonly entries = new Map<string, Entry>();
  private readonly actions = new Map<string, SessionBrowserEvent[]>();
  private seq = 0;
  /** 当前任务 / 当前标签 / 浏览器内容区：由界面每次报告 */
  private taskId: string | null = null;
  private tab = 'chat';
  private bounds: Rectangle | null = null;
  /** 主界面窗口（浏览器视图挂在它身上）；由主进程在启动时注入 */
  private mainWindowGetter: () => BrowserWindow | null = () => null;
  private wired = new WeakSet<BrowserWindow>();

  constructor(private readonly hooks: SessionBrowserHooks) {}

  /** 主界面窗口的取值函数：浏览器视图要挂到它上面，状态也要推给它 */
  bindMainWindow(getter: () => BrowserWindow | null): void {
    this.mainWindowGetter = getter;
  }

  /** 某个会话最近的操作记录（给界面初始化用，避免刷新页面后看不到历史） */
  getActions(taskId: string): SessionBrowserEvent[] {
    return [...(this.actions.get(taskId) ?? [])];
  }

  has(taskId: string): boolean {
    const e = this.entries.get(taskId);
    return !!e && !e.destroyed && !e.view.webContents.isDestroyed();
  }

  /** 当前挂着的任务（没有挂任何浏览器视图就是 null） */
  getActive(): string | null {
    const e = this.findMounted();
    return e ? e.taskId : null;
  }

  /**
   * 界面报告自己的布局：当前任务、当前标签、浏览器内容区（窗口内坐标）。
   * 只有「当前任务 + 浏览器标签 + 有内容区」三者同时成立时才挂视图，否则摘下来。
   */
  setScene(scene: Partial<BrowserSessionState>): void {
    if ('taskId' in scene) this.taskId = typeof scene.taskId === 'string' && scene.taskId && scene.taskId !== 'new' ? scene.taskId : null;
    if (typeof scene.tab === 'string') this.tab = scene.tab;
    if ('bounds' in scene) this.bounds = fitBounds(scene.bounds);
    this.applyScene();
  }

  getScene(): BrowserSessionState {
    return { taskId: this.taskId, tab: this.tab, bounds: this.bounds ?? { x: 0, y: 0, width: 0, height: 0 } };
  }

  /** 只给验收/排查用：视图是否挂进主窗口、渲染是否活跃 */
  debugState(): unknown {
    const main = this.mainWindowGetter();
    if (!main || main.isDestroyed()) return { main: false };
    const children = main.contentView.children as unknown as WebContentsView[];
    return {
      main: true,
      mainBounds: main.getContentBounds(),
      children: children.length,
      views: [...this.entries].map(([taskId, e]) => {
        let bg = '';
        try {
          bg = e.view.webContents.isDestroyed() ? 'destroyed' : 'alive';
        } catch {
          bg = 'error';
        }
        return {
          taskId,
          destroyed: e.destroyed,
          mounted: children.includes(e.view),
          visible: (() => {
            try {
              return e.view.getVisible();
            } catch {
              return null;
            }
          })(),
          bounds: (() => {
            try {
              return e.view.getBounds();
            } catch {
              return null;
            }
          })(),
          wc: bg,
        };
      }),
    };
  }

  /** 重新贴一下视图位置（窗口缩放时界面会重报 bounds，这里也能单独调） */
  refresh(): void {
    this.applyScene();
  }

  /** 地址栏「打开」：在指定会话里导航到用户输入的地址 */
  async navigateInput(taskId: string, raw: string): Promise<OpenOutcome> {
    const url = normalizeAddressInput(raw);
    return this.open({ taskId, url, sender: 'user', waitMs: 0 });
  }

  /** 工具栏按钮：后退 / 前进 / 刷新 / 停止 */
  control(taskId: string, action: 'back' | 'forward' | 'reload' | 'stop'): { ok: boolean; error?: string } {
    const e = this.entries.get(taskId);
    if (!e || e.destroyed || e.view.webContents.isDestroyed()) return { ok: false, error: '这个会话还没有打开过浏览器' };
    const wc = e.view.webContents;
    if (action === 'back' && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
    else if (action === 'forward' && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
    else if (action === 'reload') wc.reload();
    else if (action === 'stop') wc.stop();
    this.sendState(taskId);
    return { ok: true };
  }

  /** 轻量状态（不截屏，给工具栏与顶部标签指示灯用） */
  getState(taskId: string): {
    ok: boolean;
    open: boolean;
    url: string;
    title: string;
    loading: boolean;
    canGoBack: boolean;
    canGoForward: boolean;
    error?: string;
  } {
    const e = this.entries.get(taskId);
    if (!e || e.destroyed || e.view.webContents.isDestroyed()) {
      return { ok: false, open: false, url: '', title: '', loading: false, canGoBack: false, canGoForward: false, error: '这个会话还没有打开过浏览器' };
    }
    const wc = e.view.webContents;
    let canGoBack = false;
    let canGoForward = false;
    try {
      canGoBack = wc.navigationHistory.canGoBack();
      canGoForward = wc.navigationHistory.canGoForward();
    } catch {
      /* 忽略 */
    }
    return {
      ok: true,
      open: true,
      url: wc.getURL() || e.address,
      title: e.title,
      loading: e.loading,
      canGoBack,
      canGoForward,
    };
  }

  /** 截图（面板/工具栏用）。内嵌视图直接 capturePage，不需要临时显示窗口。 */
  async capture(taskId: string): Promise<{ png: string; url: string; title: string; loading: boolean; at: number } | null> {
    const e = this.entries.get(taskId);
    if (!e || e.destroyed || e.view.webContents.isDestroyed()) return null;
    try {
      const img = await e.view.webContents.capturePage();
      return {
        png: img.toPNG().toString('base64'),
        url: e.view.webContents.getURL() || e.address,
        title: e.title,
        loading: e.loading,
        at: Date.now(),
      };
    } catch {
      return null;
    }
  }

  /** 关闭某个会话的浏览器（删除任务或用户点关闭时调用） */
  close(taskId: string): void {
    this.actions.delete(taskId);
    const e = this.entries.get(taskId);
    if (!e) return;
    this.destroyEntry(taskId, e, '已关闭这个会话的浏览器');
  }

  closeAll(): void {
    const main = this.mainWindowGetter();
    for (const [id, e] of [...this.entries]) {
      e.destroyed = true;
      if (main && !main.isDestroyed()) {
        try {
          main.contentView.removeChildView(e.view);
        } catch {
          /* 已经摘下来了 */
        }
      }
      if (!e.view.webContents.isDestroyed()) e.view.webContents.close();
      this.entries.delete(id);
    }
  }

  /**
   * 打开网址：切到浏览器标签、在内容区里加载。
   * 返回：最终地址、标题、正文、截图、以及这次产生的操作记录（模型要把步骤告诉用户）。
   */
  async open(opts: OpenOptions): Promise<OpenOutcome> {
    const { taskId } = opts;
    const url = normalizeHttpUrl(opts.url);
    const waitMs = clamp(opts.waitMs, 0, 0, MAX_WAIT_MS);
    const scope = opts.scope ?? 'supervisor';
    const sender = opts.sender ?? 'agent';
    const e = this.getOrCreate(taskId);
    const actions: SessionBrowserEvent[] = [];
    const emit = (kind: SessionBrowserEventKind, detail: string, extra: Partial<SessionBrowserEvent> = {}) => {
      const ev: SessionBrowserEvent = {
        seq: ++this.seq,
        ts: Date.now(),
        kind,
        taskId,
        url: extra.url ?? e.address,
        scope,
        runId: opts.runId,
        sender,
        detail,
        ...(extra.title ? { title: extra.title } : {}),
      };
      actions.push(ev);
      this.record(taskId, ev);
      try {
        this.hooks.onEvent(ev);
      } catch {
        /* 主进程回调不应该影响模型流程 */
      }
    };

    emit('open', `正在打开 ${url}`);
    this.taskId = taskId;
    this.tab = 'browser';
    this.applyScene();
    emit('navigate', '切换到浏览器标签');
    try {
      this.hooks.focusTask?.(taskId);
    } catch {
      /* 界面不在就不管 */
    }

    try {
      await this.load(taskId, e, url);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      emit('error', `打不开这个网址：${msg}`);
      throw Object.assign(new Error(`打开网页失败：${msg}`), { status: 502, actions });
    }

    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));

    const wc = e.view.webContents;
    const title = wc.getTitle() || (await wc.executeJavaScript('document.title').catch(() => '')) || '';
    e.title = String(title);
    const text = String(
      await wc.executeJavaScript('document.body ? document.body.innerText.slice(0, 4000) : ""').catch(() => ''),
    );
    const finalUrl = wc.getURL() || url;
    e.address = finalUrl;
    emit('loaded', `加载完成：${e.title || formatAddress(finalUrl)}`, { url: finalUrl, title: e.title });

    const image = await wc.capturePage();
    return { url: finalUrl, title: e.title || finalUrl, text, png: image.toPNG(), actions };
  }

  /** 打开评审/自检用的网址，等一下、截一张图，不额外产生操作记录（操作记录由 open 负责）。 */
  async preview(taskId: string, opts: { url: string; width?: number; height?: number; waitMs?: number }): Promise<{ png: Buffer; url: string; title: string }> {
    const url = normalizeHttpUrl(opts.url);
    const waitMs = clamp(opts.waitMs, 800, 0, MAX_WAIT_MS);
    const e = this.getOrCreate(taskId);
    this.taskId = taskId;
    this.tab = 'browser';
    this.applyScene();
    await this.load(taskId, e, url);
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
    const img = await e.view.webContents.capturePage();
    return { png: img.toPNG(), url: e.view.webContents.getURL() || url, title: e.title };
  }

  /**
   * 审查页面：可见视图里照常打开给用户看，但测量放在同分区的隐藏窗口里做。
   * 视口尺寸由参数决定，不受界面有没有显示浏览器、窗口有没有最小化影响。
   */
  async inspect(
    taskId: string,
    opts: { url: string; width?: number; height?: number; waitMs?: number; script: string },
  ): Promise<AuditOutcomeInSession> {
    const url = normalizeHttpUrl(opts.url);
    const width = clamp(opts.width, 1280, 320, 2400);
    const height = clamp(opts.height, 900, 240, 2400);
    const waitMs = clamp(opts.waitMs, 800, 0, MAX_WAIT_MS);
    const e = this.getOrCreate(taskId);
    this.taskId = taskId;
    this.tab = 'browser';
    this.applyScene();
    // 用户仍然看得到这次打开的页面；可见视图打不开不影响审查结果
    try {
      await this.load(taskId, e, url);
      await this.pushEvent({
        kind: 'loaded',
        taskId,
        url: e.address || url,
        detail: `审查页面：${formatAddress(e.address || url)}`,
        sender: 'agent',
      });
    } catch {
      /* 可见视图只是给用户看的，审查用隐藏窗口 */
    }

    const win = new BrowserWindow({
      show: false,
      width,
      height,
      webPreferences: {
        // 跟会话共用分区：Cookie / 登录态一致
        partition: partitionName(taskId),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
      },
    });
    let consoleErrors = 0;
    let loadError = '';
    const wc = win.webContents;
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (ev, target) => {
      try {
        const u = new URL(target);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') ev.preventDefault();
      } catch {
        ev.preventDefault();
      }
    });
    wc.on('console-message', (...args: unknown[]) => {
      const second = args[1] as unknown;
      const level = typeof second === 'object' && second !== null ? (second as { level?: unknown }).level : second;
      const isError = level === 3 || level === 'error' || String(level).toLowerCase() === 'error';
      if (isError) consoleErrors += 1;
    });
    const onFail = (_ev: unknown, code: number, desc: string, _u: string, isMainFrame: boolean) => {
      if (!isMainFrame || code === -3) return;
      loadError = `${code} ${desc}`;
    };
    wc.on('did-fail-load', onFail);
    try {
      // 内容区必须正好是要求的尺寸，不能把窗口边框算进去
      win.setContentSize(width, height);
      let loadTimer: NodeJS.Timeout | null = null;
      await Promise.race([
        win.loadURL(url),
        new Promise<never>((_res, rej) => {
          loadTimer = setTimeout(() => rej(new Error('页面加载超时（60 秒）')), 60_000);
        }),
      ]).finally(() => {
        if (loadTimer) clearTimeout(loadTimer);
      });
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      const raw = (await wc.executeJavaScript(opts.script)) as Partial<AuditOutcomeInSession> | undefined;
      const issues = Array.isArray(raw?.issues) ? [...raw.issues] : [];
      const counts = raw?.counts ?? { elements: 0, clickable: 0, textLen: 0, viewport: width };
      if (!Array.isArray(raw?.issues)) {
        issues.push({ kind: 'audit-failed', detail: '审查脚本没有返回结果（页面可能崩溃或还没渲染），这次审查不算通过' });
      }
      if (loadError) issues.push({ kind: 'load-failed', detail: `页面没打开成功：${loadError}` });
      return {
        url: wc.getURL() || url,
        title: String(raw?.title ?? wc.getTitle()),
        ok: issues.length === 0,
        issues,
        counts,
        consoleErrors,
      };
    } finally {
      wc.removeListener('did-fail-load', onFail);
      if (!win.isDestroyed()) win.destroy();
    }
  }

  private findMounted(): { taskId: string; entry: Entry } | null {
    const main = this.mainWindowGetter();
    if (!main || main.isDestroyed()) return null;
    const children = main.contentView.children as unknown as WebContentsView[];
    for (const [taskId, entry] of this.entries) {
      if (entry.destroyed) continue;
      if (children.includes(entry.view)) return { taskId, entry };
    }
    return null;
  }

  /** 按当前场景挂/摘视图。任何一步出错都降级为「不显示」，不让界面崩。 */
  private applyScene(): void {
    const main = this.mainWindowGetter();
    if (!main || main.isDestroyed()) return;
    this.wireMain(main);
    const want = this.taskId && this.tab === 'browser' ? this.entries.get(this.taskId) : undefined;
    const show = want && !want.destroyed && !want.view.webContents.isDestroyed() && this.bounds ? want : null;
    const children = main.contentView.children as unknown as WebContentsView[];

    for (const [id, e] of this.entries) {
      if (e.destroyed) continue;
      const mounted = children.includes(e.view);
      const shouldMount = show === e;
      if (mounted && !shouldMount) {
        try {
          main.contentView.removeChildView(e.view);
        } catch {
          /* 忽略 */
        }
        this.sendState(id);
      } else if (!mounted && shouldMount) {
        try {
          // z-order 显式放最上层：Windows 上后加的视图未必总在最前
          main.contentView.addChildView(e.view, main.contentView.children.length);
        } catch {
          /* 忽略 */
        }
        this.sendState(id);
      }
      if (shouldMount && this.bounds) {
        try {
          e.view.setBounds(this.bounds);
          e.view.setVisible(true);
        } catch {
          /* 忽略 */
        }
      }
    }
  }

  /** 主窗口缩放/最大化时，界面重新量一遍内容区再报上来；这里兜底跟随一次 */
  private wireMain(main: BrowserWindow): void {
    if (this.wired.has(main)) return;
    this.wired.add(main);
    const bump = () => {
      if (this.bounds) this.applyScene();
    };
    main.on('resize', bump);
    main.on('maximize', bump);
    main.on('unmaximize', bump);
  }

  private record(taskId: string, ev: SessionBrowserEvent): void {
    const list = this.actions.get(taskId) ?? [];
    list.push(ev);
    if (list.length > MAX_ACTIONS) list.splice(0, list.length - MAX_ACTIONS);
    this.actions.set(taskId, list);
  }

  private getOrCreate(taskId: string): Entry {
    const existing = this.entries.get(taskId);
    if (existing && !existing.destroyed && !existing.view.webContents.isDestroyed()) {
      // LRU：把最近使用的视图移到 Map 尾部
      this.entries.delete(taskId);
      this.entries.set(taskId, existing);
      return existing;
    }
    // 控制常驻 Chromium 视图上限（最多 5 个），超出的自动回收最久未用的非当前会话
    const MAX_LIVE_VIEWS = 5;
    if (this.entries.size >= MAX_LIVE_VIEWS) {
      for (const [oldId, oldEntry] of this.entries) {
        if (oldId !== taskId && oldId !== this.taskId) {
          this.destroyEntry(oldId, oldEntry, '长时间未切换，已释放后台页面内存');
          break;
        }
      }
    }

    const view = new WebContentsView({
      webPreferences: {
        // 每个会话一个分区：Cookie/登录态互不共享，且同一会话重启后仍在
        partition: partitionName(taskId),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        spellcheck: false,
      },
    });
    // 跟主界面底色一致：网页首帧画出来之前就是这个色，不会闪一块白
    view.setBackgroundColor('#171717');
    const entry: Entry = {
      view,
      address: '',
      title: '',
      loading: true,
      destroyed: false,
      consoleErrors: 0,
    };
    this.entries.set(taskId, entry);

    const wc = view.webContents;

    // 不许页面自己弹新窗（模型需要开新页面时再调 browser 工具，这样每一步都看得见）
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (ev, target) => {
      if (!/^https?:\/\//i.test(target)) ev.preventDefault();
    });
    wc.on('did-start-loading', () => {
      entry.loading = true;
      this.sendState(taskId);
    });
    wc.on('did-finish-load', () => {
      entry.loading = false;
      entry.address = wc.getURL() || entry.address;
      entry.title = wc.getTitle() || entry.title;
      this.sendState(taskId);
    });
    wc.on('did-fail-load', (_ev, code, desc, validatedURL, isMainFrame) => {
      // -3 是「被中止」，通常是页面重定向，不算失败
      if (!isMainFrame || code === -3) return;
      entry.loading = false;
      this.sendState(taskId);
      void this.pushEvent({
        kind: 'error',
        taskId,
        url: validatedURL || entry.address,
        detail: `页面没加载成功：${code} ${desc}`,
        sender: 'agent',
      });
    });
    wc.on('did-navigate', (_ev, url) => {
      entry.address = url;
      this.sendState(taskId);
    });
    wc.on('did-navigate-in-page', (_ev, url) => {
      entry.address = url;
      this.sendState(taskId);
    });
    wc.on('page-title-updated', (_ev, title) => {
      entry.title = title;
      this.sendState(taskId);
    });
    wc.on('console-message', (...args: unknown[]) => {
      const second = args[1] as unknown;
      const level = typeof second === 'object' && second !== null ? (second as { level?: unknown }).level : second;
      const isError = level === 3 || level === 'error' || String(level).toLowerCase() === 'error';
      if (isError) entry.consoleErrors += 1;
    });
    wc.on('render-process-gone', () => {
      entry.consoleErrors += 1;
      entry.loading = false;
      this.sendState(taskId);
    });
    return entry;
  }

  private async load(taskId: string, e: Entry, url: string): Promise<void> {
    if (e.destroyed || e.view.webContents.isDestroyed()) throw new Error('浏览器已经不在了');
    e.loading = true;
    e.address = url;
    this.sendState(taskId);
    try {
      await e.view.webContents.loadURL(url);
    } catch (err) {
      // 页面自己跳转到别的地址时，loadURL 会以 ERR_ABORTED 失败，但视图已经在新地址上了，应该算成功
      const now = e.view.webContents.getURL();
      if (now && now !== url && /^https?:\/\//i.test(now)) {
        e.address = now;
        return;
      }
      e.loading = false;
      throw err;
    } finally {
      e.loading = false;
    }
    this.sendState(taskId);
  }

  private async pushEvent(e: Omit<SessionBrowserEvent, 'seq' | 'ts'>): Promise<void> {
    const ev: SessionBrowserEvent = { ...e, seq: ++this.seq, ts: Date.now() };
    this.record(e.taskId, ev);
    try {
      this.hooks.onEvent(ev);
    } catch {
      /* 忽略 */
    }
  }

  /** 告诉主界面某个会话的浏览器状态变了（loading/标题/画面/前进后退），工具栏据此刷新 */
  private sendState(taskId: string): void {
    const e = this.entries.get(taskId);
    const main = this.mainWindowGetter();
    if (!e || e.destroyed || !main || main.isDestroyed()) return;
    const wc = e.view.webContents;
    const alive = !wc.isDestroyed();
    let canGoBack = false;
    let canGoForward = false;
    try {
      canGoBack = alive && wc.navigationHistory.canGoBack();
      canGoForward = alive && wc.navigationHistory.canGoForward();
    } catch {
      /* 导航历史还没就绪 */
    }
    const state = {
      taskId,
      active: this.taskId === taskId && this.tab === 'browser',
      url: alive ? wc.getURL() || e.address : e.address,
      title: e.title,
      loading: e.loading,
      canGoBack,
      canGoForward,
    };
    try {
      this.hooks.onState?.(state);
    } catch {
      /* 忽略 */
    }
    try {
      main.webContents.send('browser:state', state);
    } catch {
      /* 主界面还没就绪 */
    }
  }

  private destroyEntry(taskId: string, e: Entry, detail: string): void {
    e.destroyed = true;
    this.entries.delete(taskId);
    const main = this.mainWindowGetter();
    if (main && !main.isDestroyed()) {
      try {
        main.contentView.removeChildView(e.view);
      } catch {
        /* 没挂上 */
      }
    }
    if (!e.view.webContents.isDestroyed()) e.view.webContents.close();
    void this.pushEvent({ kind: 'closed', taskId, url: e.address, detail, sender: 'agent' });
  }
}
