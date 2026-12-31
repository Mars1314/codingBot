import { useEffect, useState } from 'react';
import type { RunDetail, WorkerTool } from '../timeline';
import { durText, phaseText, runPhase, toolDuration, toolSummary } from '../runPhase';
import { useFollowBottom } from '../useFollowBottom';
import { Icon } from './Icon';
import { CopyButton, Markdown } from './Markdown';
import { useRunNavigation } from './RunNavigation';
import { ThinkingBlock } from './Thinking';
import { money } from './Sidebar';

import { N, tr } from '../i18n';
export type RunGroup = 'running' | 'waiting' | 'done' | 'failed';

export function groupOf(d?: RunDetail): RunGroup {
  if (!d) return 'waiting';
  if (d.run.status === 'done') return 'done';
  if (d.run.status !== 'running') return 'failed';
  return d.run.waitingFor || d.retry?.phase === 'wait' || d.approvals.some((a) => a.decision === null)
    ? 'waiting'
    : 'running';
}

const tones = {
  running: 'text-brand-ink',
  waiting: 'text-warn',
  done: 'text-ok',
  failed: 'text-err',
};

export function runLabel(d: RunDetail): string {
  if (d.run.status === 'aborted') return tr('已中止');
  if (d.run.status === 'error') return tr('失败');
  if (d.run.status === 'done') return tr('已完成');
  if (d.run.waitingFor) return tr('排队中');
  if (d.retry?.phase === 'wait') return tr('重试中');
  if (d.approvals.some((a) => a.decision === null)) return tr('待审批');
  return tr('执行中');
}

/** 每批工单共用一次计时，不随工单数量增加定时器。 */
export function useRunClock(active: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

export function RunMark({ d }: { d?: RunDetail }) {
  const group = groupOf(d);
  return (
    <span className={`inline-flex h-4 w-4 shrink-0 items-center justify-center ${tones[group]}`} aria-hidden>
      {group === 'running' ? (
        <span className="h-3 w-3 animate-spin rounded-full border-2 border-current border-r-transparent" />
      ) : (
        <Icon name={group === 'done' ? 'check' : group === 'waiting' ? 'clock' : 'alert'} size={15} />
      )}
    </span>
  );
}

/** 失败时优先展示后端记录的中断原因，不能拿最后一条过程说明当作成功汇报。 */
function reportOf(d: RunDetail): string {
  if (d.run.status === 'running') return '';
  const text = d.run.status === 'done' ? d.reports.at(-1) || d.run.summary : d.run.summary || d.reports.at(-1);
  return (text || '').replace(/^\s*#{1,6}\s*汇报\s*\n/, '').trim();
}

/** 工人常把“状态：完成”写在第一行，摘要优先展示具体改动或失败原因。 */
function reportSummary(d: RunDetail): string {
  const lines = reportOf(d)
    .split('\n')
    .map((line) => line.trim().replace(/^(?:#{1,6}|[-*])\s+/, '').replace(/\*\*/g, '').trim())
    .filter(Boolean);
  const problem = d.run.status !== 'done' && lines.find((line) => /^(?:未解决的问题|失败原因|原因)[：:]/.test(line));
  return problem || lines.find((line) => !/^状态[：:]/.test(line)) || lines[0] || '';
}

function ToolLine({ t, now, fallback, stopped }: { t: WorkerTool; now: number; fallback: number; stopped: boolean }) {
  const [open, setOpen] = useState(false);
  const duration = toolDuration(t, now, fallback);
  const interrupted = !t.done && stopped;
  const text = toolSummary(t, t.done || stopped);
  return (
    <li className="relative ml-1 border-l border-line pb-3 pl-4 last:border-transparent last:pb-0">
      <span
        className={`absolute top-1.5 -left-1 h-2 w-2 rounded-full ring-3 ring-app ${t.isError ? 'bg-err' : interrupted ? 'bg-warn' : t.done ? 'bg-ok' : 'bg-brand'}`}
      />
      {t.intent && (
        <div className="mb-1 flex gap-2 text-[calc(11.5px*var(--ui-scale,1))] leading-relaxed text-fg-subtle">
          <span className="shrink-0 text-fg-faint">{tr('为什么')}</span>
          <span className="md-pre min-w-0">{t.intent}</span>
        </div>
      )}
      <div className="flex items-start gap-2">
        <span className={`md-pre min-w-0 flex-1 font-mono text-[calc(12px*var(--code-scale,1))] ${t.isError ? 'text-err' : 'text-fg'}`}>{text}</span>
        {(t.isError || interrupted) && <span className="text-[calc(11px*var(--ui-scale,1))] text-err">{interrupted ? tr('未完成') : tr('错误')}</span>}
        {duration && <span className="shrink-0 text-[calc(11px*var(--ui-scale,1))] tabular-nums text-fg-faint">{duration}</span>}
      </div>
      {t.preview && (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="mt-0.5 flex min-h-[24px] w-full items-start gap-1 rounded text-left font-mono text-[calc(11.5px*var(--code-scale,1))] hover:bg-hover"
          title={open ? tr('点击收起') : tr('点击展开全文')}
        >
          <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} className="mt-1 text-fg-faint" />
          {open ? (
            <pre className="md-pre max-h-56 min-w-0 flex-1 overflow-auto text-fg-subtle">{t.preview}</pre>
          ) : (
            <span className={`truncate ${t.isError ? 'text-err' : 'text-fg-subtle'}`}>{t.preview.replace(/\s+/g, ' ').trim()}</span>
          )}
        </button>
      )}
    </li>
  );
}

const toolFilters = {
  trajectory: { label: N('全部步骤'), matches: (_: WorkerTool) => true },
  writes: { label: N('文件写入'), matches: (t: WorkerTool) => t.name === 'edit' || t.name === 'write' },
  commands: { label: N('命令'), matches: (t: WorkerTool) => t.name === 'bash' || t.name === 'shell' },
  errors: { label: N('错误'), matches: (t: WorkerTool) => t.isError },
};

function Activity({ d, now }: { d: RunDetail; now: number }) {
  const [filter, setFilter] = useState<keyof typeof toolFilters>('trajectory');
  const [follow, setFollow] = useState(true);
  const running = d.run.status === 'running';
  const visible = d.tools.map((tool, index) => ({ tool, index })).filter(({ tool }) => toolFilters[filter].matches(tool));
  const toolsRef = useFollowBottom<HTMLDivElement>(running && follow, [visible.length, filter]);
  return (
    <>
      <div className="flex flex-wrap items-center gap-1 text-[calc(11.5px*var(--ui-scale,1))]" role="group" aria-label={tr('筛选工具')}>
        {(Object.keys(toolFilters) as (keyof typeof toolFilters)[]).map((id) => {
          const { label, matches } = toolFilters[id];
          const count = d.tools.filter(matches).length;
          if (!count) return null;
          return (
            <button
              key={id}
              type="button"
              className={`min-h-7 rounded-md px-2 hover:bg-hover ${id === filter ? 'bg-card-2 text-fg' : id === 'errors' ? 'text-err' : 'text-fg-subtle'}`}
              aria-pressed={id === filter}
              onClick={() => setFilter(id)}
            >
              {tr(label)} {count}
            </button>
          );
        })}
        {running && d.tools.length > 1 && (
          <button
            type="button"
            aria-pressed={follow}
            className={`ml-auto flex min-h-7 items-center gap-1 rounded-md px-1.5 hover:bg-hover ${follow ? 'text-brand-ink' : 'text-fg-subtle'}`}
            onClick={() => setFollow(!follow)}
          >
            <Icon name={follow ? 'check' : 'chevronDown'} size={13} />
            {tr('跟随最新')}
          </button>
        )}
      </div>
      <div ref={toolsRef} className="max-h-[360px] overflow-y-auto px-1">
        <ol className="py-1">
          {visible.map(({ tool, index }) => (
            <ToolLine
              key={index}
              t={tool}
              now={d.run.endedAt ?? now}
              fallback={d.lastEventAt || d.run.startedAt}
              stopped={!running}
            />
          ))}
        </ol>
      </div>
    </>
  );
}

type RunProps = {
  d: RunDetail;
  now: number;
  open: boolean;
  onToggle: () => void;
  order?: number;
  dependencies?: Array<{ number: number; d?: RunDetail }>;
  onJump?: (id: string) => void;
};

function RunDetails({ d, now, dependencies, onJump }: Pick<RunProps, 'd' | 'now' | 'dependencies' | 'onJump'>) {
  const { run } = d;
  const running = run.status === 'running';
  const report = reportOf(d);
  const usedIntents = new Set(d.tools.map((t) => t.intent?.trim()));
  const notes = d.reports
    .slice(0, running || (run.status !== 'done' && run.summary) ? undefined : -1)
    .filter((text) => !usedIntents.has(text.trim()) && text.trim() !== report);
  const stream = useFollowBottom<HTMLDivElement>(running, [d.streaming]);
  return (
    <div
      id={`run-details-${run.id}`}
      role="region"
      aria-label={tr('{title}详情', { title: run.title })}
      className="space-y-2.5 border-t border-line bg-app px-4 py-3 text-[calc(12px*var(--ui-scale,1))]"
    >
      {d.approvals.map(({ approval, decision }) => decision === null && (
        <button
          key={approval.id}
          type="button"
          onClick={() => {
            const target = document.getElementById(`approval-${approval.id}`);
            target?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
            target?.focus({ preventScroll: true });
          }}
          className="flex min-h-8 max-w-full items-center gap-2 rounded-md bg-warn/10 px-2 py-1 text-warn hover:bg-warn/20"
        >
          <Icon name="alert" size={14} />
          <span className="truncate">{tr('查看审批请求 ·')} {approval.summary}</span>
          <Icon name="arrowRight" size={13} />
        </button>
      ))}
      {!!dependencies?.length && (
        <div className="flex flex-wrap items-center gap-1">
          <Icon name="branch" size={14} className="text-fg-faint" />
          <span className="mr-1 text-fg-subtle">{tr('前置工单')}</span>
          {dependencies.map(({ number, d: parent }) => (
            <button
              key={number}
              type="button"
              disabled={!parent}
              className="flex min-h-7 max-w-full items-center gap-1 rounded-md bg-surface px-2 text-fg hover:bg-hover"
              onClick={() => parent && onJump?.(parent.run.id)}
            >
              <RunMark d={parent} />
              <span className="truncate">#{number} {parent?.run.title}</span>
              <Icon name="arrowRight" size={12} className="text-fg-faint" />
            </button>
          ))}
        </div>
      )}
      {!!run.files?.length && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-fg-subtle">
          <Icon name="folder" size={14} className="text-fg-faint" />
          <span>{tr('允许修改')}</span>
          {run.files.map((file, i) => <code key={i} className="max-w-full break-all font-mono text-[calc(11.5px*var(--code-scale,1))] text-fg">{file}</code>)}
        </div>
      )}
      {report && (
        <section>
          <div className="flex items-center justify-between text-fg-subtle">
            <span className={run.status === 'done' ? undefined : 'text-err'}>{run.status === 'done' ? tr('汇报') : tr('未完成原因')}</span>
            <CopyButton text={report} />
          </div>
          <div className="max-h-60 overflow-auto leading-relaxed">
            <Markdown text={report} />
          </div>
        </section>
      )}
      {d.thinking && <ThinkingBlock text={d.thinking} done={d.thinkingDone || !running} durationMs={d.thinkingMs} />}
      {d.tools.length > 0 && <Activity d={d} now={now} />}
      {notes.length > 0 && (
        <details className="text-fg-subtle">
          <summary className="cursor-pointer py-1">{tr('过程说明')}</summary>
          <div className="md-pre max-h-40 overflow-auto">{notes.join('\n\n')}</div>
        </details>
      )}
      {d.streaming && (
        <div>
          <div className="mb-1 text-fg-faint">{running ? tr('正在输出') : tr('最后输出')}</div>
          <div ref={stream} className="md-pre max-h-[120px] overflow-y-auto text-fg-subtle">{d.streaming}</div>
        </div>
      )}
      {running && !d.streaming && !d.tools.length && !d.thinking && !notes.length && !d.approvals.some((a) => !a.decision) && (
        <div className="text-fg-subtle">{phaseText(runPhase(d, now), d, now)}</div>
      )}
    </div>
  );
}

/** 单张和批量工单共享同一个可展开行。默认只展示当前动作或结果摘要。 */
export function RunRow({ d, now, open, onToggle, order, dependencies, onJump }: RunProps) {
  const { run } = d;
  const running = run.status === 'running';
  const phase = runPhase(d, now);
  const group = groupOf(d);
  const report = reportSummary(d);
  const line = running ? phaseText(phase, d, now) : report || (group === 'done' ? tr('没有汇报') : tr('工单未完成'));
  const elapsed = durText((run.endedAt ?? now) - run.startedAt);
  const steps = d.tools.length;
  return (
    <div
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || !open) return;
        e.stopPropagation();
        onToggle();
        document.getElementById(`run-toggle-${run.id}`)?.focus();
      }}
    >
      <button
        id={`run-toggle-${run.id}`}
        type="button"
        aria-expanded={open}
        aria-controls={open ? `run-details-${run.id}` : undefined}
        onClick={onToggle}
        className={`group/run flex min-h-14 w-full items-center gap-2.5 py-2.5 pr-3 pl-3 text-left outline-offset-[-2px] hover:bg-hover ${open ? 'bg-brand/5' : ''}`}
      >
        {order ? (
          <span className={`w-5 shrink-0 font-mono text-[calc(11px*var(--ui-scale,1))] tabular-nums ${open ? 'text-brand-ink' : 'text-fg-faint'}`}>
            {String(order).padStart(2, '0')}
          </span>
        ) : <Icon name="solo" className="text-fg-subtle" />}
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2">
            <span className="truncate text-[calc(13px*var(--ui-scale,1))] font-medium" title={run.title}>{run.title}</span>
            {run.step && <span className="shrink-0 text-[calc(11px*var(--ui-scale,1))] text-fg-faint">{tr('步骤')} {run.step}</span>}
          </span>
          <span
            className={`mt-0.5 block truncate text-[calc(12px*var(--ui-scale,1))] ${group === 'failed' ? 'text-err' : phase.stale || group === 'waiting' ? 'text-warn' : 'text-fg-subtle'}`}
            title={line}
          >
            {line}
          </span>
        </span>
        {steps > 0 && <span className="hidden shrink-0 text-[calc(11px*var(--ui-scale,1))] text-fg-faint @min-[500px]:inline">{running ? tr('第 {steps} 步', { steps }) : tr('共 {steps} 步', { steps })}</span>}
        <span className="shrink-0 text-right">
          <span className={`flex items-center justify-end gap-1 text-[calc(11.5px*var(--ui-scale,1))] ${tones[group]}`}>
            <RunMark d={d} />
            {runLabel(d)}
          </span>
          <span className="mt-0.5 flex justify-end gap-2 text-[calc(11px*var(--ui-scale,1))] tabular-nums text-fg-faint">
            {run.cost > 0 && <span className="hidden @min-[400px]:inline">{money(run.cost)}</span>}
            <span>{elapsed}</span>
          </span>
        </span>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} className="text-fg-faint group-hover/run:text-fg" size={14} />
      </button>
      {open && <RunDetails d={d} now={now} dependencies={dependencies} onJump={onJump} />}
    </div>
  );
}

export function WorkerRunCard({ d }: { d: RunDetail }) {
  const running = d.run.status === 'running';
  const now = useRunClock(running);
  const { selectedId, select, standalone } = useRunNavigation();
  // 时间线中多张并行派出的单工单也只展示摘要，只有独立使用时才默认展开。
  const [collapsed, setCollapsed] = useState(false);
  const open = selectedId === d.run.id || (standalone && running && !collapsed);
  return (
    <div className="@container my-2 rounded-xl border border-line bg-surface">
      <RunRow d={d} now={now} open={open} onToggle={() => {
        setCollapsed(open);
        select(open ? null : d.run.id);
      }} />
    </div>
  );
}
