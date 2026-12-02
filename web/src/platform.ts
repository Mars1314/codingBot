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
}

declare global {
  interface Window {
    codingbot?: DesktopApi;
  }
}

export const desktop = (): DesktopApi | null => (typeof window !== 'undefined' ? (window.codingbot ?? null) : null);
export const isDesktop = (): boolean => desktop() !== null;
