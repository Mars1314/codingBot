import { useEffect, useState } from 'react';
import { useFollowBottom } from '../useFollowBottom';

import { tr } from '../i18n';
// 思考块：进行中就直接把正文流出来（用户要看过程），结束后折成一行但随时点得开。
function useTicker(active: boolean, startedAt: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [active]);
  return Math.max(0, Math.round((now - startedAt) / 1000));
}

/** 模型正在思考：三个跳动的点 + 流光文字 + 已用秒数。纯 CSS，不用 GIF。 */
export function ThinkingIndicator({ label = tr('正在思考'), since }: { label?: string; since?: number }) {
  const [start] = useState(() => since ?? Date.now());
  const secs = useTicker(true, start);
  return (
    <div className="anim-fade flex items-center gap-2 text-[calc(13px*var(--ui-scale,1))] text-fg-subtle" role="status" aria-live="polite">
      <span className="thinking-dots" aria-hidden>
        <span />
        <span />
        <span />
      </span>
      <span className="shimmer-text">{label}</span>
      {secs >= 2 && <span className="text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{secs}s</span>}
    </div>
  );
}

/**
 * 思考块。
 * - 思考进行中：**直接流式显示思考正文**（用户要看过程），可以手动折叠
 * - 思考结束：默认收成一行「思考 · N 秒」，**任何时候都能点开**（没有正文也能点，会说明为什么没内容）
 */
export function ThinkingBlock({ text, done, durationMs }: { text: string; done: boolean; durationMs: number }) {
  // null = 跟默认走（进行中展开、结束折叠）；用户点过就按用户的来
  const [manual, setManual] = useState<boolean | null>(null);
  const open = manual ?? !done;
  const body = text.trim();
  const secs = durationMs > 0 ? Math.max(1, Math.round(durationMs / 1000)) : 0;

  // 思考是流式的：新内容必须出现在看得见的地方 —— 只要还在流，正文一直跟到底。
  const bodyRef = useFollowBottom<HTMLDivElement>(!done && open, [text]);

  return (
    <div className="anim-fade my-1.5">
      <button
        type="button"
        onClick={() => setManual(!open)}
        aria-expanded={open}
        title={open ? tr('收起思考') : tr('展开看思考过程')}
        className="group flex items-center gap-1.5 rounded-md px-1.5 py-1 text-[calc(12px*var(--ui-scale,1))] text-fg-faint transition-colors hover:bg-hover hover:text-fg-subtle"
      >
        <svg
          width="10"
          height="10"
          viewBox="0 0 12 12"
          aria-hidden
          className={`shrink-0 transition-transform duration-150 ${open ? 'rotate-90' : ''}`}
        >
          <path d="M4 2.5 8 6l-4 3.5z" fill="currentColor" />
        </svg>
        {done ? (
          <span className="tabular-nums">
            {secs >= 1 ? tr('思考 · 持续了 {secs} 秒', { secs }) : tr('思考')}
            {body ? '' : tr(' · 没有正文')}
          </span>
        ) : (
          <>
            <span className="thinking-dots" aria-hidden>
              <span />
              <span />
              <span />
            </span>
            <span className="shimmer-text">{tr('正在思考')}</span>
          </>
        )}
      </button>

      {open && (
        <div className="mt-1 ml-1 border-l border-line pl-3 text-[calc(12.5px*var(--ui-scale,1))] leading-[1.7] text-fg-subtle">
          {body ? (
            <div
              ref={bodyRef}
              className="max-h-72 overflow-auto whitespace-pre-wrap break-words pr-1"
            >
              {text}
              {!done && <span className="ml-0.5 inline-block h-3.5 w-[2px] animate-pulse bg-fg-faint align-middle" />}
            </div>
          ) : (
            <div className="text-fg-faint italic">
              {done
                ? tr('这次没拿到思考正文：上游没返回摘要，或者中转站把 thinking 内容过滤掉了。')
                : tr('模型正在想，还没有输出内容…')}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
