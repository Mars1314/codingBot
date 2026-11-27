import { useState } from 'react';
import type { PlanItem } from '../types';

/**
 * 主模型维护的任务清单。放在输入框上方，一眼看出做到哪一步。
 * 点标题行可以收起/展开；全部做完时默认收起，只留一行汇总。
 * 没有 plan 事件时调用方不渲染本组件。
 */
export function PlanList({ items }: { items: PlanItem[] }) {
  const done = items.filter((i) => i.status === 'done').length;
  const allDone = items.length > 0 && done === items.length;
  const current = items.find((i) => i.status === 'in_progress');
  const [open, setOpen] = useState(!allDone);
  const pct = items.length ? Math.round((done / items.length) * 100) : 0;

  return (
    <div className="mb-2 rounded-xl border border-line bg-surface">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left"
        title={open ? '收起任务清单' : '展开任务清单'}
        aria-expanded={open}
      >
        <span className="shrink-0 text-[11px] text-fg-faint">任务清单</span>
        <span className="h-1 w-14 shrink-0 overflow-hidden rounded-full bg-card">
          <span
            className={`block h-full rounded-full transition-all ${allDone ? 'bg-ok' : 'bg-brand'}`}
            style={{ width: `${pct}%` }}
          />
        </span>
        <span className={`shrink-0 text-[11px] ${allDone ? 'text-ok' : 'text-fg-subtle'}`}>
          {done}/{items.length} 完成
        </span>
        <span className="min-w-0 flex-1 truncate text-[11px] text-fg-faint">
          {!open && (current ? `进行中：${current.text}` : allDone ? '全部完成' : '')}
        </span>
        <span className="shrink-0 text-[10px] text-fg-faint">{open ? '▾' : '▸'}</span>
      </button>

      {open && (
        <div className="px-3 pb-2">
          <ol className="space-y-0.5">
            {items.map((it, i) => {
              const running = it.status === 'in_progress';
              const finished = it.status === 'done';
              return (
                <li key={i} className="flex items-start gap-2 text-[12px] leading-5">
                  <span className={`mt-[3px] shrink-0 ${finished ? 'text-ok' : running ? 'text-brand' : 'text-fg-faint'}`}>
                    {finished ? '✓' : running ? <span className="inline-block animate-spin">◐</span> : '○'}
                  </span>
                  <span
                    className={`min-w-0 flex-1 ${
                      finished ? 'text-fg-faint line-through' : running ? 'font-medium text-fg' : 'text-fg-subtle'
                    }`}
                  >
                    {it.text}
                  </span>
                  {running && <span className="shrink-0 text-[10px] text-brand">进行中</span>}
                </li>
              );
            })}
          </ol>
          {!current && !allDone && (
            <div className="mt-1 text-[11px] text-fg-faint">等待主模型安排下一步</div>
          )}
        </div>
      )}
    </div>
  );
}
