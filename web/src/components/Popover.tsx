import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useCoversBrowser } from '../browserScene';

const PAD = 8;

/**
 * 浮层统一容器：渲染到 document.body，按锚点算 fixed 坐标。
 *
 * 为什么必须 portal：输入卡片 `.composer-card` 是 `overflow-hidden`（用来裁圆角），
 * 里面的 `absolute` 弹层会被卡片边界直接切掉——模型下拉、权限下拉、上下文说明
 * 都会只露出落在卡片里的那一截。改成 portal 后不再受任何祖先 overflow / 层级影响。
 *
 * 定位规则：
 * - 默认优先放在锚点上方；上方放不下且下方更宽裕时自动翻到下方
 * - 左右按 align 对齐后夹在视口内，窄屏不会跑出屏幕
 * - maxHeight 按可用空间算，内部滚动区自己滚，不会顶出窗口
 */
export function Popover({
  open,
  anchorRef,
  onClose,
  align = 'right',
  side = 'auto',
  gap = 8,
  maxWidth = 360,
  interactive = true,
  className = '',
  children,
}: {
  open: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  onClose?: () => void;
  align?: 'left' | 'right';
  side?: 'top' | 'bottom' | 'auto';
  gap?: number;
  maxWidth?: number;
  /** false：不可交互（纯提示气泡），不抢鼠标、不接管外部点击 */
  interactive?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  // 浮层可能伸进浏览器面板：挂着期间面板换成静态画面，免得被原生网页盖住
  useCoversBrowser(open);
  const [pos, setPos] = useState<null | { left: number; width: number; maxHeight: number; top?: number; bottom?: number }>(null);

  const place = useCallback(() => {
    const a = anchorRef.current;
    if (!a || !open) return;
    const r = a.getBoundingClientRect();
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const width = Math.min(maxWidth, Math.max(160, vw - PAD * 2));
    const h = panel.current?.offsetHeight ?? 0;
    const above = r.top - gap - PAD;
    const below = vh - r.bottom - gap - PAD;
    const putAbove = side === 'top' || (side === 'auto' && (above >= h || above >= below));
    const cross = align === 'right' ? r.right - width : r.left;
    const left = Math.min(Math.max(cross, PAD), Math.max(PAD, vw - width - PAD));
    setPos(
      putAbove
        ? { left, width, maxHeight: Math.max(100, above), bottom: (vh - r.top) + gap }
        : { left, width, maxHeight: Math.max(100, below), top: r.bottom + gap },
    );
  }, [anchorRef, open, align, side, gap, maxWidth]);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    place();
    // 首帧量不到真实高度，下一帧再算一次
    const raf = requestAnimationFrame(place);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, place]);

  useEffect(() => {
    if (!open || !interactive) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (panel.current?.contains(t)) return;
      if (anchorRef.current?.contains(t)) return;
      onClose?.();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // 只关浮层，不把 Esc 再传给外层（例如设置弹窗）
        e.stopPropagation();
        onClose?.();
      }
    };
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, interactive, onClose, anchorRef]);

  if (!open) return null;

  const style = pos
    ? {
        left: pos.left,
        width: pos.width,
        maxHeight: pos.maxHeight,
        ...(pos.top !== undefined ? { top: pos.top } : { bottom: pos.bottom }),
      }
    : { left: -9999, top: -9999, width: maxWidth, visibility: 'hidden' as const };

  return createPortal(
    <div
      ref={panel}
      data-popover=""
      style={style}
      className={`fixed z-[60] flex flex-col overflow-hidden ${interactive ? '' : 'pointer-events-none'} ${className}`}
    >
      {children}
    </div>,
    document.body,
  );
}
