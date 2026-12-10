import { useEffect, useState } from 'react';
import type { RunDetail, WorkerTool } from '../timeline';
import { humanSecs, phaseText, runPhase, toolDuration, toolSummary } from '../runPhase';
import { useFollowBottom } from '../useFollowBottom';
import { ThinkingBlock } from './Thinking';
import { money } from './Sidebar';

const STATUS: Record<string, { text: string; cls: string }> = {
  running: { text: '执行中', cls: 'text-brand' },
  done: { text: '已完成', cls: 'text-ok' },
  error: { text: '出错', cls: 'text-err' },
  aborted: { text: '已中止', cls: 'text-fg-subtle' },
};

/** 只在工单运行中每秒刷新一次，避免整条时间线重渲染 */
function useTick(active: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

/** 预览可能很长且带换行：折叠时压成一行，展开时才按原文显示 */
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/** 工具行：为什么做这一步 + 图标 + 人话摘要 + 耗时 + 结果预览（默认一行，点击展开全文） */
function ToolLine({ t, now, startedAt }: { t: WorkerTool; now: number; startedAt: number }) {
  const [open, setOpen] = useState(false);
  const dur = toolDuration(t, now, startedAt);
  return (
    <div className="border-b border-line/50 py-1 last:border-0">
      {t.intent && (
        <div className="mb-0.5 flex items-start gap-1.5 pl-[18px] text-[11px] leading-snug text-fg-faint">
          <span className="shrink-0 font-semibold text-brand/80">为什么</span>
          <span className="min-w-0 whitespace-pre-wrap break-words">{t.intent}</span>
        </div>
      )}
      <div className="flex items-center gap-2 text-[12px]">
        <span className={t.isError ? 'text-err' : t.done ? 'text-ok' : 'text-brand'}>{t.isError ? '✗' : t.done ? '✓' : '…'}</span>
        <span className="min-w-0 flex-1 truncate text-fg-subtle">{toolSummary(t)}</span>
        {dur && <span className="shrink-0 text-[11px] text-fg-faint">{dur}</span>}
      </div>
      {t.preview && (
        // 预览可点击展开，点击区不能只有一行字高：撑到 24px，并去掉默认的整块缩进
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          className={`mt-0.5 flex min-h-[24px] w-full items-center text-left font-mono text-[11px] ${t.isError ? 'text-err/80' : 'text-fg-faint'}`}
          title={open ? '点击收起' : '点击展开全文'}
        >
          {open ? (
            <pre className="max-h-56 w-full overflow-auto whitespace-pre-wrap break-words rounded bg-app/60 p-1.5">{t.preview}</pre>
          ) : (
            <span className={`block w-full truncate ${t.isError ? 'text-err' : 'text-fg-faint'}`}>
              {oneLine(t.preview)}
              <span className="ml-1 text-[10px] opacity-60">点击展开</span>
            </span>
          )}
        </button>
      )}
    </div>
  );
}

export function WorkerRunCard({ d }: { d: RunDetail }) {
  const { run } = d;
  const running = run.status === 'running';
  const [open, setOpen] = useState(running);
  // 结束后自动折叠成一行标题 + 汇报摘要
  useEffect(() => {
    if (!running) setOpen(false);
  }, [running]);

  const now = useTick(running);
  const phase = runPhase(d, now);
  const phaseLine = phaseText(phase, d, now);
  const status = STATUS[run.status] ?? STATUS.done;
  const total = Math.max(0, Math.round(((run.endedAt ?? now) - run.startedAt) / 1000));
  const report = d.reports.length ? d.reports[d.reports.length - 1] : run.summary;
  // 已经作为某一步「为什么」显示过的说明不再重复；最后一条是汇报，也单列
  const usedIntents = new Set(d.tools.map((t) => t.intent).filter((x): x is string => !!x));
  const processNotes = d.reports.slice(0, -1).filter((r) => !usedIntents.has(r.trim()));
  const steps = d.tools.length;
  // 工具步骤会一直往上涨：跑到第 N 步时要看见第 N 步，所以跟着流到底。
  const toolsRef = useFollowBottom<HTMLDivElement>(running && open, [steps]);
  // 流式正文同理：限高 120px 后新内容必须一直可见，否则用户只能看到开头那段
  const streamRef = useFollowBottom<HTMLDivElement>(running && open, [d.streaming]);

  return (
    <div className="my-2 rounded-xl border border-line bg-surface">
      <button onClick={() => setOpen((o) => !o)} className="flex w-full items-center gap-2 px-3 py-1.5 text-left">
        <span className="rounded bg-card px-1.5 text-[11px]">工</span>
        <span className="min-w-0 flex-1 truncate text-[13px]" title={run.title}>
          {run.title}
        </span>
        <span className={`shrink-0 text-[12px] ${status.cls}`}>
          {running ? '● ' : ''}
          {status.text}
        </span>
        {/* 跑着的时候耗时在下面的状态行里，跑完了才在头部显示总耗时：同一时刻只说一处 */}
        {!running && <span className="shrink-0 text-[11px] text-fg-faint">{total < 60 ? `${total}s` : humanSecs(total)}</span>}
        {run.cost > 0 && <span className="shrink-0 text-[11px] text-fg-faint">{money(run.cost)}</span>}
        <span className="shrink-0 text-[10px] text-fg-faint">{open ? '▾' : '▸'}</span>
      </button>

      {/* 实时状态行：跑着的时候不展开也能一眼看出在做什么（含第几步与总耗时） */}
      {running && (
        <div
          className={`flex items-center gap-2 border-t border-line px-3 py-1.5 text-[12px] ${
            phase.stale ? 'text-warn' : 'text-fg-subtle'
          }`}
        >
          <span className="min-w-0 flex-1 truncate" title={phaseLine}>
            {phaseLine}
          </span>
          {steps > 0 && <span className="shrink-0 text-[11px] text-fg-faint">第 {steps} 步</span>}
          <span className="shrink-0 text-[11px] text-fg-faint">{total < 60 ? `${total}s` : humanSecs(total)}</span>
        </div>
      )}

      {/* 折叠时给一行汇报摘要 */}
      {!open && report && (
        <div className="truncate border-t border-line px-3 py-1.5 text-[12px] text-fg-subtle">{report.split('\n')[0]}</div>
      )}

      {open && (
        <div className="border-t border-line px-3 py-1.5">
          {d.thinking && (
            <div className="mb-2">
              <ThinkingBlock text={d.thinking} done={d.thinkingDone} durationMs={d.thinkingMs} />
            </div>
          )}
          {d.tools.length > 0 && (
            <div ref={toolsRef} className="mb-2 max-h-[360px] overflow-y-auto">
              {d.tools.map((t, i) => (
                <ToolLine key={i} t={t} now={now} startedAt={d.lastEventAt || run.startedAt} />
              ))}
            </div>
          )}
          {d.streaming && (
            <div className="mb-2">
              <div className="mb-1 text-[11px] text-fg-faint">正在输出</div>
              {/* 模型一口气写完整篇汇报时能到几百行：限高滚动，完整内容仍在下面的「汇报」里 */}
              <div ref={streamRef} className="md-pre max-h-[120px] overflow-y-auto text-[12px] text-fg-subtle">
                {d.streaming}
              </div>
            </div>
          )}
          {/* 过程说明：打工模型每一步之间说的话，解释它为什么这么做（最后一条是汇报，已单列） */}
          {!running && processNotes.length > 0 && (
            <div className="mb-2">
              <div className="mb-1 text-[11px] text-fg-faint">过程说明</div>
              <div className="space-y-1 border-l-2 border-line/60 pl-2">
                {processNotes.map((r, i) => (
                  <div key={i} className="whitespace-pre-wrap break-words text-[11.5px] text-fg-subtle">
                    {r.length > 220 ? `${r.slice(0, 220)}…` : r}
                  </div>
                ))}
              </div>
            </div>
          )}
          {report && (
            <div>
              <div className="mb-1 text-[11px] text-fg-faint">汇报</div>
              <div className="md-pre rounded-lg bg-app p-2 text-[12px]">{report}</div>
            </div>
          )}
          {!report && !d.streaming && d.tools.length === 0 && !d.thinking && (
            <div className="text-[12px] text-fg-faint">等待工人开始…</div>
          )}
        </div>
      )}
    </div>
  );
}
