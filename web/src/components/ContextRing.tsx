import type { ContextUsageInfo } from '../types';

/** 上下文用量圆环：悬停显示明细，点击可手动压缩。 */
export function ContextRing({ usage, busy, onCompact }: { usage: ContextUsageInfo | null; busy?: boolean; onCompact: () => void }) {
  if (!usage) return null;
  const pct = usage.percent ?? (usage.tokens === null ? null : Math.min(100, (usage.tokens / usage.contextWindow) * 100));
  const shown = pct === null ? 0 : Math.max(0, Math.min(100, pct));
  const color = shown >= 90 ? 'var(--color-err)' : shown >= 70 ? 'var(--color-warn)' : 'var(--color-brand)';
  const label = usage.tokens === null ? `上限 ${Math.round(usage.contextWindow / 1000)}k` : `${Math.round(usage.tokens / 1000)}k / ${Math.round(usage.contextWindow / 1000)}k`;
  return (
    <div className="group relative">
      <button
        type="button"
        onClick={onCompact}
        disabled={busy}
        title={`上下文已用 ${pct === null ? '未知' : `${pct.toFixed(0)}%`}（点击压缩）`}
      className="flex min-h-[26px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2 text-[11px] text-fg-faint hover:bg-hover hover:text-fg-subtle disabled:opacity-50"
      >
        <span
          className="inline-block h-3.5 w-3.5 rounded-full"
          style={{ background: `conic-gradient(${color} ${shown * 3.6}deg, rgb(255 255 255 / 0.12) 0)` }}
        >
          <span className="m-[3px] block h-[8px] w-[8px] rounded-full bg-card" />
        </span>
        <span className="tabular-nums">{label}</span>
      </button>
      <div className="pointer-events-none absolute bottom-full right-0 z-30 mb-2 hidden w-[220px] rounded-lg border border-line-strong bg-card px-3 py-2 text-[11px] shadow-xl group-hover:block">
        <div className="flex justify-between"><span className="text-fg-faint">已用</span><span>{usage.tokens ?? '未知'}</span></div>
        <div className="flex justify-between"><span className="text-fg-faint">上限</span><span>{usage.contextWindow}</span></div>
        <div className="flex justify-between"><span className="text-fg-faint">占比</span><span>{pct === null ? '未知' : `${pct.toFixed(1)}%`}</span></div>
        <div className="mt-1 text-fg-faint">点击圆环可手动压缩上下文</div>
      </div>
    </div>
  );
}
