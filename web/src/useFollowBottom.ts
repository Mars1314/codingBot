import { useLayoutEffect, useRef } from 'react';

/**
 * 流式区域跟到最底。
 *
 * 为什么不用「用户往上翻就暂停跟随」那套：用户在思考/工具输出中途顺手滑一下滚轮，
 * 一旦被判成 "离开了底部"，后面就再也不跟了——实际表现就是「内容一直停在上方」。
 * 这里改成：只要这块还在流（active 为真），新内容就一定跟到底；
 * 流结束后 active 变假，就不再抢滚动，用户想看历史随便翻。
 *
 * 用 useLayoutEffect + 一帧补滚：内容换行、字体生效前算出的 scrollHeight 会偏小，
 * 只滚一次容易停在半路。
 */
export function useFollowBottom<T extends HTMLElement>(active: boolean, deps: unknown[] = []) {
  const ref = useRef<T | null>(null);
  useLayoutEffect(() => {
    if (!active) return;
    const el = ref.current;
    if (!el) return;
    const toBottom = () => {
      el.scrollTop = el.scrollHeight;
    };
    toBottom();
    const id = requestAnimationFrame(toBottom);
    return () => cancelAnimationFrame(id);
  }, [active, ...deps]);
  return ref;
}
