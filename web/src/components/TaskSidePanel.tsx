import type { ReactNode } from 'react';
import { useApp } from '../store';
import type { RunDetail } from '../timeline';
import type { PlanItem, TaskRecord } from '../types';
import { isUnpriced } from './ModelPicker';
import { PlanList } from './PlanList';
import { money } from './Sidebar';
import { costLabel } from './TaskView';
import { durText, phaseText, runPhase } from '../runPhase';
import { Icon } from './Icon';
import type { IconName } from './Icon';
import { useRunNavigation } from './RunNavigation';
import { groupOf, runLabel, RunMark, useRunClock } from './WorkerRunCard';

import { tr, trx } from '../i18n';
function Section({ title, icon, children }: { title: string; icon: IconName; children: ReactNode }) {
  return (
    <section className="min-w-0 border-b border-line px-4 py-4 last:border-0">
      <h3 className="mb-3 flex items-center gap-2 text-[calc(12.5px*var(--ui-scale,1))] font-medium">
        <Icon name={icon} size={15} className="text-fg-subtle" />
        {title}
      </h3>
      {children}
    </section>
  );
}

/** 按组排序，避免批次交叉执行时的非传递比较。正在执行或排队的组优先。 */
function groupedRuns(runs: Record<string, RunDetail>) {
  const groups = new Map<string, RunDetail[]>();
  for (const d of Object.values(runs)) {
    const id = d.run.batchId ?? d.run.id;
    const group = groups.get(id) ?? [];
    group.push(d);
    groups.set(id, group);
  }
  return [...groups.values()]
    .map((group) => ({
      active: group.some((d) => d.run.status === 'running'),
      start: Math.min(...group.map((d) => d.run.startedAt)),
      rows: group.sort((a, b) => (a.run.batchIndex ?? 0) - (b.run.batchIndex ?? 0)),
    }))
    .sort((a, b) => Number(b.active) - Number(a.active) || b.start - a.start);
}

function RunIndex({ runs }: { runs: Record<string, RunDetail> }) {
  const groups = groupedRuns(runs);
  const { selectedId, select } = useRunNavigation();
  const now = useRunClock(groups.some((group) => group.active));
  if (!groups.length) return <div className="text-fg-faint">{tr('还没派工')}</div>;
  const counts = { running: 0, waiting: 0, done: 0, failed: 0 };
  for (const d of Object.values(runs)) counts[groupOf(d)]++;

  return (
    <>
      <div className="mb-1.5 text-[calc(11.5px*var(--ui-scale,1))] text-fg-subtle">
        {counts.running} {trx('执行中 · {done} 已完成', { done: counts.done })}
        {counts.waiting > 0 && <span className="text-warn"> {trx('· {waiting} 等待', { waiting: counts.waiting })}</span>}
        {counts.failed > 0 && <span className="text-err"> {trx('· {failed} 未成功', { failed: counts.failed })}</span>}
      </div>
      <div className="-mx-1.5 max-h-80 overflow-y-auto">
        {groups.map(({ rows }) => (
          <div key={rows[0].run.batchId ?? rows[0].run.id} className="py-0.5">
            {rows.map((d) => {
              const { run } = d;
              const selected = selectedId === run.id;
              const phase = runPhase(d, now);
              return (
                <button
                  key={run.id}
                  type="button"
                  aria-current={selected ? 'true' : undefined}
                  onClick={() => select(run.id, true)}
                  className={`flex min-h-8 w-full items-center gap-2 rounded-md px-1.5 py-1.5 text-left hover:bg-hover ${selected ? 'bg-brand/10 text-brand-ink' : 'text-fg-subtle'}`}
                  title={run.title}
                >
                  <RunMark d={d} />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      {run.batchId && (
                        <span className="shrink-0 text-[calc(10.5px*var(--ui-scale,1))] tabular-nums text-fg-faint">
                          {trx('并行 {p}/', { p: (run.batchIndex ?? 0) + 1 })}{rows.length}
                        </span>
                      )}
                      <span className="truncate">{run.title}</span>
                    </span>
                    {run.status === 'running' ? (
                      <span className={`mt-0.5 block truncate text-[calc(11px*var(--ui-scale,1))] ${phase.stale || groupOf(d) === 'waiting' ? 'text-warn' : 'text-fg-faint'}`}>
                        {phaseText(phase, d, now)}
                      </span>
                    ) : <span className="sr-only">{runLabel(d)}</span>}
                  </span>
                  <span className="shrink-0 text-[calc(11px*var(--ui-scale,1))] tabular-nums text-fg-faint">{durText((run.endedAt ?? now) - run.startedAt)}</span>
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </>
  );
}

export function TaskSidePanel({
  task,
  plan,
  runs,
  active,
  onOpenChanges,
}: {
  task: TaskRecord;
  plan: PlanItem[] | null;
  runs: Record<string, RunDetail>;
  active: boolean;
  onOpenChanges: () => void;
}) {
  const { state, actions } = useApp();
  const supUnpriced = isUnpriced(state.models, task.models.supervisor);
  const wrkUnpriced = isUnpriced(state.models, task.models.worker);
  const anyUnpriced = supUnpriced || wrkUnpriced;

  return (
    <aside className="w-[320px] shrink-0 overflow-y-auto border-l border-line bg-sidebar/40 text-[calc(12px*var(--ui-scale,1))]">
      <Section title={tr('任务清单')} icon="layers">
        {plan && plan.length > 0 ? (
          <PlanList items={plan} taskActive={active} variant="panel" />
        ) : <div className="text-fg-faint">{tr('班头还没列清单')}</div>}
      </Section>

      <Section title={tr('工单')} icon="crew">
        <RunIndex runs={runs} />
      </Section>

      <Section title={tr('费用')} icon="bolt">
        <dl
          className="grid grid-cols-[auto_1fr] gap-y-1.5 text-fg-subtle [&_dd]:text-right [&_dd]:font-mono [&_dd]:tabular-nums"
          title={anyUnpriced ? tr('有模型未定价，可在设置中的自定义 provider 填写单价') : tr('按模型返回的用量和模型目录单价估算')}
        >
          <dt>{tr('班头')}</dt><dd>{costLabel(task.cost.supervisor, supUnpriced)}</dd>
          <dt>{tr('工人')}</dt><dd>{costLabel(task.cost.worker, wrkUnpriced)}</dd>
          <dt className="text-fg">{tr('合计')}{anyUnpriced ? tr('（不含未定价的模型）') : ''}</dt>
          <dd className="text-fg">{money(task.cost.supervisor + task.cost.worker)}</dd>
        </dl>
      </Section>

      <Section title={tr('工作区')} icon="folder">
        <div className="break-all text-fg-subtle">
          {task.isolation === 'worktree' ? tr('独立 worktree（{branch}）', { branch: task.branch }) : tr('未隔离，直接使用原目录')}
        </div>
        <div className="mt-1 break-all font-mono text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{task.workDir}</div>
        <div className="mt-3 flex gap-2">
          <button
            type="button"
            onClick={() => void actions.openInExplorer(task.workDir)}
            className="flex min-h-8 items-center gap-1.5 rounded-lg border border-line px-2.5 text-fg-subtle hover:bg-hover hover:text-fg"
            title={tr('在资源管理器中打开任务目录')}
          >
            <Icon name="folder" size={14} />
            {tr('打开目录')}
          </button>
          <button type="button" onClick={onOpenChanges} className="flex min-h-8 items-center gap-1.5 rounded-lg border border-line px-2.5 text-fg-subtle hover:bg-hover hover:text-fg">
            <Icon name="branch" size={14} />
            {tr('查看改动')}
          </button>
        </div>
      </Section>
    </aside>
  );
}
