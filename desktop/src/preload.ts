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
  /** 某个会话浏览器的实时画面（面板轮询用） */
  browserSnapshot: (
    taskId: string,
  ): Promise<{ ok: boolean; png?: string; url?: string; title?: string; loading?: boolean; at?: number; error?: string }> =>
    ipcRenderer.invoke('browser:snapshot', taskId),
  /** 关掉某个会话的浏览器窗口（Cookies 仍保留在这个会话的分区里） */
  browserClose: (taskId: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('browser:close', taskId),
  /** 任务被删：关掉它的浏览器并释放状态 */
  browserDrop: (taskId: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('browser:drop', taskId),
  /** 把主界面切到某个会话，并让它的浏览器窗口亮出来 */
  browserShow: (taskId: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('browser:show', taskId),
  /** 当前亮着的是哪个会话的浏览器 */
  browserActive: (): Promise<{ taskId: string | null }> => ipcRenderer.invoke('browser:active'),
  /** 主界面切到某个会话：只亮这个会话的浏览器，其它收起 */
  browserFocus: (taskId: string | null): Promise<{ ok: boolean; taskId: string | null }> => ipcRenderer.invoke('browser:focus', taskId),
  /** 浏览器状态变化（加载中 / 标题变了 / 切到了别的会话） */
  onBrowserState: (
    cb: (s: { taskId: string; active: boolean; url: string; title: string; loading: boolean; visible?: boolean }) => void,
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
        ...(typeof o.visible === 'boolean' ? { visible: o.visible } : {}),
      });
    };
    ipcRenderer.on('browser:state', listener);
    return () => ipcRenderer.removeListener('browser:state', listener);
  },
});
