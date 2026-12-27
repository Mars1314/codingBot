// 主界面的健康检查（GitHub issue #3：打开内置浏览器后整个界面卡死，窗口关不掉，只有浏览器还能滚）。
//
// 界面网页「看不见」：窗口藏到托盘以后，如果被系统或别的程序直接恢复显示（ShowWindow），Electron 不会把界面网页设回可见。
// 窗口在屏幕上，界面却停在藏起来前的那一帧：不重画，计时器被限流（每 3 秒的任务列表刷新也停了），点击、打字都看不到反应；
// 浏览器面板是另一个网页，跟着窗口显示出来，照常能滚。
// 实测（Electron 45，Windows 11，2026-12-27）：最小化时藏起来、再被 ShowWindow(SW_RESTORE) 恢复，或者藏到托盘、
// 再被 ShowWindow(SW_SHOW) 恢复，界面网页一直是 hidden（后一种连窗口事件都没有）；调一次 showInactive() 就恢复。
// 所以窗口显示着的时候隔几秒问一下界面网页，是 hidden 就 showInactive() 一下。

export interface UiWindowLike {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  showInactive(): void;
}

export interface UiGuardOptions {
  window: () => UiWindowLike | null;
  /** 问界面网页的 document.visibilityState；timeoutMs 内没答话给 null（卡住了，或者正在加载） */
  probe: (timeoutMs: number) => Promise<string | null>;
  log: (line: string) => void;
  now?: () => number;
  timeoutMs?: number;
}

export type UiCheck = 'skipped' | 'visible' | 'healed' | 'still-hidden' | 'no-answer';

/** 救过以后这么久还是 hidden，就是别的原因让界面看不见：先不再救，免得隔几秒折腾一次窗口 */
const HEAL_GRACE_MS = 10_000;

export class UiVisibilityGuard {
  private checking = false;
  private healedAt = 0;
  private gaveUp = false;

  constructor(private readonly opts: UiGuardOptions) {}

  async check(why: string): Promise<UiCheck> {
    const w = this.opts.window();
    if (!w || w.isDestroyed() || !w.isVisible() || w.isMinimized()) {
      // 窗口藏起来或最小化了：界面本来就该看不见，下次显示时重新算
      this.healedAt = 0;
      this.gaveUp = false;
      return 'skipped';
    }
    if (this.checking) return 'skipped';
    this.checking = true;
    try {
      const state = await this.opts.probe(this.opts.timeoutMs ?? 1500);
      if (state === null) return 'no-answer';
      if (state !== 'hidden') {
        this.healedAt = 0;
        this.gaveUp = false;
        return 'visible';
      }
      if (w.isDestroyed() || !w.isVisible() || w.isMinimized()) return 'skipped';
      if (this.gaveUp) return 'still-hidden';
      const now = (this.opts.now ?? Date.now)();
      if (this.healedAt && now - this.healedAt < HEAL_GRACE_MS) {
        this.gaveUp = true;
        this.opts.log('重新显示过窗口，界面网页还是 hidden，先不再试');
        return 'still-hidden';
      }
      this.opts.log(`主窗口显示着，界面网页却是 hidden（${why}）：重新显示一次窗口`);
      this.healedAt = now;
      w.showInactive();
      return 'healed';
    } finally {
      this.checking = false;
    }
  }
}

/**
 * 点了关闭用哪种确认：在码班界面上、界面答话、上一次的应用内确认也答复过了，用应用内弹窗；
 * 否则用系统对话框。界面卡住时应用内弹窗出不来，上次的弹窗没答复又点关闭多半是它没显示出来，都要保证关得掉。
 */
export function quitPromptKind(o: { onAppPage: boolean; answered: boolean; pending: boolean }): 'in-app' | 'native' {
  return o.onAppPage && o.answered && !o.pending ? 'in-app' : 'native';
}
