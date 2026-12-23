import { useEffect, useSyncExternalStore } from 'react';
import { desktop } from './platform';

/**
 * 内置浏览器是主进程贴在窗口上的原生视图，永远盖在网页界面上面。
 * 这里统一管两件事：
 *   1. 把「当前任务 / 面板是否显示 / 面板在哪」合并后告诉主进程（同一轮里多处更新只发一次）；
 *   2. 弹窗、浮层、提示条打开时让面板临时改成静态画面，免得被原生视图挡住。
 */

type Rect = { x: number; y: number; width: number; height: number };

const scene: { taskId: string | null; visible: boolean; bounds: Rect | null } = { taskId: null, visible: false, bounds: null };
let lastSent = '';
let queued = false;

/** 测试用：清掉上一次发送的记录和分栏判断，避免用例之间互相影响 */
export function resetBrowserSceneForTest(): void {
  Object.assign(scene, { taskId: null, visible: false, bounds: null });
  lastSent = '';
  splitCapable = null;
}

export function updateBrowserScene(patch: Partial<typeof scene>): void {
  Object.assign(scene, patch);
  if (queued) return;
  queued = true;
  queueMicrotask(() => {
    queued = false;
    const d = desktop();
    if (!d) return;
    const payload = { taskId: scene.taskId, visible: scene.visible && !!scene.bounds, bounds: scene.bounds };
    const key = JSON.stringify(payload);
    if (key === lastSent) return;
    lastSent = key;
    void d.browserScene(payload).catch(() => {
      lastSent = '';
    });
  });
}

// ------------------------------------------------------------------ 浮层登记

let overlays = 0;
const listeners = new Set<() => void>();
const notify = () => {
  for (const l of listeners) l();
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** 弹窗 / 浮层 / 提示条挂着期间调用：浏览器面板会换成静态画面，原生网页不会盖住它 */
export function useCoversBrowser(active = true): void {
  useEffect(() => {
    if (!active) return;
    overlays += 1;
    notify();
    return () => {
      overlays -= 1;
      notify();
    };
  }, [active]);
}

export function useBrowserCovered(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => overlays > 0,
    () => false,
  );
}

// ------------------------------------------------------------------ 能不能左右分栏

/** 任务页宽度够不够放「对话 + 浏览器」两栏；任务页自己量，模型打开网页时据此决定要不要自动展开面板 */
let splitCapable: boolean | null = null;

export function setSplitCapable(v: boolean): void {
  splitCapable = v;
}

export function isSplitCapable(): boolean {
  if (splitCapable !== null) return splitCapable;
  return typeof window !== 'undefined' && window.innerWidth >= 1100;
}
