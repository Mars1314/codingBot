import { useMemo } from 'react';
import { useApp } from '../store';
import { desktop, isDesktop } from '../platform';
import { Icon } from './Icon';

import { tr, trx } from '../i18n';
/** 任务等待审批时仍持有任务名额。等待依赖、文件或空位的工单尚未开工。 */
function Capacity() {
  const { state, actions } = useApp();
  const { active, queued, workers } = useMemo(() => {
    let active = 0;
    let queued = 0;
    let workers = 0;
    for (const task of state.tasks) {
      if (task.status === 'queued') queued++;
      if (task.status !== 'running' && task.status !== 'waiting') continue;
      active++;
      for (const run of task.workerRuns) {
        if (run.status === 'running' && !run.waitingFor) workers++;
      }
    }
    return { active, queued, workers };
  }, [state.tasks]);

  if (!state.settings) return null;
  return (
    <button
      type="button"
      onClick={() => actions.openSettings(true)}
      title={tr('查看并发设置。任务数包含等待确认的任务，工人数只计已开工的工单。')}
      className="no-drag ml-auto hidden min-h-8 shrink-0 items-center gap-3 rounded-lg px-2.5 text-[calc(12px*var(--ui-scale,1))] text-fg-subtle hover:bg-hover min-[610px]:flex"
    >
      {queued > 0 && <span className="text-warn">{tr('{n} 排队中', { n: queued })}</span>}
      <span className="flex items-center gap-1.5">
        <Icon name="layers" className={active ? 'text-brand-ink' : 'text-fg-faint'} />
        {trx('任务{count}', { count: <span className="font-mono text-fg">{active}<span className="text-fg-faint"> / {state.settings.maxConcurrentTasks}</span></span> })}
      </span>
      {state.settings.maxTotalWorkers && (
        <>
          <span className="h-3.5 w-px bg-line-strong" />
          <span className="flex items-center gap-1.5">
            <Icon name="crew" className={workers ? 'text-brand-ink' : 'text-fg-faint'} />
            {trx('工人{count}', { count: <span className="font-mono text-fg">{workers}<span className="text-fg-faint"> / {state.settings.maxTotalWorkers}</span></span> })}
          </span>
        </>
      )}
    </button>
  );
}

export function TopTabs({ expanded, onToggle }: { expanded: boolean; onToggle: () => void }) {
  const mac = desktop()?.platform === 'darwin';
  return (
    <header className={`drag flex h-[50px] shrink-0 items-center border-b border-line bg-sidebar ${isDesktop() && !mac ? 'pr-[160px]' : 'pr-3'}`}>
      <div className={`flex h-full shrink-0 items-center gap-2.5 pr-3 ${mac ? 'pl-[84px]' : 'pl-4'} ${expanded ? 'min-[800px]:w-(--sidebar-width) min-[800px]:border-r min-[800px]:border-line' : ''}`}>
        <img src="/icon.png" alt="" className="h-[28px] w-[28px] rounded-lg" />
        <span className="text-[calc(16px*var(--ui-scale,1))] font-semibold tracking-wide">{tr('码班')}</span>
        <button
          type="button"
          title={expanded ? tr('收起任务侧栏') : tr('展开任务侧栏')}
          aria-expanded={expanded}
          aria-controls="task-sidebar"
          onClick={onToggle}
          className="no-drag ml-auto grid size-8 place-items-center rounded-md text-fg-faint hover:bg-hover hover:text-fg"
        >
          <Icon name="panel" size={17} />
        </button>
      </div>
      <Capacity />
    </header>
  );
}
