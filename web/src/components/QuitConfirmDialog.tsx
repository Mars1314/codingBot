import { useEffect, useState } from 'react';
import { desktop } from '../platform';

import { tr, trx } from '../i18n';
/**
 * 关闭确认弹窗：关闭(X) 统一走这里，二次确认后再决定「最小化到托盘 / 退出 / 取消」。
 * 风格与设置弹窗一致（同一套遮罩、圆角卡片、按钮）。网页版没有桌面接口，不渲染。
 */
export function QuitConfirmDialog({ onOpenChange }: { onOpenChange?: (open: boolean) => void } = {}) {
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(0);

  useEffect(() => {
    const d = desktop();
    if (!d) return;
    return d.onQuitPrompt((info) => {
      setBusy(info.busy);
      setVisible(true);
      onOpenChange?.(true);
    });
  }, [onOpenChange]);

  const decide = (d: 'tray' | 'quit' | 'cancel') => {
    setVisible(false);
    onOpenChange?.(false);
    void desktop()?.quitDecision(d);
  };
  const cancel = () => decide('cancel');

  useEffect(() => {
    if (!visible) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setVisible(false);
        onOpenChange?.(false);
        void desktop()?.quitDecision('cancel');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [visible, onOpenChange]);

  if (!visible) return null;

  return (
    <div
      className="modal-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6"
      onMouseDown={(e) => e.target === e.currentTarget && cancel()}
    >
      <div className="w-full max-w-[440px] overflow-hidden rounded-2xl border border-line-strong bg-card shadow-2xl">
        <div className="flex items-center justify-between border-b border-line px-5 py-3">
          <div className="text-[calc(15px*var(--ui-scale,1))] font-medium">{tr('退出码班')}</div>
          <button className="rounded-md px-2 py-1 text-fg-subtle hover:bg-hover" onClick={cancel}>
            ✕
          </button>
        </div>
        <div className="px-5 py-4">
          {busy > 0 ? (
            <div className="mb-3 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-[calc(13px*var(--ui-scale,1))] text-warn">
              {trx('有 {busy} 个任务正在进行', { busy })}
            </div>
          ) : null}
          <p className="text-[calc(13px*var(--ui-scale,1))] leading-relaxed text-fg-subtle">
            {busy > 0
              ? tr('退出会中止正在运行的任务。对话记录会保留，下次打开后可以继续。')
              : tr('要退出码班，还是最小化到托盘、让它在后台继续运行？')}
          </p>
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-line px-5 py-3">
          <button
            className="rounded-lg border border-line-strong px-3 py-1.5 text-[calc(12px*var(--ui-scale,1))] hover:bg-hover"
            onClick={cancel}
          >
            {tr('取消')}
          </button>
          <button
            className="rounded-lg border border-line-strong px-3 py-1.5 text-[calc(12px*var(--ui-scale,1))] hover:bg-hover"
            onClick={() => decide('tray')}
          >
            {tr('最小化到托盘')}
          </button>
          <button
            className="rounded-lg border border-err/50 bg-err/10 px-3 py-1.5 text-[calc(12px*var(--ui-scale,1))] text-err hover:bg-err/20"
            onClick={() => decide('quit')}
          >
            {tr('退出')}
          </button>
        </div>
      </div>
    </div>
  );
}
