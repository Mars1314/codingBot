import type { PlanItem } from '../types';

/**
 * 主模型维护的任务清单。放在输入框上方，一眼看出做到哪一步。
 * 没有 plan 事件时调用方不渲染本组件。
 */
export function PlanList({ items }: { items: PlanItem[] }) {
  const done = items.filter((i) => i.status === 'done').length;
  const current = items.findIndex((i) => i.status === 'in_progress');

  return (
    <div className="mb-2 rounded-xl border border-line bg-surface px-3 py-2">
      <div className="mb-1.5 flex items-center gap-2">
        <span className="text-[11px] text-fg-faint">任务清单</span>
        <span className="flex-1" />
        <span className={`text-[11px] ${done === items.length ? 'text-ok' : 'text-fg-subtle'}`}>
          {done}/{items.length} 完成
        </span>
      </div>
      <ol className="space-y-0.5">
        {items.map((it, i) => {
          const running = it.status === 'in_progress';
          const finished = it.status === 'done';
          return (
            <li key={i} className="flex items-start gap-2 text-[12px] leading-5">
              <span className={`mt-[3px] shrink-0 ${finished ? 'text-ok' : running ? 'text-brand' : 'text-fg-faint'}`}>
                {finished ? '✓' : running ? (
                  <span className="inline-block animate-spin">◐</span>
                ) : (
                  '○'
                )}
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
      {current === -1 && done < items.length && (
        <div className="mt-1 text-[11px] text-fg-faint">等待主模型安排下一步</div>
      )}
    </div>
  );
}
