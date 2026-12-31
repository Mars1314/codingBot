import { useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { RunDetail } from '../timeline';
import { Icon } from './Icon';
import { useRunNavigation } from './RunNavigation';
import { groupOf, RunRow, useRunClock } from './WorkerRunCard';
import type { RunGroup } from './WorkerRunCard';

import { N, tr, trx } from '../i18n';
const filters = {
  all: N('全部'),
  running: N('执行中'),
  waiting: N('等待'),
  done: N('完成'),
  failed: N('未成功'),
};
type Filter = keyof typeof filters;

const bars: Record<RunGroup, string> = {
  running: 'bg-brand/50',
  waiting: 'bg-warn/50',
  done: 'bg-ok',
  failed: 'bg-err',
};

/** 按派工顺序稳定排列，横向色条也按工单顺序，避免慢任务或状态变化导致跳行。 */
export function BatchBoard({
  batchId,
  title,
  runIds,
  runs,
  done,
  taskActive,
}: {
  batchId: string;
  title: string;
  runIds: string[];
  runs: Record<string, RunDetail>;
  done: boolean;
  taskActive: boolean;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [filter, setFilter] = useState<Filter>('all');
  const { selectedId, select } = useRunNavigation();
  const selected = selectedId && runIds.includes(selectedId) ? selectedId : null;
  const expanded = !collapsed || !!selected;
  // 外部跳转，或正在查看的工单刚刚完成，都不要被当前筛选条件挡掉。
  const show = selected && groupOf(runs[selected]) !== filter ? 'all' : filter;
  const rows = runIds.map((id, i) => ({ id, n: i + 1, d: runs[id], group: groupOf(runs[id]) }));
  const counts = { all: rows.length, running: 0, waiting: 0, done: 0, failed: 0 };
  for (const row of rows) counts[row.group]++;
  const visible = rows.filter((row) => show === 'all' || row.group === show);
  const now = useRunClock(expanded && visible.some(({ d }) => d?.run.status === 'running'));
  const complete = done && counts.done === counts.all;
  const summary = complete
    ? taskActive ? tr('本批完成') : tr('全部完成')
    : tr('{done} / {all} 完成{p}', { done: counts.done, all: counts.all, p: counts.failed ? tr(' · {failed} 未成功', { failed: counts.failed }) : '' });

  const navigate = (event: KeyboardEvent<HTMLOListElement>) => {
    const target = event.target as HTMLElement;
    if (!target.id.startsWith('run-toggle-')) return;
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[id^="run-toggle-"]'));
    const index = buttons.findIndex((button) => button === target);
    const move: Record<string, number> = {
      ArrowUp: index - 1,
      ArrowDown: index + 1,
      Home: 0,
      End: buttons.length - 1,
    };
    if (event.key in move) {
      event.preventDefault();
      buttons[move[event.key]]?.focus();
    }
  };

  return (
    <section id={`batch-${batchId}`} aria-label={title} className="@container my-3 min-w-0 overflow-hidden rounded-xl border border-line bg-surface">
      <button
        type="button"
        className="flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left hover:bg-hover"
        aria-expanded={expanded}
        onClick={() => {
          if (selected) select(null);
          setCollapsed(expanded);
        }}
      >
        <Icon name="crew" className="text-brand-ink" size={17} />
        <span className="min-w-0 flex-1 truncate text-[calc(13px*var(--ui-scale,1))] font-semibold" title={title}>{title}</span>
        <span className={`shrink-0 text-[calc(11.5px*var(--ui-scale,1))] tabular-nums ${counts.failed ? 'text-err' : complete ? 'text-ok' : 'text-fg-subtle'}`}>
          {summary}
        </span>
        <Icon name={expanded ? 'chevronDown' : 'chevronRight'} className="text-fg-faint" size={14} />
      </button>
      <div className={`mx-3 flex h-[3px] gap-1 ${expanded ? '' : 'mb-3'}`} aria-hidden>
        {rows.map(({ id, group }) => <span key={id} className={`flex-1 rounded-full ${bars[group]}`} />)}
      </div>
      {expanded && (
        <>
          <div className="flex flex-wrap gap-1 px-2 py-2 text-[calc(11.5px*var(--ui-scale,1))]" role="group" aria-label={tr('按工单状态筛选')}>
            {(Object.keys(filters) as Filter[]).map((id) => {
              if (!counts[id] && show !== id) return null;
              return (
                <button
                  key={id}
                  type="button"
                  className={`flex min-h-7 items-center gap-1.5 rounded-md px-2 tabular-nums hover:bg-hover ${show === id ? 'bg-card-2 text-fg' : 'text-fg-subtle'}`}
                  aria-pressed={id === show}
                  onClick={() => {
                    setFilter(id);
                    if (selected && id !== 'all' && groupOf(runs[selected]) !== id) select(null);
                  }}
                >
                  {tr(filters[id])} <span className={id === 'failed' ? 'text-err' : id === 'waiting' ? 'text-warn' : 'text-fg-subtle'}>{counts[id]}</span>
                </button>
              );
            })}
          </div>
          <ol onKeyDown={navigate}>
            {visible.map(({ id, d, n }) => (
              <li key={id} id={`run-${id}`} className="border-t border-line">
                {d ? (
                  <RunRow
                    d={d}
                    now={now}
                    order={n}
                    open={selected === id}
                    onToggle={() => select(selected === id ? null : id)}
                    dependencies={d.run.dependsOn?.map((number) => ({ number, d: runs[runIds[number - 1]] }))}
                    onJump={(target) => select(target, true)}
                  />
                ) : (
                  <div className="flex min-h-14 items-center gap-2 px-3 text-[calc(12px*var(--ui-scale,1))] text-fg-faint">
                    <Icon name="clock" size={14} /> {trx('工单 #{n} 等待开始…', { n })}
                  </div>
                )}
              </li>
            ))}
          </ol>
          {!visible.length && (
            <button
              type="button"
              className="w-full border-t border-line py-4 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle hover:text-brand-ink"
              onClick={() => setFilter('all')}
            >
              {tr('暂无匹配工单，查看全部')}
            </button>
          )}
        </>
      )}
    </section>
  );
}
