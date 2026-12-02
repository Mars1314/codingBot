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
});
