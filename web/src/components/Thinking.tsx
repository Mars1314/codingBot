import { useEffect, useRef, useState } from 'react';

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
export function ThinkingIndicator({ label = '正在思考', since }: { label?: string; since?: number }) {
  const [start] = useState(() => since ?? Date.now());
  const secs = useTicker(true, start);
  return (
    <div className="anim-fade flex items-center gap-2 text-[13px] text-fg-subtle" role="status" aria-live="polite">
      <span className="thinking-dots" aria-hidden>
        <span />
        <span />
        <span />
      </span>
      <span className="shimmer-text">{label}</span>
      {secs >= 2 && <span className="text-[11px] text-fg-faint">{secs}s</span>}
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

  // 思考是流式的：新内容要出现在看得见的地方，所以正文滚到底部跟随。
  // 用户自己往上翻（不在底部）时暂停跟随，免得抢他的滚动位置。
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const stick = useRef(true);
  useEffect(() => {
    const el = bodyRef.current;
    if (!el || !open || !stick.current) return;
    el.scrollTop = el.scrollHeight;
  }, [text, open]);

  return (
    <div className="anim-fade my-1.5">
      <button
        type="button"
        onClick={() => setManual(!open)}
        aria-expanded={open}
        title={open ? '收起思考' : '展开看思考过程'}
        className="group flex items-center gap-1.5 rounded-md px-1.5 py-1 text-[12px] text-fg-faint transition-colors hover:bg-hover hover:text-fg-subtle"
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
            {secs >= 1 ? `思考 · 持续了 ${secs} 秒` : '思考'}
            {body ? '' : ' · 没有正文'}
          </span>
        ) : (
          <>
            <span className="thinking-dots" aria-hidden>
              <span />
              <span />
              <span />
            </span>
            <span className="shimmer-text">正在思考</span>
          </>
        )}
      </button>

      {open && (
        <div className="mt-1 ml-1 border-l border-line pl-3 text-[12.5px] leading-[1.7] text-fg-subtle">
          {body ? (
            <div
              ref={bodyRef}
              onScroll={(e) => {
                const el = e.currentTarget;
                stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
              }}
              className="max-h-72 overflow-auto whitespace-pre-wrap break-words pr-1"
            >
              {text}
              {!done && <span className="ml-0.5 inline-block h-3.5 w-[2px] animate-pulse bg-fg-faint align-middle" />}
            </div>
          ) : (
            <div className="text-fg-faint italic">
              {done
                ? '这次没拿到思考正文：上游没返回摘要，或者中转站把 thinking 内容过滤掉了。'
                : '模型正在想，还没有输出内容…'}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
