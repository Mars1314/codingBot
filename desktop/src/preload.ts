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
  /** 界面语言变了：托盘菜单、对话框、通知跟着换 */
  setLanguage: (lang: 'en' | 'zh'): Promise<void> => ipcRenderer.invoke('app:language', lang),
  /** 主题偏好（system/light/dark）：主进程的 nativeTheme、窗口底色、标题栏跟着换 */
  setTheme: (theme: 'system' | 'light' | 'dark'): Promise<string> => ipcRenderer.invoke('app:theme', theme),
  /** 自动更新：当前状态（版本、检查结果、下载进度） */
  updateState: (): Promise<unknown> => ipcRenderer.invoke('update:state'),
  /** 马上检查一次更新 */
  checkForUpdates: (): Promise<unknown> => ipcRenderer.invoke('update:check'),
  /** 重启并安装已经下载好的更新。有任务在跑且没确认时返回 busy，由界面问过用户再带 confirmed 重试 */
  installUpdate: (confirmed: boolean): Promise<{ ok: boolean; busy?: number; error?: string }> => ipcRenderer.invoke('update:install', confirmed),
  onUpdateState: (cb: (s: unknown) => void): (() => void) => {
    const listener = (_e: unknown, s: unknown) => {
      if (s && typeof s === 'object') cb(s);
    };
    ipcRenderer.on('update:state', listener);
    return () => ipcRenderer.removeListener('update:state', listener);
  },
  /** 开机自启动：现在开没开、这个版本能不能设（开发版不能） */
  getAutoStart: (): Promise<{ supported: boolean; on: boolean }> => ipcRenderer.invoke('app:autoStart'),
  setAutoStart: (on: boolean): Promise<{ ok: boolean; on?: boolean; error?: string }> => ipcRenderer.invoke('app:setAutoStart', on),
  /** 界面里改了主动帮忙的设置：托盘上的开关跟着变 */
  proactiveChanged: (): Promise<void> => ipcRenderer.invoke('app:proactiveChanged'),
  /** 托盘上改了设置（主动帮忙的开关）：界面重新读一遍设置 */
  onSettingsChanged: (cb: () => void): (() => void) => {
    const listener = () => cb();
    ipcRenderer.on('app:settingsChanged', listener);
    return () => ipcRenderer.removeListener('app:settingsChanged', listener);
  },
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
  /** 某个会话浏览器的状态：标签页、当前页面、模型正在做什么（不截屏） */
  browserState: (taskId: string): Promise<unknown> => ipcRenderer.invoke('browser:state', taskId),
  /** 当前标签页的画面（弹窗盖住面板时拿来垫底） */
  browserSnapshot: (
    taskId: string,
    opts?: { format?: 'png' | 'jpeg' },
  ): Promise<{ ok: boolean; png?: string; mime?: string; url?: string; title?: string; loading?: boolean; at?: number; error?: string }> =>
    ipcRenderer.invoke('browser:snapshot', taskId, opts ?? {}),
  /** 关掉某个会话的浏览器（Cookies 仍保留在这个会话的分区里） */
  browserClose: (taskId: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('browser:close', taskId),
  /** 任务被删：关掉它的浏览器并释放状态 */
  browserDrop: (taskId: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('browser:drop', taskId),
  /** 同步界面布局：当前任务 / 面板是否显示 / 面板内容区（窗口内坐标） */
  browserScene: (scene: {
    taskId?: string | null;
    visible?: boolean;
    bounds?: { x: number; y: number; width: number; height: number } | null;
  }): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('browser:scene', scene),
  /** 地址栏回车：在用户自己的标签页里打开（只允许 http/https） */
  browserNavigate: (taskId: string, url: string): Promise<{ ok: boolean; url?: string; tabId?: string; error?: string }> =>
    ipcRenderer.invoke('browser:navigate', { taskId, url }),
  /** 工具栏：后退 / 前进 / 刷新 / 停止 */
  browserControl: (
    taskId: string,
    action: 'back' | 'forward' | 'reload' | 'stop',
  ): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('browser:control', { taskId, action }),
  /** 标签栏：切换 / 关闭 / 新建 */
  browserTab: (taskId: string, op: 'select' | 'close' | 'new', tabId?: string): Promise<{ ok: boolean; tabId?: string; error?: string }> =>
    ipcRenderer.invoke('browser:tab', { taskId, op, tabId }),
  /** 「我来接手」/「交还」：接手期间模型的浏览器操作一律被拒 */
  browserTakeover: (taskId: string, on: boolean): Promise<{ ok: boolean; takeover?: boolean; error?: string }> =>
    ipcRenderer.invoke('browser:takeover', { taskId, on }),
  /** 当前显示在面板里的是哪个会话的浏览器 */
  browserActive: (): Promise<{ taskId: string | null }> => ipcRenderer.invoke('browser:active'),
  /** 模型在某个会话里打开了网页（界面据此展开浏览器面板，不切换会话） */
  onBrowserAgentOpened: (cb: (taskId: string) => void): (() => void) => {
    const listener = (_e: unknown, id: unknown) => {
      if (typeof id === 'string') cb(id);
    };
    ipcRenderer.on('browser:agentOpened', listener);
    return () => ipcRenderer.removeListener('browser:agentOpened', listener);
  },
  /** 浏览器状态变化（标签页、加载、标题、出错、模型正在操作） */
  onBrowserState: (cb: (s: unknown) => void): (() => void) => {
    const listener = (_e: unknown, s: unknown) => {
      if (!s || typeof s !== 'object' || typeof (s as { taskId?: unknown }).taskId !== 'string') return;
      cb(s);
    };
    ipcRenderer.on('browser:state', listener);
    return () => ipcRenderer.removeListener('browser:state', listener);
  },
});
