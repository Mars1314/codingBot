import { useEffect, useMemo, useState } from 'react';
import { useApp } from '../store';
import { desktop, isDesktop } from '../platform';
import { Icon } from './Icon';

const TABS = [
  { id: 'chat', label: '对话' },
  { id: 'browser', label: '浏览器' },
] as const;

/** 当前会话的浏览器有没有正在加载：标签上点个小圆点做提示 */
function useBrowserBusy(taskId: string): boolean {
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const d = desktop();
    if (!d || taskId === 'new') {
      setBusy(false);
      return;
    }
    let alive = true;
    const off = d.onBrowserState((s) => {
      if (alive && s.taskId === taskId) setBusy(s.loading);
    });
    const read = d.browserState ? d.browserState(taskId) : d.browserSnapshot(taskId);
    void read.then((r) => {
      if (alive) setBusy(r.ok && r.loading === true);
    }).catch(() => undefined);
    return () => {
      alive = false;
      off();
    };
  }, [taskId]);
  return busy;
}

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
      title="查看并发设置。任务数包含等待确认的任务，工人数只计已开工的工单。"
      className="no-drag ml-auto hidden min-h-8 shrink-0 items-center gap-3 rounded-lg px-2.5 text-[12px] text-fg-subtle hover:bg-hover min-[610px]:flex"
    >
      {queued > 0 && <span className="text-warn">{queued} 排队中</span>}
      <span className="flex items-center gap-1.5">
        <Icon name="layers" className={active ? 'text-brand' : 'text-fg-faint'} />
        任务
        <span className="font-mono text-fg">{active}<span className="text-fg-faint"> / {state.settings.maxConcurrentTasks}</span></span>
      </span>
      {state.settings.maxTotalWorkers && (
        <>
          <span className="h-3.5 w-px bg-line-strong" />
          <span className="flex items-center gap-1.5">
            <Icon name="crew" className={workers ? 'text-brand' : 'text-fg-faint'} />
            工人
            <span className="font-mono text-fg">{workers}<span className="text-fg-faint"> / {state.settings.maxTotalWorkers}</span></span>
          </span>
        </>
      )}
    </button>
  );
}

export function TopTabs({ expanded, onToggle }: { expanded: boolean; onToggle: () => void }) {
  const { state, actions } = useApp();
  const busy = useBrowserBusy(state.currentId);
  const hasTask = state.currentId !== 'new';
  const mac = desktop()?.platform === 'darwin';
  return (
    <header className={`drag flex h-[50px] shrink-0 items-center border-b border-line bg-sidebar ${isDesktop() && !mac ? 'pr-[160px]' : 'pr-3'}`}>
      <div className={`flex h-full shrink-0 items-center gap-2.5 pr-3 ${mac ? 'pl-[84px]' : 'pl-4'} ${expanded ? 'min-[800px]:w-(--sidebar-width) min-[800px]:border-r min-[800px]:border-line' : ''}`}>
        <img src="/icon.png" alt="" className="h-[28px] w-[28px] rounded-lg" />
        <span className="text-[16px] font-semibold tracking-wide">码班</span>
        <button
          type="button"
          title={expanded ? '收起任务侧栏' : '展开任务侧栏'}
          aria-expanded={expanded}
          aria-controls="task-sidebar"
          onClick={onToggle}
          className="no-drag ml-auto grid size-8 place-items-center rounded-md text-fg-faint hover:bg-hover hover:text-fg"
        >
          <Icon name="panel" size={17} />
        </button>
      </div>
      <nav className="no-drag flex h-full items-stretch gap-2 min-[800px]:ml-4" aria-label="视图标签">
        {TABS.map((t) => {
          const on = state.tab === t.id;
          const off = t.id === 'browser' && !hasTask;
          return (
            <button
              key={t.id}
              type="button"
              aria-pressed={on}
              disabled={off}
              title={off ? '先新建或打开一个会话，浏览器按会话隔离' : undefined}
              onClick={() => actions.setTab(t.id)}
              className={`relative flex items-center gap-1.5 px-2 text-[13px] transition-colors min-[480px]:px-3 ${
                on ? 'text-brand' : off ? 'text-fg-faint' : 'text-fg-subtle hover:text-fg'
              }`}
            >
              <Icon name={t.id} />
              {t.label}
              {t.id === 'browser' && hasTask && busy && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-brand" aria-label="正在加载" />}
              {on && <span className="absolute inset-x-1 bottom-0 h-[2px] rounded bg-brand" aria-hidden />}
            </button>
          );
        })}
      </nav>
      <Capacity />
    </header>
  );
}
