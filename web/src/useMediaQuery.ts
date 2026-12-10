import { useEffect, useState } from 'react';

/**
 * 媒体查询订阅：窗口跨过断点时重新渲染。
 * jsdom 里没有 window.matchMedia，这时一律返回 false —— 测试默认走窄屏单列布局。
 */
export function useMediaQuery(q: string): boolean {
  const supported = typeof window !== 'undefined' && typeof window.matchMedia === 'function';
  const [matches, setMatches] = useState(() => (supported ? window.matchMedia(q).matches : false));

  useEffect(() => {
    if (!supported) return;
    const mql = window.matchMedia(q);
    setMatches(mql.matches);
    const onChange = (e: MediaQueryListEvent) => setMatches(e.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, [q, supported]);

  return supported ? matches : false;
}
