// 会话浏览器：内置浏览器不再「隐藏窗口截图后销毁」，而是每个会话一个常驻、可切换的浏览器窗口。
//
// 几点设计决定：
//   * 每个会话（任务）一个独立分区 `persist:codingbot-browser-<taskId>`：Cookie、localStorage、登录态互不共享，
//     同一会话第二次打开还在原来的登录状态。分区名持久化，重启应用后仍然分开。
//   * 窗口常驻、可复用：同一个会话连续打开多个网址（例如先起本地服务再验证），在同一个窗口里导航；
//     不重复建窗口，也就不存在「截图完就没了」。
//   * 同屏只亮一个：切到别的会话时，前一会话的浏览器窗口收起来（不销毁），回到该会话再显示并恢复大小/位置。
//     这不是「共用浏览器」——只是把各自的窗口错开时间显示，状态各管各的。
//   * 只会打开 http/https：file:、javascript: 等一律拒绝，避免把本地文件带进浏览器。
//     打开新标签/新窗口的请求一律拒绝，避免模型借着页面跳出去开一堆窗口。
//   * 事件流保存每一步（正在打开/已打开/加载完成/打不开），界面据此实时显示「它在干什么」。
import { BrowserWindow } from 'electron';

export type SessionBrowserEventKind = 'open' | 'loaded' | 'error' | 'closed';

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

interface Entry {
  win: BrowserWindow;
  address: string;
  title: string;
  loading: boolean;
  timer: NodeJS.Timeout | null;
  /** 当前正在截图的页面地址：用来判断截图是不是已过期 */
  expecting: string;
  destroyed: boolean;
  consoleErrors: number;
}

export type SessionBrowserHooks = {
  onEvent: (e: SessionBrowserEvent) => void;
};

const MAX_ACTIONS = 40;
const MAX_WAIT_MS = 15_000;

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

export class SessionBrowserManager {
  private readonly entries = new Map<string, Entry>();
  private readonly actions = new Map<string, SessionBrowserEvent[]>();
  private activeTask: string | null = null;
  private seq = 0;
  /** 主界面窗口（区别于会话浏览器窗口）；由主进程在启动时注入 */
  private mainWindowGetter: () => BrowserWindow | null = () => null;

  constructor(private readonly hooks: SessionBrowserHooks) {}

  /** 主界面窗口的取值函数：浏览器状态要推给界面面板 */
  bindMainWindow(getter: () => BrowserWindow | null): void {
    this.mainWindowGetter = getter;
  }

  /** 某个会话最近的操作记录（给界面初始化用，避免刷新页面后看不到历史） */
  getActions(taskId: string): SessionBrowserEvent[] {
    return [...(this.actions.get(taskId) ?? [])];
  }

  has(taskId: string): boolean {
    const e = this.entries.get(taskId);
    return !!e && !e.destroyed && !e.win.isDestroyed();
  }

  /** 只有一个会话有浏览器时，启动就把它显示出来；多个会话时都先收起，等用户或模型操作再亮。 */
  showOnly(taskId: string | null): void {
    this.activeTask = taskId;
    for (const [id, e] of this.entries) {
      if (e.destroyed || e.win.isDestroyed()) continue;
      if (id === taskId) {
        if (!e.win.isVisible()) e.win.show();
      } else if (e.win.isVisible()) {
        e.win.hide();
      }
    }
  }

  getActive(): string | null {
    return this.activeTask;
  }

  /** 截图（主界面标签栏、节流轮询用）。page 为最近一次打开/加载完成时的地址，用来判断画面是否已过期。 */
  async capture(taskId: string): Promise<{ png: string; url: string; title: string; loading: boolean; at: number } | null> {
    const e = this.entries.get(taskId);
    if (!e || e.destroyed || e.win.isDestroyed()) return null;
    // 窗口收起时 capturePage 不可靠；这时把窗口挪出屏幕外临时显示一帧再藏回去，保证面板上始终有画面
    const hidden = !e.win.isVisible();
    let restore: [number, number] | null = null;
    const wasMinimized = e.win.isMinimized();
    if (hidden) {
      restore = e.win.getPosition() as [number, number];
      e.win.setOpacity(0);
      if (wasMinimized) e.win.restore();
      e.win.showInactive();
    }
    try {
      const img = await e.win.webContents.capturePage();
      return { png: img.toPNG().toString('base64'), url: e.win.webContents.getURL() || e.address, title: e.title, loading: e.loading, at: Date.now() };
    } finally {
      if (hidden) {
        e.win.hide();
        e.win.setOpacity(1);
        if (restore) e.win.setPosition(restore[0], restore[1]);
      }
    }
  }

  /** 关闭某个会话的浏览器（删除任务时调用） */
  close(taskId: string): void {
    const e = this.entries.get(taskId);
    if (!e) return;
    this.destroyEntry(taskId, e, '已关闭这个会话的浏览器');
  }

  closeAll(): void {
    for (const e of [...this.entries.values()]) {
      if (!e.destroyed && !e.win.isDestroyed()) e.win.destroy();
    }
    this.entries.clear();
  }

  /**
   * 打开网址：有窗口就导航，没有就建一个「可见」的窗口。
   * 返回：最终地址、标题、正文、截图、以及这次产生的操作记录（模型要把步骤告诉用户）。
   */
  async open(opts: OpenOptions): Promise<OpenOutcome> {
    const { taskId } = opts;
    const url = normalizeHttpUrl(opts.url);
    const width = clamp(opts.width, 1280, 320, 2400);
    const height = clamp(opts.height, 900, 240, 2400);
    const waitMs = clamp(opts.waitMs, 800, 0, MAX_WAIT_MS);
    const scope = opts.scope ?? 'supervisor';
    const sender = opts.sender ?? 'agent';

    const e = this.getOrCreate(taskId, width, height);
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
    this.showOnly(taskId);
    this.bringMainToFront();

    try {
      await this.navigate(taskId, e, url, width, height);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      emit('error', `打不开这个网址：${msg}`);
      throw Object.assign(new Error(`打开网页失败：${msg}`), { status: 502, actions });
    }

    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));

    const title = e.win.webContents.getTitle() || (await e.win.webContents.executeJavaScript('document.title').catch(() => '')) || '';
    e.title = String(title);
    const text = String(
      await e.win.webContents.executeJavaScript('document.body ? document.body.innerText.slice(0, 4000) : ""').catch(() => ''),
    );
    const finalUrl = e.win.webContents.getURL() || url;
    e.address = finalUrl;
    emit('loaded', `加载完成：${e.title || formatAddress(finalUrl)}`, { url: finalUrl, title: e.title });

    const image = await e.win.webContents.capturePage();
    return { url: finalUrl, title: e.title || finalUrl, text, png: image.toPNG(), actions };
  }

  /** 打开评审/自检用的网址，等一下、截一张图，不额外产生操作记录（操作记录由 open 负责）。 */
  async preview(taskId: string, opts: { url: string; width?: number; height?: number; waitMs?: number }): Promise<{ png: Buffer; url: string; title: string }> {
    const url = normalizeHttpUrl(opts.url);
    const width = clamp(opts.width, 1280, 320, 2400);
    const height = clamp(opts.height, 900, 240, 2400);
    const waitMs = clamp(opts.waitMs, 800, 0, MAX_WAIT_MS);
    const e = this.getOrCreate(taskId, width, height);
    this.showOnly(taskId);
    await this.navigate(taskId, e, url, width, height);
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
    const img = await e.win.webContents.capturePage();
    return { png: img.toPNG(), url: e.win.webContents.getURL() || url, title: e.title };
  }

  /** 打开网址后在会话浏览器里跑审计脚本（复用同一个窗口，用户看得到） */
  async inspect(
    taskId: string,
    opts: { url: string; width?: number; height?: number; waitMs?: number; script: string },
  ): Promise<AuditOutcomeInSession> {
    const url = normalizeHttpUrl(opts.url);
    const width = clamp(opts.width, 1280, 320, 2400);
    const height = clamp(opts.height, 900, 240, 2400);
    const waitMs = clamp(opts.waitMs, 800, 0, MAX_WAIT_MS);
    const e = this.getOrCreate(taskId, width, height);
    this.showOnly(taskId);
    this.bringMainToFront();
    e.consoleErrors = 0;
    let loadError = '';
    const onFail = (_ev: unknown, code: number, desc: string, _u: string, isMainFrame: boolean) => {
      if (!isMainFrame || code === -3) return;
      loadError = `${code} ${desc}`;
    };
    e.win.webContents.on('did-fail-load', onFail);
    try {
      await this.navigate(taskId, e, url, width, height);
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      const raw = (await e.win.webContents.executeJavaScript(opts.script)) as Partial<AuditOutcomeInSession> | undefined;
      const issues = Array.isArray(raw?.issues) ? [...raw.issues] : [];
      const counts = raw?.counts ?? { elements: 0, clickable: 0, textLen: 0, viewport: width };
      if (!Array.isArray(raw?.issues)) {
        issues.push({ kind: 'audit-failed', detail: '审查脚本没有返回结果（页面可能崩溃或还没渲染），这次审查不算通过' });
      }
      if (loadError) issues.push({ kind: 'load-failed', detail: `页面没打开成功：${loadError}` });
      return {
        url: e.win.webContents.getURL() || url,
        title: String(raw?.title ?? e.title),
        ok: issues.length === 0,
        issues,
        counts,
        consoleErrors: e.consoleErrors,
      };
    } finally {
      e.win.webContents.removeListener('did-fail-load', onFail);
    }
  }

  private record(taskId: string, ev: SessionBrowserEvent): void {
    const list = this.actions.get(taskId) ?? [];
    list.push(ev);
    if (list.length > MAX_ACTIONS) list.splice(0, list.length - MAX_ACTIONS);
    this.actions.set(taskId, list);
  }

  private getOrCreate(taskId: string, width: number, height: number): Entry {
    const existing = this.entries.get(taskId);
    if (existing && !existing.destroyed && !existing.win.isDestroyed()) return existing;

    const win = new BrowserWindow({
      width,
      height,
      minWidth: 420,
      minHeight: 320,
      show: false,
      title: '码班 内置浏览器',
      autoHideMenuBar: true,
      backgroundColor: '#0a0a0a',
      // 每个会话一个分区：Cookie/登录态互不共享，且同一会话重启后仍在
      webPreferences: {
        partition: partitionName(taskId),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        spellcheck: false,
      },
    });
    const entry: Entry = {
      win,
      address: '',
      title: '',
      loading: true,
      timer: null,
      expecting: '',
      destroyed: false,
      consoleErrors: 0,
    };
    this.entries.set(taskId, entry);

    // 不许页面自己弹新窗（模型需要开新页面时再调 browser 工具，这样每一步都看得见）
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (ev, target) => {
      if (!/^https?:\/\//i.test(target)) ev.preventDefault();
    });
    win.webContents.on('did-start-loading', () => {
      entry.loading = true;
      this.sendState(taskId);
    });
    win.webContents.on('did-finish-load', () => {
      entry.loading = false;
      entry.address = win.webContents.getURL() || entry.address;
      entry.title = win.webContents.getTitle() || entry.title;
      this.sendState(taskId);
    });
    win.webContents.on('did-fail-load', (_ev, code, desc, validatedURL, isMainFrame) => {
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
    win.webContents.on('page-title-updated', (_ev, title) => {
      entry.title = title;
      this.sendState(taskId);
    });
    win.on('focus', () => {
      // 用户直接点会话浏览器窗口，也认为切到了这个会话
      if (this.activeTask !== taskId) {
        const prev = this.activeTask;
        this.activeTask = taskId;
        if (prev) this.sendState(prev);
      }
      this.activeTask = taskId;
      this.sendState(taskId);
    });
    win.webContents.on('console-message', (...args: unknown[]) => {
      const second = args[1] as unknown;
      const level = typeof second === 'object' && second !== null ? (second as { level?: unknown }).level : second;
      const isError = level === 3 || level === 'error' || String(level).toLowerCase() === 'error';
      if (isError) entry.consoleErrors += 1;
    });
    win.webContents.on('render-process-gone', () => {
      entry.consoleErrors += 1;
    });
    win.on('closed', () => {
      entry.destroyed = true;
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = null;
      this.entries.delete(taskId);
      void this.pushEvent({ kind: 'closed', taskId, url: entry.address, detail: '浏览器窗口已关闭', sender: 'agent' });
    });
    return entry;
  }

  private async navigate(taskId: string, e: Entry, url: string, width: number, height: number): Promise<void> {
    if (e.win.isDestroyed()) throw new Error('浏览器窗口已经不在了');
    e.expecting = url;
    e.loading = true;
    e.address = url;
    try {
      const [cw, ch] = e.win.getContentSize();
      if (Math.abs(cw - width) > 8 || Math.abs(ch - height) > 8) e.win.setContentSize(width, height);
      await e.win.loadURL(url);
    } catch (err) {
      // 页面自己跳转到别的地址时，loadURL 会以 ERR_ABORTED 失败，但窗口已经在新地址上了，应该算成功
      const now = e.win.webContents.getURL();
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

  /** 告诉主界面某个会话的浏览器状态变了（loading/标题/画面），界面对应会话的面板据此刷新 */
  private sendState(taskId: string): void {
    const e = this.entries.get(taskId);
    if (!e || e.destroyed) return;
    const main = this.mainWindowGetter();
    if (!main) return;
    main.webContents.send('browser:state', {
      taskId,
      active: this.activeTask === taskId,
      url: e.win.webContents.getURL() || e.address,
      title: e.title,
      loading: e.loading,
      visible: e.win.isVisible(),
    });
  }

  /**
   * 模型要操作浏览器时，把主界面拉到前台并且不抢键盘焦点（方便用户一边看、一边继续输入）。
   * 主界面被最小化/收进托盘时恢复出来；没有主界面就什么都不做。
   */
  private bringMainToFront(): void {
    const main = this.mainWindowGetter();
    if (!main || main.isDestroyed()) return;
    if (main.isMinimized()) main.restore();
    if (!main.isVisible()) main.showInactive();
    main.moveTop();
  }

  private destroyEntry(taskId: string, e: Entry, detail: string): void {
    e.destroyed = true;
    if (e.timer) clearTimeout(e.timer);
    e.timer = null;
    this.entries.delete(taskId);
    if (!e.win.isDestroyed()) e.win.destroy();
    void this.pushEvent({ kind: 'closed', taskId, url: e.address, detail, sender: 'agent' });
  }
}
