import { useEffect, useRef } from 'react';

/** 主进程上报的浏览器步骤类型（与 desktop/src/sessionBrowser.ts 的 SessionBrowserEventKind 对齐） */
export type ActionKind = 'open' | 'loaded' | 'error' | 'navigate' | 'closed';

const KIND_TEXT: Record<ActionKind, string> = { open: '打开', loaded: '加载完成', error: '打不开', navigate: '切换', closed: '关闭' };
const KIND_TONE: Record<ActionKind, string> = {
  open: 'text-brand',
  loaded: 'text-ok',
  error: 'text-err',
  navigate: 'text-fg-subtle',
  closed: 'text-fg-faint',
};

export interface StepItem {
  seq: number;
  kind: ActionKind;
  detail: string;
  url: string;
  title?: string;
}

function hostOf(url: string): string {
  try {
    const u = new URL(url);
    return u.host + (u.pathname === '/' ? '' : u.pathname);
  } catch {
    return url;
  }
}

/**
 * 底部操作步骤：班头/工人对这个会话浏览器做的每一步（打开、加载完成、打不开、关闭）。
 * 用户不用盯着网页看，也能知道它刚才干了什么。
 */
export function BrowserSteps({ actions }: { actions: StepItem[] }) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = list.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [actions.length]);

  return (
    <div className="flex h-9 shrink-0 items-center gap-2 border-t border-line px-3">
      <span className="shrink-0 text-[10.5px] font-medium tracking-wider text-fg-faint">操作步骤</span>
      <div ref={list} className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
        {actions.length === 0 ? (
          <span className="text-[11.5px] text-fg-faint">还没有操作</span>
        ) : (
          <ol className="flex items-center gap-1 whitespace-nowrap">
            {actions.slice(-12).map((a) => (
              <li key={a.seq} className="flex items-center" title={a.url}>
                <span className={`rounded px-1.5 py-0.5 text-[11px] ${KIND_TONE[a.kind]}`}>
                  <span className="mr-1 opacity-60">{KIND_TEXT[a.kind]}</span>
                  {hostOf(a.url) || a.detail}
                </span>
                <span className="px-0.5 text-[10px] text-fg-faint">›</span>
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}
