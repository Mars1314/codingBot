import { useRef, useState } from 'react';
import type { ContextUsageInfo } from '../types';
import { Popover } from './Popover';

import { tr } from '../i18n';
/** 上下文用量圆环：悬停显示明细，点击可手动压缩。 */
export function ContextRing({ usage, busy, onCompact }: { usage: ContextUsageInfo | null; busy?: boolean; onCompact: () => void }) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  if (!usage) return null;
  const pct = usage.percent ?? (usage.tokens === null ? null : Math.min(100, (usage.tokens / usage.contextWindow) * 100));
  const shown = pct === null ? 0 : Math.max(0, Math.min(100, pct));
  const color = shown >= 90 ? 'var(--color-err)' : shown >= 70 ? 'var(--color-warn)' : 'var(--color-brand)';
  const label = usage.tokens === null ? tr('上限 {Math}k', { Math: Math.round(usage.contextWindow / 1000) }) : `${Math.round(usage.tokens / 1000)}k / ${Math.round(usage.contextWindow / 1000)}k`;
  return (
    <div
      className="relative"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        ref={btn}
        type="button"
        onClick={onCompact}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        disabled={busy}
        title={tr('上下文已用 {p}（点击压缩）', { p: pct === null ? tr('未知') : `${pct.toFixed(0)}%` })}
        className="flex min-h-[26px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2 text-[calc(11px*var(--ui-scale,1))] text-fg-faint hover:bg-hover hover:text-fg-subtle disabled:opacity-50"
      >
        <span
          className="inline-block h-3.5 w-3.5 rounded-full"
          style={{ background: `conic-gradient(${color} ${shown * 3.6}deg, var(--color-line-strong) 0)` }}
        >
          <span className="m-[3px] block h-[8px] w-[8px] rounded-full bg-card" />
        </span>
        <span className="tabular-nums">{label}</span>
      </button>
      {/* 提示气泡也走 portal：卡片 overflow-hidden 会把 absolute 提示切掉 */}
      <Popover
        open={open}
        anchorRef={btn}
        interactive={false}
        align="right"
        maxWidth={220}
        className="rounded-lg border border-line-strong bg-card px-3 py-2 text-[calc(11px*var(--ui-scale,1))] shadow-xl"
      >
        <div className="flex justify-between"><span className="text-fg-faint">{tr('已用')}</span><span>{usage.tokens ?? tr('未知')}</span></div>
        <div className="flex justify-between"><span className="text-fg-faint">{tr('上限')}</span><span>{usage.contextWindow}</span></div>
        <div className="flex justify-between"><span className="text-fg-faint">{tr('占比')}</span><span>{pct === null ? tr('未知') : `${pct.toFixed(1)}%`}</span></div>
        <div className="mt-1 text-fg-faint">{tr('点击圆环可手动压缩上下文')}</div>
      </Popover>
    </div>
  );
}
