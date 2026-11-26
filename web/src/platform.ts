/** 桌面版通过 preload 注入的接口；网页版没有，所有用到它的地方都要能降级。 */
export interface DesktopApi {
  isDesktop: true;
  platform: string;
  pickFolder(): Promise<string | null>;
  openPath(p: string): Promise<{ ok: boolean; error?: string }>;
  notify(o: { title: string; body: string; taskId?: string }): Promise<void>;
  restartServer(): Promise<void>;
  openLogs(): Promise<void>;
  onOpenTask(cb: (taskId: string) => void): () => void;
}

declare global {
  interface Window {
    codingbot?: DesktopApi;
  }
}

export const desktop = (): DesktopApi | null => (typeof window !== 'undefined' ? (window.codingbot ?? null) : null);
export const isDesktop = (): boolean => desktop() !== null;
