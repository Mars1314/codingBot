import { useEffect, useState } from 'react';

function useTicker(active: boolean, startedAt: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [active]);
  return Math.max(0, Math.round((now - startedAt) / 1000));
}

const fmt = (ms: number) => (ms < 1500 ? '持续了几秒' : `持续了 ${Math.round(ms / 1000)} 秒`);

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

/** 已结束的思考折叠成"思考 · 持续了 N 秒"，点开可以看内容。 */
export function ThinkingBlock({ text, done, durationMs }: { text: string; done: boolean; durationMs: number }) {
  const [open, setOpen] = useState(false);
  if (!done) return <ThinkingIndicator />;
  return (
    <div className="anim-fade my-1">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        disabled={!text.trim()}
        className="flex items-center gap-1.5 rounded-md px-1 py-0.5 text-[12px] text-fg-faint hover:bg-hover hover:text-fg-subtle disabled:cursor-default disabled:hover:bg-transparent"
        aria-expanded={open}
      >
        <span className={`inline-block text-[9px] transition-transform ${open ? 'rotate-90' : ''}`}>▶</span>
        <span>思考 · {fmt(durationMs)}</span>
      </button>
      <div className={`collapse ${open ? 'open' : ''}`}>
        <div className="collapse-inner">
          <div className="md-pre mt-1 border-l-2 border-line-strong pl-3 text-[12.5px] leading-relaxed text-fg-subtle">{text}</div>
        </div>
      </div>
    </div>
  );
}
