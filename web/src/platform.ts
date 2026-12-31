
import { tr } from './i18n';/** 桌面版通过 preload 注入的接口；网页版没有，所有用到它的地方都要能降级。 */
export interface DesktopApi {
  isDesktop: true;
  platform: string;
  pickFolder(): Promise<string | null>;
  openPath(p: string): Promise<{ ok: boolean; error?: string }>;
  notify(o: { title: string; body: string; taskId?: string }): Promise<void>;
  restartServer(): Promise<void>;
  openLogs(): Promise<void>;
  /** 告诉主进程界面语言：托盘菜单、对话框、通知跟着换（老版本主进程没有这个方法） */
  setLanguage?(lang: 'en' | 'zh'): Promise<void>;
  /** 外观主题偏好（system/light/dark）：主进程的 nativeTheme、标题栏、窗口底色跟着换（老版本主进程没有这个方法） */
  setTheme?(theme: 'system' | 'light' | 'dark'): Promise<void>;
  /** 自动更新（老版本主进程没有这些方法） */
  updateState?(): Promise<unknown>;
  checkForUpdates?(): Promise<unknown>;
  installUpdate?(confirmed: boolean): Promise<{ ok: boolean; busy?: number; error?: string }>;
  onUpdateState?(cb: (s: unknown) => void): () => void;
  /** 开机自启动（老版本主进程没有这些方法；开发版 supported=false） */
  getAutoStart?(): Promise<{ supported: boolean; on: boolean }>;
  setAutoStart?(on: boolean): Promise<{ ok: boolean; on?: boolean; error?: string }>;
  /** 界面里改了主动帮忙的设置：托盘上的开关跟着变 */
  proactiveChanged?(): Promise<void>;
  /** 托盘上改了设置：界面重新读一遍 */
  onSettingsChanged?(cb: () => void): () => void;
  /** 关闭确认：最小化到托盘 / 退出 / 取消 */
  quitDecision(decision: 'tray' | 'quit' | 'cancel'): Promise<void>;
  /** 主进程请求弹关闭确认框；busy 为正在运行的任务数 */
  onQuitPrompt(cb: (info: { busy: number }) => void): () => void;
  onOpenTask(cb: (taskId: string) => void): () => void;
  /** 某个会话浏览器的状态（不截屏），用 readBrowserState 整理后再用 */
  browserState?(taskId: string): Promise<unknown>;
  /** 当前标签页的画面（弹窗盖住面板时拿来垫底） */
  browserSnapshot(
    taskId: string,
    opts?: { format?: 'png' | 'jpeg' },
  ): Promise<{ ok: boolean; png?: string; mime?: string; url?: string; title?: string; loading?: boolean; at?: number; error?: string }>;
  /** 关掉某个会话的浏览器 */
  browserClose(taskId: string): Promise<{ ok: boolean; error?: string }>;
  /** 任务被删：关掉它的浏览器并释放状态 */
  browserDrop(taskId: string): Promise<{ ok: boolean; error?: string }>;
  /** 同步界面布局：当前任务 / 面板是否显示 / 面板内容区（窗口内坐标） */
  browserScene(scene: {
    taskId?: string | null;
    visible?: boolean;
    bounds?: { x: number; y: number; width: number; height: number } | null;
  }): Promise<{ ok: boolean; error?: string }>;
  /** 地址栏回车：在用户自己的标签页里打开（只允许 http/https） */
  browserNavigate(taskId: string, url: string): Promise<{ ok: boolean; url?: string; tabId?: string; error?: string }>;
  /** 工具栏：后退 / 前进 / 刷新 / 停止 */
  browserControl(taskId: string, action: 'back' | 'forward' | 'reload' | 'stop'): Promise<{ ok: boolean; error?: string }>;
  /** 标签栏：切换 / 关闭 / 新建 */
  browserTab?(taskId: string, op: 'select' | 'close' | 'new', tabId?: string): Promise<{ ok: boolean; tabId?: string; error?: string }>;
  /** 「我来接手」/「交还」：接手期间班头和工人的浏览器操作一律被拒（老版本主进程没有这个方法） */
  browserTakeover?(taskId: string, on: boolean): Promise<{ ok: boolean; takeover?: boolean; error?: string }>;
  /** 当前显示在面板里的是哪个会话的浏览器 */
  browserActive(): Promise<{ taskId: string | null }>;
  /** 模型在某个会话里打开了网页（界面据此展开浏览器面板，不切换会话） */
  onBrowserAgentOpened?(cb: (taskId: string) => void): () => void;
  /** 浏览器状态变化（标签页、加载、标题、出错、模型正在操作），用 readBrowserState 整理 */
  onBrowserState(cb: (s: unknown) => void): () => void;
}

export interface BrowserTabInfo {
  id: string;
  title: string;
  url: string;
  loading: boolean;
  owner: 'user' | 'supervisor' | 'worker';
  ownerLabel: string;
  busy: boolean;
  /** true：外网网站，登录状态所有任务共用；false：本机和内网地址，只在这个任务里 */
  shared: boolean;
}

/** 一个会话的浏览器状态（主进程推送，结构见 desktop/src/sessionBrowser.ts 的 BrowserTaskState） */
export interface BrowserTaskState {
  taskId: string;
  open: boolean;
  shown: boolean;
  tabs: BrowserTabInfo[];
  activeTabId: string | null;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error: { code: number; description: string; url: string } | null;
  /** intent：模型说的这一步要达到什么，有就优先显示 */
  agent: { tabId: string; actor: string; action: string; detail: string; intent?: string; startedAt: number } | null;
  /** 用户接手了浏览器：班头和工人的浏览器操作暂停 */
  takeover: boolean;
}

export const EMPTY_BROWSER_STATE = (taskId: string): BrowserTaskState => ({
  taskId,
  open: false,
  shown: false,
  tabs: [],
  activeTabId: null,
  url: '',
  title: '',
  loading: false,
  canGoBack: false,
  canGoForward: false,
  error: null,
  agent: null,
  takeover: false,
});

const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** 主进程推来的状态是跨进程数据：逐字段校验，缺的补默认值 */
export function readBrowserState(raw: unknown): BrowserTaskState | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.taskId !== 'string' || !o.taskId) return null;
  const tabs: BrowserTabInfo[] = Array.isArray(o.tabs)
    ? o.tabs.flatMap((t): BrowserTabInfo[] => {
        if (!t || typeof t !== 'object') return [];
        const x = t as Record<string, unknown>;
        if (typeof x.id !== 'string') return [];
        const owner = x.owner === 'user' || x.owner === 'worker' ? x.owner : 'supervisor';
        return [
          { id: x.id, title: str(x.title), url: str(x.url), loading: x.loading === true, owner, ownerLabel: str(x.ownerLabel), busy: x.busy === true, shared: x.shared !== false },
        ];
      })
    : [];
  const err = o.error && typeof o.error === 'object' ? (o.error as Record<string, unknown>) : null;
  const agent = o.agent && typeof o.agent === 'object' ? (o.agent as Record<string, unknown>) : null;
  return {
    taskId: o.taskId,
    open: o.open === true || tabs.length > 0,
    shown: o.shown === true,
    tabs,
    activeTabId: typeof o.activeTabId === 'string' ? o.activeTabId : null,
    url: str(o.url),
    title: str(o.title),
    loading: o.loading === true,
    canGoBack: o.canGoBack === true,
    canGoForward: o.canGoForward === true,
    error: err ? { code: Number(err.code ?? 0), description: str(err.description) || tr('加载失败'), url: str(err.url) } : null,
    agent: agent
      ? {
          tabId: str(agent.tabId),
          actor: str(agent.actor),
          action: str(agent.action),
          detail: str(agent.detail),
          ...(str(agent.intent) ? { intent: str(agent.intent) } : {}),
          startedAt: Number(agent.startedAt ?? 0),
        }
      : null,
    takeover: o.takeover === true,
  };
}

declare global {
  interface Window {
    codingbot?: DesktopApi;
  }
}

export const desktop = (): DesktopApi | null => (typeof window !== 'undefined' ? (window.codingbot ?? null) : null);
export const isDesktop = (): boolean => desktop() !== null;
