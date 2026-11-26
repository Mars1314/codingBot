import { useEffect, useState } from 'react';
import type { RunDetail, WorkerTool } from '../timeline';
import { money } from './Sidebar';

const STATUS: Record<string, { text: string; cls: string }> = {
  running: { text: '执行中', cls: 'text-brand' },
  done: { text: '已完成', cls: 'text-ok' },
  error: { text: '出错', cls: 'text-err' },
  aborted: { text: '已中止', cls: 'text-fg-subtle' },
};

function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

function brief(args: unknown): string {
  if (!args || typeof args !== 'object') return '';
  const a = args as Record<string, unknown>;
  const v = a.path ?? a.command ?? a.pattern ?? a.file ?? Object.values(a)[0];
  const s = typeof v === 'string' ? v : JSON.stringify(v ?? '');
  return s.length > 80 ? `${s.slice(0, 80)}…` : s;
}

function ToolLine({ t }: { t: WorkerTool }) {
  return (
    <div className="flex items-center gap-2 py-0.5 font-mono text-[12px] text-fg-subtle">
      <span className={t.isError ? 'text-err' : t.done ? 'text-ok' : 'text-brand'}>{t.isError ? '✗' : t.done ? '✓' : '…'}</span>
      <span className="text-fg">{t.name}</span>
      <span className="truncate">{brief(t.args)}</span>
    </div>
  );
}

export function WorkerRunCard({ d }: { d: RunDetail }) {
  const { run } = d;
  const [open, setOpen] = useState(run.status === 'running');
  const now = useNow(run.status === 'running');
  const secs = Math.max(0, Math.round(((run.endedAt ?? now) - run.startedAt) / 1000));
  const st = STATUS[run.status] ?? STATUS.done;
  const report = d.reports.length ? d.reports[d.reports.length - 1] : run.summary;

  return (
    <div className="my-2 rounded-xl border border-line bg-surface">
      <button onClick={() => setOpen((o) => !o)} className="flex w-full items-center gap-2 px-3 py-2 text-left">
        <span className="rounded bg-card px-1.5 text-[11px]">工</span>
        <span className="min-w-0 flex-1 truncate text-[13px]">{run.title}</span>
        <span className={`text-[12px] ${st.cls}`}>{run.status === 'running' ? '● ' : ''}{st.text}</span>
        <span className="text-[11px] text-fg-faint">{secs}s</span>
        {run.cost > 0 && <span className="text-[11px] text-fg-faint">{money(run.cost)}</span>}
        <span className="text-[10px] text-fg-faint">{open ? '▾' : '▸'}</span>
      </button>
      {open && (
        <div className="border-t border-line px-3 py-2">
          {d.tools.length > 0 && <div className="mb-2 max-h-[180px] overflow-y-auto">{d.tools.map((t, i) => <ToolLine key={i} t={t} />)}</div>}
          {d.streaming && <div className="md-pre mb-2 text-[12px] text-fg-subtle">{d.streaming}</div>}
          {report && (
            <div>
              <div className="mb-1 text-[11px] text-fg-faint">汇报</div>
              <div className="md-pre rounded-lg bg-app p-2 text-[12px]">{report}</div>
            </div>
          )}
          {!report && !d.streaming && d.tools.length === 0 && <div className="text-[12px] text-fg-faint">等待打工模型开始…</div>}
        </div>
      )}
    </div>
  );
}
