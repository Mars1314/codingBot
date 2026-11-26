import { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../store';
import { buildTimeline } from '../timeline';
import type { TimelineItem } from '../timeline';
import { Composer } from './Composer';
import { STATUS_TEXT, StatusDot, money } from './Sidebar';
import { WorkerRunCard } from './WorkerRunCard';

function CheckCard({ it }: { it: Extract<TimelineItem, { kind: 'check' }> }) {
  const [open, setOpen] = useState(false);
  const ok = it.exitCode === 0 && !it.timedOut;
  return (
    <div className="my-2 rounded-xl border border-line bg-surface">
      <button onClick={() => setOpen((o) => !o)} className="flex w-full items-center gap-2 px-3 py-2 text-left text-[13px]">
        <span className="rounded bg-card px-1.5 text-[11px]">检查</span>
        <span className={ok ? 'text-ok' : 'text-err'}>{it.timedOut ? '超时' : `退出码 ${it.exitCode ?? '未知'}`}</span>
        <span className="flex-1 text-[11px] text-fg-faint">{(it.durationMs / 1000).toFixed(1)}s</span>
        <span className="text-[10px] text-fg-faint">{open ? '▾' : '▸'}</span>
      </button>
      {open && <pre className="md-pre max-h-[260px] overflow-auto border-t border-line px-3 py-2 font-mono text-[12px]">{it.output || '（无输出）'}</pre>}
    </div>
  );
}

function briefArgs(args: unknown): string {
  if (!args || typeof args !== 'object') return '';
  const a = args as Record<string, unknown>;
  const v = a.path ?? a.pattern ?? a.command ?? Object.values(a)[0];
  const s = typeof v === 'string' ? v : '';
  return s.length > 90 ? `${s.slice(0, 90)}…` : s;
}

export function TaskView() {
  const { state, actions } = useApp();
  const task = state.tasks.find((t) => t.id === state.currentId);
  const events = state.events[state.currentId];
  const { items, runs } = useMemo(() => buildTimeline(events ?? []), [events]);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [events]);

  if (!task) return <div className="flex flex-1 items-center justify-center text-fg-subtle">加载中…</div>;
  const active = task.status === 'running' || task.status === 'queued';

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <header className="flex items-center gap-3 border-b border-line px-5 py-3">
        <StatusDot status={task.status} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[14px] font-medium">{task.title}</div>
          <div className="truncate text-[11px] text-fg-faint">
            {STATUS_TEXT[task.status]} · {task.isolation === 'worktree' ? `独立 worktree（${task.branch}）` : '未隔离，直接使用原目录'} · {task.projectPath}
          </div>
        </div>
        <div className="text-right text-[12px] text-fg-subtle" title="按模型返回的用量和模型目录单价估算">
          <div>
            主 {money(task.cost.supervisor)} · 工 {money(task.cost.worker)}
          </div>
          <div className="text-[11px] text-fg-faint">合计 {money(task.cost.supervisor + task.cost.worker)}</div>
        </div>
        {active && (
          <button onClick={() => void actions.abort()} className="rounded-lg border border-line-strong px-3 py-1.5 text-[12px] hover:bg-hover">
            中止
          </button>
        )}
        {!active && (
          <button
            onClick={() => {
              const wt = task.isolation === 'worktree' && confirm('同时删除这个任务的 worktree 目录吗？（分支会保留）');
              if (confirm('确定删除这个任务的记录吗？')) void actions.removeTask(task.id, wt);
            }}
            className="rounded-lg px-2 py-1.5 text-[12px] text-fg-subtle hover:bg-hover"
          >
            删除
          </button>
        )}
      </header>

      <div
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
        className="min-h-0 flex-1 overflow-y-auto px-5 py-4"
      >
        <div className="mx-auto max-w-[760px]">
          {items.map((it) => {
            switch (it.kind) {
              case 'user':
                return (
                  <div key={it.seq} className="my-3 flex justify-end">
                    <div className="md-pre max-w-[85%] rounded-2xl bg-bubble px-3.5 py-2">{it.text}</div>
                  </div>
                );
              case 'sup':
                return (
                  <div key={it.seq} className="my-3 flex gap-2">
                    <span className="mt-0.5 h-5 shrink-0 rounded bg-surface px-1.5 text-[11px] leading-5">主</span>
                    <div className="md-pre min-w-0 flex-1 leading-relaxed">
                      {it.text}
                      {!it.done && <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse bg-fg-subtle align-middle" />}
                    </div>
                  </div>
                );
              case 'tool':
                return (
                  <div key={it.seq} className="my-0.5 pl-9 font-mono text-[12px] text-fg-subtle">
                    <span className={it.isError ? 'text-err' : it.done ? 'text-ok' : 'text-brand'}>{it.isError ? '✗' : it.done ? '✓' : '…'}</span> {it.name} {briefArgs(it.args)}
                  </div>
                );
              case 'run':
                return runs[it.runId] ? <WorkerRunCard key={it.seq} d={runs[it.runId]} /> : null;
              case 'check':
                return <CheckCard key={it.seq} it={it} />;
              case 'error':
                return (
                  <div key={it.seq} className="my-3 rounded-xl border border-err/40 bg-err/10 px-3 py-2 text-[13px] text-err">
                    {it.message}
                  </div>
                );
            }
          })}
          {task.status === 'queued' && <div className="my-3 text-[12px] text-warn">已达到并发上限，排队等待中…</div>}
        </div>
      </div>

      <div className="px-5 pb-4">
        <div className="mx-auto max-w-[760px]">
          <Composer mode="task" />
        </div>
      </div>
    </div>
  );
}
