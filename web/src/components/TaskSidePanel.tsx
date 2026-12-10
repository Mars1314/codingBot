import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useApp } from '../store';
import type { RunDetail } from '../timeline';
import type { PlanItem, TaskRecord, WorkerRun } from '../types';
import { isUnpriced } from './ModelPicker';
import { PlanList } from './PlanList';
import { money } from './Sidebar';
import { costLabel } from './TaskView';
import { humanSecs } from '../runPhase';

/** 侧栏里每一节的标题：小号灰字，不抢正文 */
function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <div className="mb-1.5 text-[11px] text-fg-faint">{title}</div>
      {children}
    </section>
  );
}

const RUN_DOT: Record<WorkerRun['status'], string> = {
  running: 'bg-brand animate-pulse',
  done: 'bg-ok',
  error: 'bg-err',
  aborted: 'bg-fg-faint',
};

/**
 * 右侧信息栏（只在 ≥1280px 时出现）：清单、工单概况、花费、工作区。
 * 聊天列保持单列可读宽度，这些「随时想瞄一眼」的信息放这里，不用挤在头部和输入框上方。
 */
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
  // 工单行右侧的耗时：还有工单在跑时每秒刷新一次，跑完就停
  const [now, setNow] = useState(() => Date.now());
  // 同一批并行派出的工单按批内序号排，才是 1/3、2/3、3/3 的顺序；跨批仍按开始时间倒序
  const list = Object.values(runs).sort((a, b) => {
    if (a.run.batchId && a.run.batchId === b.run.batchId) {
      const byIndex = (a.run.batchIndex ?? 0) - (b.run.batchIndex ?? 0);
      if (byIndex !== 0) return byIndex;
    }
    return b.run.startedAt - a.run.startedAt;
  });
  const anyRunning = list.some((d) => d.run.status === 'running');
  useEffect(() => {
    if (!anyRunning) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [anyRunning]);

  const runningCount = list.filter((d) => d.run.status === 'running').length;
  const doneCount = list.filter((d) => d.run.status === 'done').length;
  const failedCount = list.length - runningCount - doneCount;
  // 同一批并行派出的工单，在标题前标上「并行 i/N」，右侧列表也能看出它们是一组
  const batchCounts = new Map<string, number>();
  for (const d of list) {
    if (d.run.batchId) batchCounts.set(d.run.batchId, (batchCounts.get(d.run.batchId) ?? 0) + 1);
  }

  const supUnpriced = isUnpriced(state.models, task.models.supervisor);
  const wrkUnpriced = isUnpriced(state.models, task.models.worker);
  const anyUnpriced = supUnpriced || wrkUnpriced;

  return (
    <aside className="w-[320px] shrink-0 space-y-4 overflow-y-auto border-l border-line p-4">
      <Section title="任务清单">
        {plan && plan.length > 0 ? (
          <PlanList items={plan} taskActive={active} variant="panel" />
        ) : (
          <div className="text-[11px] text-fg-faint">班头还没列清单</div>
        )}
      </Section>

      <Section title="工单">
        {list.length === 0 ? (
          <div className="text-[11px] text-fg-faint">还没派工</div>
        ) : (
          <>
            <div className="mb-1 text-[11px] text-fg-faint">
              {runningCount} 执行中 · {doneCount} 已完成
              {failedCount > 0 ? ` · ${failedCount} 未成功` : ''}
            </div>
            <div className="space-y-0.5">
              {list.map((d) => {
                const batchTotal = d.run.batchId ? batchCounts.get(d.run.batchId) ?? 0 : 0;
                return (
                  <button
                    key={d.run.id}
                    type="button"
                    onClick={() =>
                      document.getElementById(`run-${d.run.id}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' })
                    }
                    className="flex min-h-[28px] w-full items-center gap-2 rounded-lg px-1.5 text-left hover:bg-hover"
                    title={d.run.title}
                  >
                    <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${RUN_DOT[d.run.status]}`} />
                    {batchTotal > 0 && (
                      <span className="shrink-0 rounded bg-card px-1.5 text-[11px] text-fg-faint">
                        并行 {typeof d.run.batchIndex === 'number' ? d.run.batchIndex + 1 : 1}/{batchTotal}
                      </span>
                    )}
                    <span className="min-w-0 flex-1 truncate text-[12px] text-fg-subtle">{d.run.title}</span>
                    <span className="shrink-0 text-[11px] text-fg-faint">
                      {humanSecs(((d.run.endedAt ?? now) - d.run.startedAt) / 1000)}
                    </span>
                  </button>
                );
              })}
            </div>
          </>
        )}
      </Section>

      <Section title="费用">
        <div
          className="text-[12px] text-fg-subtle"
          title={anyUnpriced ? '有模型在设置里的单价是 0，它的花费没法估算；到 设置 → 自定义 provider 填上单价' : '按模型返回的用量和模型目录单价估算'}
        >
          <div>
            主 {costLabel(task.cost.supervisor, supUnpriced)} · 工 {costLabel(task.cost.worker, wrkUnpriced)}
          </div>
          <div className="text-[11px] text-fg-faint">
            合计 {money(task.cost.supervisor + task.cost.worker)}
            {anyUnpriced ? '（不含未定价的模型）' : ''}
          </div>
        </div>
      </Section>

      <Section title="工作区">
        <div className="text-[12px] text-fg-subtle">
          {task.isolation === 'worktree' ? `独立 worktree（${task.branch}）` : '未隔离，直接使用原目录'}
        </div>
        <div className="mt-1 break-all font-mono text-[11px] text-fg-faint">{task.projectPath}</div>
        <div className="mt-2 flex gap-2">
          <button
            onClick={() => void actions.openInExplorer(task.workDir)}
            className="min-h-[28px] rounded-lg border border-line-strong px-2.5 text-[12px] hover:bg-hover"
            title="在资源管理器中打开任务目录"
          >
            打开目录
          </button>
          <button onClick={onOpenChanges} className="min-h-[28px] rounded-lg border border-line-strong px-2.5 text-[12px] hover:bg-hover">
            查看改动
          </button>
        </div>
      </Section>
    </aside>
  );
}
