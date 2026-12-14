// 沙箱 preload：只暴露白名单接口，页面拿不到 Node 和 ipcRenderer 本身。
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('codingbot', {
  isDesktop: true,
  platform: process.platform,
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke('dialog:pickFolder'),
  openPath: (p: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('shell:openPath', p),
  notify: (o: { title: string; body: string; taskId?: string }): Promise<void> => ipcRenderer.invoke('notify', o),
  restartServer: (): Promise<void> => ipcRenderer.invoke('server:restart'),
  openLogs: (): Promise<void> => ipcRenderer.invoke('app:openLogs'),
  quitDecision: (decision: 'tray' | 'quit' | 'cancel'): Promise<void> => ipcRenderer.invoke('app:quitDecision', decision),
  onQuitPrompt: (cb: (info: { busy: number }) => void): (() => void) => {
    const listener = (_e: unknown, info: unknown) => {
      const busy = info && typeof info === 'object' && typeof (info as { busy?: unknown }).busy === 'number' ? (info as { busy: number }).busy : 0;
      cb({ busy });
    };
    ipcRenderer.on('app:quitPrompt', listener);
    return () => ipcRenderer.removeListener('app:quitPrompt', listener);
  },
  onOpenTask: (cb: (taskId: string) => void): (() => void) => {
    const listener = (_e: unknown, id: unknown) => {
      if (typeof id === 'string') cb(id);
    };
    ipcRenderer.on('app:openTask', listener);
    return () => ipcRenderer.removeListener('app:openTask', listener);
  },
  /** 某个会话浏览器的轻量状态（不截屏） */
  browserState: (
    taskId: string,
  ): Promise<{ ok: boolean; open?: boolean; url?: string; title?: string; loading?: boolean; canGoBack?: boolean; canGoForward?: boolean; error?: string }> =>
    ipcRenderer.invoke('browser:state', taskId),
  /** 某个会话浏览器的实时画面（面板轮询用） */
  browserSnapshot: (
    taskId: string,
  ): Promise<{ ok: boolean; png?: string; url?: string; title?: string; loading?: boolean; at?: number; error?: string }> =>
    ipcRenderer.invoke('browser:snapshot', taskId),
  /** 关掉某个会话的浏览器窗口（Cookies 仍保留在这个会话的分区里） */
  browserClose: (taskId: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('browser:close', taskId),
  /** 任务被删：关掉它的浏览器并释放状态 */
  browserDrop: (taskId: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('browser:drop', taskId),
  /** 同步界面布局：当前任务 / 当前标签 / 浏览器内容区（窗口内坐标），主进程据此挂/摘内嵌浏览器视图 */
  browserScene: (scene: {
    taskId: string | null;
    tab: string;
    bounds?: { x: number; y: number; width: number; height: number };
  }): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('browser:scene', scene),
  /** 地址栏「打开」：在指定会话里导航（只允许 http/https） */
  browserNavigate: (taskId: string, url: string): Promise<{ ok: boolean; url?: string; title?: string; error?: string }> =>
    ipcRenderer.invoke('browser:navigate', { taskId, url }),
  /** 工具栏：后退 / 前进 / 刷新 / 停止 */
  browserControl: (
    taskId: string,
    action: 'back' | 'forward' | 'reload' | 'stop',
  ): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('browser:control', { taskId, action }),
  /** 当前亮着的是哪个会话的浏览器 */
  browserActive: (): Promise<{ taskId: string | null }> => ipcRenderer.invoke('browser:active'),
  /** 主进程让界面切到某个任务的浏览器标签（模型打开了网页） */
  onBrowserFocusTask: (cb: (taskId: string) => void): (() => void) => {
    const listener = (_e: unknown, id: unknown) => {
      if (typeof id === 'string') cb(id);
    };
    ipcRenderer.on('browser:focusTask', listener);
    return () => ipcRenderer.removeListener('browser:focusTask', listener);
  },
  /** 浏览器状态变化（加载中 / 标题变了 / 切到了别的会话） */
  onBrowserState: (
    cb: (s: {
      taskId: string;
      active: boolean;
      url: string;
      title: string;
      loading: boolean;
      canGoBack: boolean;
      canGoForward: boolean;
    }) => void,
  ): (() => void) => {
    const listener = (_e: unknown, s: unknown) => {
      if (!s || typeof s !== 'object') return;
      const o = s as Record<string, unknown>;
      if (typeof o.taskId !== 'string') return;
      cb({
        taskId: o.taskId,
        active: o.active === true,
        url: String(o.url ?? ''),
        title: String(o.title ?? ''),
        loading: o.loading === true,
        canGoBack: o.canGoBack === true,
        canGoForward: o.canGoForward === true,
      });
    };
    ipcRenderer.on('browser:state', listener);
    return () => ipcRenderer.removeListener('browser:state', listener);
  },
});
