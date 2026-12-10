import { useEffect, useState } from 'react';
import type { RunDetail } from '../timeline';
import { humanSecs, phaseText, runPhase, toolSummary } from '../runPhase';
import { useFollowBottom } from '../useFollowBottom';
import { useMediaQuery } from '../useMediaQuery';
import { WorkerRunCard } from './WorkerRunCard';

const STATUS: Record<string, { text: string; cls: string }> = {
  running: { text: '执行中', cls: 'bg-brand/10 text-brand' },
  done: { text: '已完成', cls: 'bg-ok/10 text-ok' },
  error: { text: '出错', cls: 'bg-err/10 text-err' },
  aborted: { text: '已中止', cls: 'bg-card text-fg-faint' },
};

/** 只在有工单运行时每秒刷新一次，让状态与耗时动起来（和 WorkerRunCard 同一套做法） */
function useTick(active: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

/** 短用时保持「12s」的紧凑写法，超过一分钟才换成人话 */
const durText = (s: number) => (s < 60 ? `${s}s` : humanSecs(s));

/** 汇报正文常以「## 汇报」开头：摘要里去掉井号和单独成行的「汇报」，只留人话 */
function cleanReport(text: string | null): string {
  if (!text) return '';
  return text
    .replace(/^#{1,6}\s*/gm, '')
    .split('\n')
    .filter((line) => line.trim() !== '汇报')
    .join('\n')
    .trim();
}

/**
 * 一个并行的子任务：自己读自己的 runs[runId]，所以各列互不影响。
 * 跑着的时候显示实时状态、最后几步和流式输出；跑完收起这些，只留汇报摘要。
 */
function SubtaskPane({ runId, index, d }: { runId: string; index: number; d?: RunDetail }) {
  const running = d?.run.status === 'running';
  const now = useTick(running);
  const [expanded, setExpanded] = useState(false);
  const steps = d?.tools.length ?? 0;
  // 步骤与流式输出都会一直往下长：限高后必须跟到底，用户才看得到「现在」
  const toolsRef = useFollowBottom<HTMLDivElement>(running && !expanded, [steps]);
  const streamRef = useFollowBottom<HTMLDivElement>(running && !expanded, [d?.streaming]);

  const base = 'flex min-w-0 flex-col gap-1.5 rounded-lg border border-line bg-app p-2';
  const tone = running ? `${base} border-t-2 border-t-brand` : base;

  if (!d) {
    return (
      <div id={`run-${runId}`} className={base}>
        <div className="flex items-center gap-1.5">
          <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-card text-[10px] text-fg-subtle">
            {index + 1}
          </span>
          <span className="min-w-0 flex-1 truncate text-[12px] text-fg-faint">等待开始…</span>
        </div>
      </div>
    );
  }

  const { run } = d;
  const status = STATUS[run.status] ?? STATUS.done;
  const phase = runPhase(d, now);
  const phaseLine = phaseText(phase, d, now);
  const elapsed = Math.max(0, Math.round(((run.endedAt ?? now) - run.startedAt) / 1000));
  const report = cleanReport(d.reports.length ? d.reports[d.reports.length - 1] : run.summary);
  const lastTools = d.tools.slice(-5);
  // 流式正文只留尾巴：一屏看「现在在写什么」，完整内容在展开后的卡片里
  const output = d.streaming.length > 600 ? `…${d.streaming.slice(-600)}` : d.streaming;
  const num = typeof run.batchIndex === 'number' ? run.batchIndex + 1 : index + 1;

  return (
    <div id={`run-${runId}`} className={tone}>
      <div className="flex items-start gap-1.5">
        <span className="mt-[1px] flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-card text-[10px] text-fg-subtle">
          {num}
        </span>
        <span className="line-clamp-2 min-w-0 flex-1 text-[12px] leading-snug" title={run.title}>
          {run.title}
        </span>
        <span className={`shrink-0 rounded-full px-1.5 text-[10.5px] leading-4 ${status.cls}`}>{status.text}</span>
      </div>

      <div className="flex items-center gap-2 text-[11.5px]">
        <span className={`min-w-0 flex-1 truncate ${phase.stale ? 'text-warn' : 'text-fg-subtle'}`} title={phaseLine}>
          {phaseLine}
        </span>
        {/* 跑着的时候报步骤和实时耗时；跑完后左边已经写了「用时 X」，这里只留步数 */}
        <span className="shrink-0 whitespace-nowrap text-[10.5px] text-fg-faint">
          {running
            ? `${steps > 0 ? `第 ${steps} 步 · ` : ''}${durText(elapsed)}`
            : steps > 0
              ? `共 ${steps} 步`
              : ''}
        </span>
      </div>

      {running && lastTools.length > 0 && (
        <div ref={toolsRef} className="max-h-[88px] overflow-y-auto">
          {lastTools.map((t, i) => {
            const summary = toolSummary(t);
            return (
              <div key={i} className="flex items-center gap-1.5 text-[11px]" title={summary}>
                <span className={`shrink-0 ${t.isError ? 'text-err' : t.done ? 'text-ok' : 'text-brand'}`}>
                  {t.isError ? '✗' : t.done ? '✓' : '…'}
                </span>
                <span className="min-w-0 flex-1 truncate text-fg-subtle">{summary}</span>
              </div>
            );
          })}
        </div>
      )}

      {running && output && (
        <div ref={streamRef} className="max-h-[72px] overflow-y-auto whitespace-pre-wrap break-words text-[11.5px] text-fg-subtle">
          {output}
        </div>
      )}

      {!running && (
        <>
          {!expanded && report && (
            <div className="line-clamp-3 whitespace-pre-wrap break-words text-[11.5px] text-fg-subtle">{report}</div>
          )}
          {expanded && <WorkerRunCard d={d} />}
          <button
            type="button"
            onClick={() => setExpanded((o) => !o)}
            className="mt-auto min-h-[24px] self-start rounded-lg border border-line px-2 text-[11px] text-fg-subtle hover:bg-hover"
          >
            {expanded ? '收起详情' : '展开详情'}
          </button>
        </>
      )}
    </div>
  );
}

/**
 * 并行批次看板：同一批派出的工单并排成几列，各自显示「正在做什么 / 第几步 / 最后几步 / 实时输出」，
 * 全部结束后顶部汇总，交给班头验收。
 */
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
  // 视口够宽才并排；jsdom 里 useMediaQuery 一律 false，测试走单列布局
  const wide = useMediaQuery('(min-width: 1100px)');
  const total = runIds.length;
  const statuses = runIds.map((id) => runs[id]?.run.status);
  const runningCount = statuses.filter((s) => s === 'running').length;
  const doneCount = statuses.filter((s) => s === 'done').length;
  const failedCount = statuses.filter((s) => s === 'error' || s === 'aborted').length;

  let aggregate: string;
  let aggregateCls = 'text-fg-faint';
  if (!done) {
    aggregate = `${total} 个子任务 · ${runningCount} 执行中 · ${doneCount} 完成${failedCount > 0 ? ` · ${failedCount} 失败` : ''}`;
  } else if (failedCount > 0) {
    aggregate = `${doneCount} 完成 · ${failedCount} 未成功`;
    aggregateCls = 'text-warn';
  } else {
    aggregate = taskActive ? '全部完成 · 班头验收中' : '全部完成';
  }

  const cols = !wide
    ? 'grid-cols-1'
    : total === 2
      ? 'grid-cols-2'
      : total === 3
        ? 'grid-cols-3'
        : total >= 4
          ? 'grid-cols-2 xl:grid-cols-4'
          : 'grid-cols-1';

  return (
    <div id={`batch-${batchId}`} className="my-2 rounded-xl border border-line bg-surface">
      <div className="flex items-center gap-2 px-3 py-2">
        <span className="shrink-0 rounded bg-card px-1.5 text-[11px]">并行</span>
        <span className="min-w-0 flex-1 truncate text-[13px]" title={title}>
          {title}
        </span>
        <span className={`shrink-0 text-[11px] ${aggregateCls}`}>{aggregate}</span>
      </div>
      <div className={`grid gap-2 p-2 ${cols}`}>
        {runIds.map((runId, i) => (
          <SubtaskPane key={runId} runId={runId} index={i} d={runs[runId]} />
        ))}
      </div>
    </div>
  );
}
