/** 桌面版通过 preload 注入的接口；网页版没有，所有用到它的地方都要能降级。 */
export interface DesktopApi {
  isDesktop: true;
  platform: string;
  pickFolder(): Promise<string | null>;
  openPath(p: string): Promise<{ ok: boolean; error?: string }>;
  notify(o: { title: string; body: string; taskId?: string }): Promise<void>;
  restartServer(): Promise<void>;
  openLogs(): Promise<void>;
  /** 关闭确认：最小化到托盘 / 退出 / 取消 */
  quitDecision(decision: 'tray' | 'quit' | 'cancel'): Promise<void>;
  /** 主进程请求弹关闭确认框；busy 为正在运行的任务数 */
  onQuitPrompt(cb: (info: { busy: number }) => void): () => void;
  onOpenTask(cb: (taskId: string) => void): () => void;
  /** 某个会话浏览器的轻量状态（不截屏） */
  browserState?(
    taskId: string,
  ): Promise<{ ok: boolean; open?: boolean; url?: string; title?: string; loading?: boolean; canGoBack?: boolean; canGoForward?: boolean; error?: string }>;
  /** 某个会话浏览器的实时画面（面板轮询用） */
  browserSnapshot(taskId: string): Promise<{ ok: boolean; png?: string; url?: string; title?: string; loading?: boolean; at?: number; error?: string }>;
  /** 关掉某个会话的浏览器窗口 */
  browserClose(taskId: string): Promise<{ ok: boolean; error?: string }>;
  /** 任务被删：关掉它的浏览器并释放状态 */
  browserDrop(taskId: string): Promise<{ ok: boolean; error?: string }>;
  /** 同步界面布局：当前任务 / 当前标签 / 浏览器内容区（窗口内坐标），主进程据此挂/摘内嵌浏览器视图 */
  browserScene(scene: {
    taskId: string | null;
    tab: string;
    bounds?: { x: number; y: number; width: number; height: number };
  }): Promise<{ ok: boolean; error?: string }>;
  /** 地址栏「打开」：在指定会话里导航（只允许 http/https） */
  browserNavigate(taskId: string, url: string): Promise<{ ok: boolean; url?: string; title?: string; error?: string }>;
  /** 工具栏：后退 / 前进 / 刷新 / 停止 */
  browserControl(taskId: string, action: 'back' | 'forward' | 'reload' | 'stop'): Promise<{ ok: boolean; error?: string }>;
  /** 当前亮着的是哪个会话的浏览器 */
  browserActive(): Promise<{ taskId: string | null }>;
  /** 主进程让界面切到某个任务的浏览器标签（模型打开了网页） */
  onBrowserFocusTask(cb: (taskId: string) => void): () => void;
  /** 浏览器状态变化（加载中 / 标题变了 / 切到了别的会话） */
  onBrowserState(
    cb: (s: {
      taskId: string;
      active: boolean;
      url: string;
      title: string;
      loading: boolean;
      canGoBack: boolean;
      canGoForward: boolean;
    }) => void,
  ): () => void;
}

declare global {
  interface Window {
    codingbot?: DesktopApi;
  }
}

export const desktop = (): DesktopApi | null => (typeof window !== 'undefined' ? (window.codingbot ?? null) : null);
export const isDesktop = (): boolean => desktop() !== null;
